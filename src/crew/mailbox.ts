import {
  FileAgentMailboxStore,
  createAgentMailboxSession,
  type AgentMailboxDelivery,
  type AgentMailboxDeliveryFilter,
  type AgentMailboxSession,
  type AgentReference,
  type CreateAgentMailboxDeliveryInput,
  type CreateAgentMessageInput
} from "@future-agi/omega-core";
import { paths } from "../config.js";
import type { Ledger } from "../ledger.js";

export type MailboxEvent = (kind: string, data?: Record<string, unknown>) => void;

/** One mailbox session per night: triage hands issues to the investigator. */
const SESSION_ID = "voir-night";

export const TRIAGE: AgentReference = { id: "triage", kind: "agent", name: "Triage" };
export const INVESTIGATOR: AgentReference = { id: "investigator", kind: "agent", name: "Investigator" };

/** The durable handoff payload triage puts in the mailbox for one issue. */
export interface Handoff {
  issueKey: string;
  why: string;
  rank: number;
}

export interface ClaimedHandoff extends Handoff {
  delivery: AgentMailboxDelivery;
}

/** How many times a handoff may be claimed and fail before Voir gives up on it. */
export const MAX_HANDOFF_ATTEMPTS = 3;

/** True once a claimed handoff has used its last allowed attempt. */
export function handoffAttemptsExhausted(claim: ClaimedHandoff, maxAttempts = MAX_HANDOFF_ATTEMPTS): boolean {
  return claim.delivery.attempts >= maxAttempts;
}

const handoffId = (issueKey: string) => `voir-handoff-${issueKey}`;
const messageId = (issueKey: string) => `voir-handoff-message-${issueKey}`;

function payloadObject(delivery: AgentMailboxDelivery): Record<string, unknown> {
  const content = delivery.message.content;
  return typeof content === "object" && content !== null && !Array.isArray(content)
    ? (content as Record<string, unknown>)
    : {};
}

function issueKeyOf(delivery: AgentMailboxDelivery): string {
  const payload = payloadObject(delivery);
  if (typeof payload.issueKey === "string" && payload.issueKey.length > 0) return payload.issueKey;
  const meta = delivery.message.metadata?.issueKey;
  return typeof meta === "string" ? meta : "";
}

function payloadOf(delivery: AgentMailboxDelivery): Handoff {
  const payload = payloadObject(delivery);
  const issueKey = issueKeyOf(delivery);
  if (!issueKey) throw new Error(`Mailbox delivery ${delivery.id} carries no issueKey`);
  return {
    issueKey,
    why: typeof payload.why === "string" ? payload.why : "",
    rank: typeof payload.rank === "number" ? payload.rank : delivery.sequence
  };
}

/**
 * Durable handoff between the night crew's roles, kept in Omega's file-backed agent mailbox at
 * `paths.mailbox`. Triage appends one message per ordered issue to the `investigator` mailbox; the
 * investigator claims the next message with a lease and acks it once the issue's durable epoch is done.
 */
export class CrewMailbox {
  private readonly store: FileAgentMailboxStore;
  private readonly event: MailboxEvent;

  constructor(options: { file?: string; event?: MailboxEvent } = {}) {
    this.store = new FileAgentMailboxStore(options.file ?? paths.mailbox);
    this.event = options.event ?? (() => {});
  }

  private async session(): Promise<AgentMailboxSession> {
    const existing = await this.store.getSession(SESSION_ID);
    if (existing) return existing;
    const created = createAgentMailboxSession({
      id: SESSION_ID,
      objective: "Voir night shift: triage orders open security issues and hands each one to the investigator",
      participants: [
        { endpoint: TRIAGE, role: "worker" },
        { endpoint: INVESTIGATOR, role: "worker" }
      ]
    });
    try {
      return await this.store.saveSession(created);
    } catch (error) {
      const raced = await this.store.getSession(SESSION_ID);
      if (raced) return raced;
      throw error;
    }
  }

  private async deliveries(): Promise<AgentMailboxDelivery[]> {
    await this.session();
    return this.store.listDeliveries({ sessionId: SESSION_ID, includeExpired: true });
  }

  private async findIssue(issueKey: string): Promise<AgentMailboxDelivery | undefined> {
    const all = await this.deliveries();
    return all.find((d) => d.id === handoffId(issueKey) || issueKeyOf(d) === issueKey);
  }

  /** True when the mailbox already holds a handoff (queued, claimed or acked) for this issue. */
  async hasIssue(issueKey: string): Promise<boolean> {
    return (await this.findIssue(issueKey)) !== undefined;
  }

  /**
   * Sends one handoff for an issue. Idempotent: an issue the mailbox already holds is not sent twice,
   * and an issue the ledger already finished is not handed over at all.
   */
  async sendHandoff(
    issueKey: string,
    why: string,
    rank: number,
    ledger?: Ledger
  ): Promise<AgentMailboxDelivery | undefined> {
    if (ledger?.get(`queue:${issueKey}`)?.status === "done") return undefined;
    const existing = await this.findIssue(issueKey);
    if (existing) {
      this.event("handoff.sent", { issue: issueKey, delivery: existing.id, rank, duplicate: true });
      return existing;
    }
    const message: CreateAgentMessageInput = {
      id: messageId(issueKey),
      from: TRIAGE,
      to: INVESTIGATOR,
      intent: "handoff",
      content: { issueKey, why, rank },
      contentSummary: `Issue ${issueKey}: ${why}`.slice(0, 160),
      taskId: issueKey,
      metadata: { issueKey, rank }
    };
    const input: CreateAgentMailboxDeliveryInput = {
      id: handoffId(issueKey),
      sessionId: SESSION_ID,
      message,
      requiresAck: true,
      metadata: { issueKey, rank }
    };
    await this.session();
    let delivery: AgentMailboxDelivery;
    try {
      delivery = await this.store.appendDelivery(input);
    } catch (error) {
      // Another writer raced us to the same id: the message already in the mailbox is the handoff.
      const raced = await this.findIssue(issueKey);
      if (raced) return raced;
      throw error;
    }
    this.event("handoff.sent", { issue: issueKey, delivery: delivery.id, rank });
    return delivery;
  }

  /**
   * Claims the next handoff for the investigator with a lease. With `takeOver`, a message that was
   * claimed and never acked (its lease still running) is reclaimed straight away: `claimNextDelivery`
   * is called at the lease's expiry instant instead of waiting for the wall clock to reach it.
   */
  async claimNext(
    leaseSec: number,
    options: { takeOver?: boolean; taskId?: string } = {}
  ): Promise<ClaimedHandoff | undefined> {
    await this.session();
    const filter: AgentMailboxDeliveryFilter = {
      sessionId: SESSION_ID,
      toId: INVESTIGATOR.id,
      ...(options.taskId ? { taskId: options.taskId } : {})
    };
    let now: string | undefined;
    if (options.takeOver) {
      const claimed = await this.store.listDeliveries({ ...filter, status: "claimed" });
      const live = claimed
        .map((d) => (d.claimExpiresAt ? Date.parse(d.claimExpiresAt) : 0))
        .filter((t) => t > Date.now());
      if (live.length > 0) now = new Date(Math.max(...live)).toISOString();
    }
    const delivery = await this.store.claimNextDelivery(filter, INVESTIGATOR, {
      leaseMs: leaseSec * 1000,
      ...(now ? { now } : {})
    });
    if (!delivery) return undefined;
    const payload = payloadOf(delivery);
    this.event("handoff.claimed", {
      issue: payload.issueKey,
      delivery: delivery.id,
      attempt: delivery.attempts,
      leaseSec
    });
    return { ...payload, delivery };
  }

  /** Acks a claimed handoff once the issue's durable epoch is done. */
  async ack(claim: ClaimedHandoff, summary: string): Promise<void> {
    const acked = await this.store.acknowledgeDelivery(claim.delivery.id, {
      status: "handled",
      by: INVESTIGATOR,
      summary: summary.slice(0, 160)
    });
    this.event("handoff.acked", { issue: claim.issueKey, delivery: acked.id, status: acked.status });
  }

  /** Every delivery in the night session. */
  async allDeliveries(): Promise<AgentMailboxDelivery[]> {
    return this.deliveries();
  }
}
