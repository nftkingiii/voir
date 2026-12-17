import {
  ChatCompletionsCompatibleProvider,
  agent,
  createOmega,
  type JsonObject,
  type ModelProvider
} from "@future-agi/omega-core";
import type { Ledger } from "../ledger.js";
import { severityRank, type SecurityIssue } from "../sonar.js";

export type TriageEvent = (kind: string, data?: Record<string, unknown>) => void;

export interface TriageDecision {
  issueKey: string;
  why: string;
}

export interface TriageOutcome {
  order: TriageDecision[];
  skip: TriageDecision[];
  model: string;
  fallback: boolean;
  reason?: string;
}

export const TRIAGE_TIMEOUT_MS = 90_000;
export const WHY_MAX = 160;

const DECISION_SCHEMA: JsonObject = {
  type: "object",
  properties: { issueKey: { type: "string" }, why: { type: "string", maxLength: WHY_MAX } },
  required: ["issueKey", "why"],
  additionalProperties: false
};

export const TRIAGE_OUTPUT: JsonObject = {
  type: "object",
  properties: {
    order: { type: "array", items: DECISION_SCHEMA },
    skip: { type: "array", items: DECISION_SCHEMA }
  },
  required: ["order", "skip"],
  additionalProperties: false
};

const INSTRUCTIONS = `You are the triage desk of Voir, an overnight security review crew.
SonarQube gives you the open security issues on a product branch. You decide the order in which the investigator works through them tonight, and which issues to skip.

Ordering rules:
- Real vulnerabilities in reachable product code come first: code that ships in the product, handles requests or user data, and that an attacker can reach.
- Test helpers, Dockerfiles used only by integration tests, and build metadata come later.
- Skip an issue only when it duplicates another issue on the same lines. Never skip an issue for any other reason.
- Every issue you are given appears exactly once, in either "order" or "skip".
- "why" is one short sentence, at most 160 characters.`;

/** The OpenAI-compatible chat-completions provider Voir's model comes from the environment. */
export function modelProviderFromEnv(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const baseUrl = env.OMEGA_MODEL_BASE_URL;
  if (!baseUrl) throw new Error("OMEGA_MODEL_BASE_URL is not set: no chat-completions endpoint for triage");
  return new ChatCompletionsCompatibleProvider({
    id: "voir-model",
    model: env.OMEGA_MODEL ?? "auto",
    baseUrl,
    ...(env.OMEGA_MODEL_API_KEY ? { apiKey: env.OMEGA_MODEL_API_KEY } : {}),
    timeoutMs: TRIAGE_TIMEOUT_MS,
    totalTimeoutMs: TRIAGE_TIMEOUT_MS
  });
}

function triagePrompt(issues: SecurityIssue[]): string {
  const rows = issues.map((i) => ({
    issueKey: i.key,
    rule: i.rule,
    file: i.file,
    line: i.line,
    severity: i.severity,
    message: i.message
  }));
  return `Order these ${issues.length} open security issues for tonight's review:\n${JSON.stringify(rows, null, 2)}`;
}

/** Code-side validation: every input key exactly once across order and skip, why at most 160 chars. */
function validateTriageOutput(value: unknown, issues: SecurityIssue[]): { order: TriageDecision[]; skip: TriageDecision[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("triage output is not a JSON object");
  }
  const out = value as { order?: unknown; skip?: unknown };
  if (!Array.isArray(out.order) || !Array.isArray(out.skip)) {
    throw new Error("triage output must have order and skip arrays");
  }
  const parse = (raw: unknown): TriageDecision => {
    if (typeof raw !== "object" || raw === null) throw new Error("triage decision is not an object");
    const item = raw as { issueKey?: unknown; why?: unknown };
    if (typeof item.issueKey !== "string" || item.issueKey.length === 0) {
      throw new Error("triage decision issueKey must be a non-empty string");
    }
    if (typeof item.why !== "string" || item.why.length === 0 || item.why.length > WHY_MAX) {
      throw new Error(`triage decision why for ${item.issueKey} must be 1..${WHY_MAX} characters`);
    }
    return { issueKey: item.issueKey, why: item.why };
  };
  const order = out.order.map(parse);
  const skip = out.skip.map(parse);
  const expected = new Set(issues.map((i) => i.key));
  const seen = new Set<string>();
  for (const decision of [...order, ...skip]) {
    if (!expected.has(decision.issueKey)) throw new Error(`triage output names unknown issue ${decision.issueKey}`);
    if (seen.has(decision.issueKey)) throw new Error(`triage output lists issue ${decision.issueKey} more than once`);
    seen.add(decision.issueKey);
  }
  for (const key of expected) {
    if (!seen.has(key)) throw new Error(`triage output is missing issue ${key}`);
  }
  return { order, skip };
}

/** SonarQube's severity order, used whenever the model cannot give a valid decision. */
export function severityFallback(issues: SecurityIssue[]): { order: TriageDecision[]; skip: TriageDecision[] } {
  const order = issues
    .map((issue, index) => ({ issue, index }))
    .sort((a, b) => severityRank(a.issue.severity) - severityRank(b.issue.severity) || a.index - b.index)
    .map(({ issue }) => ({
      issueKey: issue.key,
      why: `SonarQube severity ${issue.severity}: model triage unavailable, kept SonarQube's order`
    }));
  return { order, skip: [] };
}

export interface TriageOptions {
  /** Injected in tests; the real night uses the chat-completions provider from the environment. */
  provider?: ModelProvider;
  model?: string;
  timeoutMs?: number;
  event?: TriageEvent;
}

/**
 * Triage agent: an Omega agent backed by the chat-completions model orders the open issues. If the
 * model fails, times out or answers something that does not validate, the fallback is logged loudly
 * as `triage.fallback` and SonarQube's severity order is used instead.
 */
export async function triageIssues(issues: SecurityIssue[], options: TriageOptions = {}): Promise<TriageOutcome> {
  const event = options.event ?? (() => {});
  const model = options.model ?? (options.provider ? options.provider.id : process.env.OMEGA_MODEL ?? "auto");
  if (issues.length === 0) {
    event("triage.done", { ordered: 0, skipped: 0, model, fallback: false });
    return { order: [], skip: [], model, fallback: false };
  }
  const timeoutMs = options.timeoutMs ?? TRIAGE_TIMEOUT_MS;
  try {
    const provider = options.provider ?? modelProviderFromEnv();
    const triage = agent({
      id: "triage",
      name: "Voir triage desk",
      instructions: INSTRUCTIONS,
      model: provider.id,
      tools: [],
      output: TRIAGE_OUTPUT
    });
    const app = createOmega({ providers: [provider], agents: [triage] });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let result: { value: unknown };
    try {
      result = await Promise.race([
        app.runJson("triage", triagePrompt(issues), {
          output: TRIAGE_OUTPUT,
          maxRepairs: 0,
          signal: controller.signal
        }),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error(`triage timed out after ${timeoutMs}ms`)), {
            once: true
          });
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
    const validated = validateTriageOutput(result.value, issues);
    event("triage.done", { ordered: validated.order.length, skipped: validated.skip.length, model, fallback: false });
    return { ...validated, model, fallback: false };
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
    event("triage.fallback", { reason, issues: issues.length });
    const fallback = severityFallback(issues);
    event("triage.done", { ordered: fallback.order.length, skipped: 0, model, fallback: true });
    return { ...fallback, model, fallback: true, reason };
  }
}

/** Records a triage skip in the ledger so later rescans only triage issues that are new. */
export async function recordSkip(ledger: Ledger, decision: TriageDecision): Promise<void> {
  const entry = { skipped: true, why: decision.why };
  await ledger.once(
    `triage.skip:${decision.issueKey}`,
    async () => entry,
    async () => entry
  );
}
