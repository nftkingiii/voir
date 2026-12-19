import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PermissionRequestRecord, PermissionStore } from "@future-agi/omega-core";
import { config } from "./config.js";
import { assertRepoArguments, assertTargetRepo, childEnv } from "./guard.js";
import { Ledger } from "./ledger.js";
import { RunLog } from "./log.js";
import { evidenceDir } from "./prompt.js";
import { store as defaultStore, TOOL } from "./queue.js";
import { must } from "./shell.js";
import { addIssueComment, pullRequestAnalysis, transitionIssue, type PullRequestAnalysis } from "./sonar.js";

export type GhRunner = (args: string[]) => Promise<string>;

export interface MorningSonar {
  pullRequestAnalysis(pr: number): Promise<PullRequestAnalysis>;
  transitionIssue(issueKey: string, transition: string): Promise<void>;
  addIssueComment(issueKey: string, text: string): Promise<void>;
}

export interface MorningOptions {
  /** Only --apply makes changes; without it the morning is a dry run. */
  apply?: boolean;
  /** Injected in tests; defaults to the Omega FilePermissionStore at .voir/morning-queue.json. */
  store?: Pick<PermissionStore, "listRequests">;
  /** Injected in tests; the real runner calls `gh` with childEnv. */
  gh?: GhRunner;
  /** Injected in tests; defaults to SonarQube Cloud. */
  sonar?: MorningSonar;
  ledger?: Ledger;
  event?: (kind: string, data?: Record<string, unknown>) => void;
  runId?: string;
}

export interface SummaryRow {
  issue: string;
  verdict: string;
  decision: string;
  happened: string;
}

export interface MorningCounts {
  pending: number;
  rejected: number;
  landed: number;
  recorded: number;
  blocked: number;
  skipped: number;
}

export interface MorningSummary {
  runId: string;
  apply: boolean;
  rows: SummaryRow[];
  counts: MorningCounts;
}

const realSonar: MorningSonar = { pullRequestAnalysis, transitionIssue, addIssueComment };

const defaultGh: GhRunner = async (args) => must("gh", args, { env: childEnv() });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);

export function morningRunId(now = new Date()): string {
  return `morning-${now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}`;
}

/** Every repository argument we would pass to a write must be config.targetRepo, which must not be upstream. */
function guardedGh(gh: GhRunner): GhRunner {
  return async (args) => {
    assertRepoArguments(args);
    return gh(args);
  };
}

function requestRepositories(record: PermissionRequestRecord): string[] {
  const repos: string[] = [];
  for (const source of [record.arguments, record.approvedArguments]) {
    if (!source || typeof source !== "object") continue;
    for (const key of ["repo", "repository", "targetRepo"]) {
      const value = (source as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) repos.push(value);
    }
  }
  return repos;
}

function requestArguments(record: PermissionRequestRecord): Record<string, unknown> {
  return { ...(record.arguments as Record<string, unknown>), ...((record.approvedArguments as Record<string, unknown> | undefined) ?? {}) };
}

async function prState(pr: number, gh: GhRunner): Promise<string> {
  try {
    const out = await gh(["pr", "view", String(pr), "--repo", config.targetRepo, "--json", "state"]);
    const info = out.trim() ? JSON.parse(out) : {};
    return typeof info.state === "string" ? info.state.toUpperCase() : "";
  } catch {
    return "";
  }
}

async function prCommentBodies(pr: number, gh: GhRunner): Promise<string[]> {
  try {
    const out = await gh(["pr", "view", String(pr), "--repo", config.targetRepo, "--json", "comments"]);
    const info = out.trim() ? JSON.parse(out) : {};
    const comments = Array.isArray(info.comments) ? info.comments : [];
    return comments.map((comment: any) => (typeof comment === "string" ? comment : String(comment?.body ?? "")));
  } catch {
    return [];
  }
}

interface GateResult {
  ok: boolean;
  reason?: string;
  isDraft?: boolean;
}

/** The gate: the PR must be open and mergeable and its fresh SonarQube analysis must pass. */
async function mergeGate(pr: number, gh: GhRunner, sonar: MorningSonar): Promise<GateResult> {
  let info: any = {};
  try {
    const out = await gh([
      "pr",
      "view",
      String(pr),
      "--repo",
      config.targetRepo,
      "--json",
      "state,mergeable,mergeStateStatus,isDraft"
    ]);
    info = out.trim() ? JSON.parse(out) : {};
  } catch (error) {
    return { ok: false, reason: `could not read PR #${pr}: ${errorText(error)}` };
  }
  const state = typeof info.state === "string" ? info.state.toUpperCase() : "OPEN";
  if (state !== "OPEN") {
    return { ok: false, reason: state === "MERGED" ? `PR #${pr} is already merged` : `PR #${pr} is closed` };
  }
  const mergeable = typeof info.mergeable === "string" ? info.mergeable.toUpperCase() : "";
  const mergeStateStatus = typeof info.mergeStateStatus === "string" ? info.mergeStateStatus.toUpperCase() : "";
  if (mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") {
    return { ok: false, reason: `PR #${pr} has conflicts` };
  }
  let analysis: PullRequestAnalysis;
  try {
    analysis = await sonar.pullRequestAnalysis(pr);
  } catch (error) {
    return { ok: false, reason: `SonarQube analysis for PR #${pr} failed: ${errorText(error)}` };
  }
  if (!analysis?.analysed) {
    return { ok: false, reason: `PR #${pr} was not analysed by SonarQube` };
  }
  if (analysis.gate !== "OK") {
    return { ok: false, reason: `SonarQube quality gate on PR #${pr} is ${analysis.gate ?? "unknown"}, not OK` };
  }
  return { ok: true, isDraft: typeof info.isDraft === "boolean" ? info.isDraft : undefined };
}

function printSummary(rows: SummaryRow[]): void {
  console.log("");
  console.log("| issue | verdict | decision | what happened |");
  console.log("|---|---|---|---|");
  if (rows.length === 0) {
    console.log("| – | – | – | nothing in the morning queue |");
    return;
  }
  for (const row of rows) {
    console.log(`| ${row.issue} | ${row.verdict} | ${row.decision} | ${row.happened} |`);
  }
}

export async function runMorning(options: MorningOptions = {}): Promise<MorningSummary> {
  const apply = options.apply === true;
  const runId = options.runId ?? morningRunId();
  const log = options.event ? undefined : new RunLog(runId);
  const event = options.event ?? ((kind: string, data: Record<string, unknown> = {}) => log!.event(kind, data));
  const ledger = options.ledger ?? new Ledger();
  const sonar = options.sonar ?? realSonar;
  const gh = guardedGh(options.gh ?? defaultGh);
  const store = options.store ?? defaultStore();

  // Refuse before any write: every repository must be config.targetRepo, which must not be upstream.
  assertTargetRepo(config.targetRepo);
  const requests = await store.listRequests({ toolName: TOOL });
  for (const record of requests) {
    for (const repo of requestRepositories(record)) assertTargetRepo(repo);
  }

  event("morning.start", { mode: apply ? "apply" : "dry run", target: config.targetRepo, queued: requests.length });

  const rows: SummaryRow[] = [];
  const counts: MorningCounts = { pending: 0, rejected: 0, landed: 0, recorded: 0, blocked: 0, skipped: 0 };

  for (const record of requests) {
    const args = requestArguments(record);
    const issueKey = String(args.issueKey ?? record.id);
    const verdict = String(args.verdict ?? "unknown");
    const pr = typeof args.pr === "number" ? args.pr : typeof args.pr === "string" && args.pr.trim() ? Number(args.pr) : undefined;
    const prUrl = typeof args.prUrl === "string" ? args.prUrl : undefined;
    const rejectionReason = record.decisionReason ?? "";
    const ledgerEvent = (kind: "skipped" | "recovered" | "acted", key: string) =>
      event(`ledger.${kind}`, { key, issue: issueKey });

    try {
      if (record.status === "pending" || record.status === "expired") {
        counts.pending += 1;
        event("morning.pending", { issue: issueKey, verdict, request: record.id, status: record.status });
        rows.push({ issue: issueKey, verdict, decision: record.status, happened: "still waiting for a human" });
        continue;
      }

      if (record.status === "rejected") {
        counts.rejected += 1;
        if (!apply) {
          event("morning.rejected", { issue: issueKey, verdict, reason: rejectionReason, pr: pr ?? null, dryRun: true });
          rows.push({
            issue: issueKey,
            verdict,
            decision: record.status,
            happened: pr !== undefined ? `would record the rejection and close PR #${pr}` : "would record the rejection"
          });
          continue;
        }
        await ledger.once(
          `morning:${issueKey}:reject`,
          async () => ({ issueKey, verdict, pr: pr ?? null, reason: rejectionReason, decidedAt: record.decidedAt ?? "" }),
          async () => undefined,
          ledgerEvent
        );
        event("morning.rejected", { issue: issueKey, verdict, reason: rejectionReason, pr: pr ?? null });
        if (pr !== undefined) {
          const marker = `<!-- voir:morning:reject:${issueKey} -->`;
          const body = `${marker}\nA human rejected Voir's verdict on SonarQube issue \`${issueKey}\`${rejectionReason ? `: ${rejectionReason}` : "."}`;
          await ledger.once(
            `morning:${issueKey}:reject-comment`,
            async () => {
              await gh(["pr", "comment", String(pr), "--repo", config.targetRepo, "--body", body]);
              return { pr, commented: true };
            },
            async () => ((await prCommentBodies(pr, gh)).some((text) => text.includes(marker)) ? { pr, commented: true } : undefined),
            ledgerEvent
          );
          await ledger.once(
            `morning:${issueKey}:reject-close`,
            async () => {
              await gh(["pr", "close", String(pr), "--repo", config.targetRepo]);
              return { pr, closed: true };
            },
            async () => {
              const state = await prState(pr, gh);
              return state === "CLOSED" || state === "MERGED" ? { pr, closed: true } : undefined;
            },
            ledgerEvent
          );
          rows.push({
            issue: issueKey,
            verdict,
            decision: record.status,
            happened: `rejected${rejectionReason ? ` (${rejectionReason})` : ""}; commented on and closed PR #${pr}`
          });
        } else {
          rows.push({
            issue: issueKey,
            verdict,
            decision: record.status,
            happened: `rejected${rejectionReason ? `: ${rejectionReason}` : ""}`
          });
        }
        continue;
      }

      if (record.status === "approved") {
        if (verdict === "undecided") {
          counts.skipped += 1;
          event("morning.skipped", { issue: issueKey, verdict, reason: "undecided: nothing to land", dryRun: !apply });
          rows.push({ issue: issueKey, verdict, decision: record.status, happened: "undecided: nothing to land" });
          continue;
        }

        if (verdict === "fix") {
          if (pr === undefined) {
            counts.blocked += 1;
            event("morning.blocked", { issue: issueKey, verdict, reason: "no pull request to merge", dryRun: !apply });
            rows.push({ issue: issueKey, verdict, decision: record.status, happened: "blocked: no pull request to merge" });
            continue;
          }
          const mergeKey = `morning:${issueKey}:merge`;
          if (ledger.get(mergeKey)?.status === "done") {
            counts.skipped += 1;
            event("morning.skipped", { issue: issueKey, verdict, reason: `already landed PR #${pr}` });
            rows.push({ issue: issueKey, verdict, decision: record.status, happened: `already merged PR #${pr}` });
            continue;
          }
          const gate = await mergeGate(pr, gh, sonar);
          if (!gate.ok) {
            counts.blocked += 1;
            event("morning.blocked", { issue: issueKey, verdict, reason: gate.reason ?? "gate did not pass", pr, dryRun: !apply });
            rows.push({ issue: issueKey, verdict, decision: record.status, happened: `blocked: ${gate.reason ?? "gate did not pass"}` });
            continue;
          }
          if (!apply) {
            counts.landed += 1;
            event("morning.landed", { issue: issueKey, verdict, pr, dryRun: true });
            rows.push({ issue: issueKey, verdict, decision: record.status, happened: `would mark ready and merge PR #${pr}` });
            continue;
          }
          await ledger.once(
            mergeKey,
            async () => {
              if (gate.isDraft !== false) {
                await gh(["pr", "ready", String(pr), "--repo", config.targetRepo]);
              }
              await gh(["pr", "merge", String(pr), "--squash", "--delete-branch", "--repo", config.targetRepo]);
              return { pr, merged: true };
            },
            async () => ((await prState(pr, gh)) === "MERGED" ? { pr, merged: true } : undefined),
            ledgerEvent
          );
          counts.landed += 1;
          event("morning.landed", { issue: issueKey, verdict, pr });
          rows.push({ issue: issueKey, verdict, decision: record.status, happened: `merged PR #${pr}` });
          continue;
        }

        if (verdict === "safe" || verdict === "false_positive") {
          const preferred = verdict === "false_positive" ? "falsepositive" : "accept";
          if (!apply) {
            counts.recorded += 1;
            event("morning.recorded", { issue: issueKey, verdict, transition: preferred, pr: pr ?? null, dryRun: true });
            rows.push({
              issue: issueKey,
              verdict,
              decision: record.status,
              happened: `would record ${preferred} in SonarQube${pr !== undefined ? ` and close PR #${pr}` : ""}`
            });
            continue;
          }
          const transitioned = await ledger.once(
            `morning:${issueKey}:transition`,
            async () => {
              if (verdict === "false_positive") {
                await sonar.transitionIssue(issueKey, "falsepositive");
                return { issueKey, transition: "falsepositive" };
              }
              try {
                await sonar.transitionIssue(issueKey, "accept");
                return { issueKey, transition: "accept" };
              } catch (acceptError) {
                await sonar.transitionIssue(issueKey, "wontfix");
                return { issueKey, transition: "wontfix", fallbackFrom: "accept", reason: errorText(acceptError) };
              }
            },
            async () => undefined,
            ledgerEvent
          );
          const transition = transitioned.transition;
          counts.recorded += 1;
          event("morning.recorded", { issue: issueKey, verdict, transition, pr: pr ?? null });
          const attackTest = `${evidenceDir({ key: issueKey })}/test_attack.py`;
          const evidence = prUrl ?? (pr !== undefined ? `#${pr}` : "no evidence PR");
          const comment = `Voir verdict \`${verdict}\` was recorded in SonarQube as \`${transition}\` for issue \`${issueKey}\`. Evidence PR: ${evidence}. Attack test: \`${attackTest}\`.`;
          await ledger.once(
            `morning:${issueKey}:comment`,
            async () => {
              await sonar.addIssueComment(issueKey, comment);
              return { issueKey, commented: true };
            },
            async () => undefined,
            ledgerEvent
          );
          if (pr !== undefined) {
            const marker = `<!-- voir:morning:recorded:${issueKey} -->`;
            const prComment = `${marker}\nVerdict \`${verdict}\` for SonarQube issue \`${issueKey}\` was recorded in SonarQube as \`${transition}\`.`;
            await ledger.once(
              `morning:${issueKey}:pr-comment`,
              async () => {
                await gh(["pr", "comment", String(pr), "--repo", config.targetRepo, "--body", prComment]);
                return { pr, commented: true };
              },
              async () => ((await prCommentBodies(pr, gh)).some((text) => text.includes(marker)) ? { pr, commented: true } : undefined),
              ledgerEvent
            );
            await ledger.once(
              `morning:${issueKey}:pr-close`,
              async () => {
                await gh(["pr", "close", String(pr), "--repo", config.targetRepo]);
                return { pr, closed: true };
              },
              async () => {
                const state = await prState(pr, gh);
                return state === "CLOSED" || state === "MERGED" ? { pr, closed: true } : undefined;
              },
              ledgerEvent
            );
          }
          rows.push({
            issue: issueKey,
            verdict,
            decision: record.status,
            happened: `recorded ${transition} in SonarQube${pr !== undefined ? ` and closed PR #${pr}` : ""}`
          });
          continue;
        }
      }

      counts.skipped += 1;
      event("morning.skipped", { issue: issueKey, verdict, reason: `nothing to do for status ${record.status}`, dryRun: !apply });
      rows.push({ issue: issueKey, verdict, decision: record.status, happened: "nothing to do" });
    } catch (error) {
      counts.blocked += 1;
      const reason = errorText(error);
      event("morning.blocked", { issue: issueKey, verdict, reason, dryRun: !apply });
      rows.push({ issue: issueKey, verdict, decision: record.status, happened: `blocked: ${reason}` });
    }
  }

  event("morning.end", {
    mode: apply ? "apply" : "dry run",
    pending: counts.pending,
    rejected: counts.rejected,
    landed: counts.landed,
    recorded: counts.recorded,
    blocked: counts.blocked,
    skipped: counts.skipped
  });
  printSummary(rows);
  return { runId, apply, rows, counts };
}

async function main(): Promise<void> {
  await runMorning({ apply: process.argv.includes("--apply") });
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
