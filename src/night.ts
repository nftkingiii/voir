import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  FileOmegaDurableTaskJournalStore,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskStepDefinition
} from "@future-agi/omega-core";
import { config, paths } from "./config.js";
import { CrewMailbox, handoffAttemptsExhausted } from "./crew/mailbox.js";
import { recordSkip, triageIssues } from "./crew/triage.js";
import { baseCommit, investigate, prepareWorktree, sweepStaleSubagents, type InvestigationOutcome } from "./investigate.js";
import { Ledger } from "./ledger.js";
import { RunLog } from "./log.js";
import { publish, type Published } from "./publish.js";
import { enqueue } from "./queue.js";
import { writeMorningReport } from "./report.js";
import { openSecurityIssues, pullRequestAnalysis, type SecurityIssue } from "./sonar.js";
import { verify, type Verification } from "./verify.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)) as JsonValue;

/** Issue keys whose durable epoch was started for this run, read from the existing journal. */
export function issuesStartedInRun(runId: string, journalFile = paths.journal): Set<string> {
  const keys = new Set<string>();
  if (!existsSync(journalFile)) return keys;
  const prefix = `${runId}:`;
  for (const line of readFileSync(journalFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let record: { epochId?: unknown };
    try {
      record = JSON.parse(line) as { epochId?: unknown };
    } catch {
      continue;
    }
    if (typeof record.epochId === "string" && record.epochId.startsWith(prefix)) {
      keys.add(record.epochId.slice(prefix.length));
    }
  }
  return keys;
}

/** Started and finished issue counts for one run: started from the journal, finished from the ledger. */
export function reviewProgress(
  runId: string,
  ledger: Ledger,
  done: Iterable<string> = [],
  journalFile = paths.journal
): { started: number; reviewed: number } {
  const finished = ledger.finishedIssuesForRun(runId);
  for (const key of done) finished.add(key);
  return { started: issuesStartedInRun(runId, journalFile).size, reviewed: finished.size };
}

/** One night = one run id. A restart picks the unfinished night up again instead of starting a new one. */
function claimRun(): { runId: string; resumed: boolean; previousPid?: number } {
  mkdirSync(config.stateDir, { recursive: true });
  const pidFile = join(config.stateDir, "night.pid");
  let resumed = false;
  let previousPid: number | undefined;
  let runId = arg("run");
  if (existsSync(pidFile)) {
    const prev = JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number; runId: string };
    let alive = false;
    try {
      process.kill(prev.pid, 0);
      alive = true;
    } catch {}
    if (alive && prev.pid !== process.pid) throw new Error(`Voir is already running as pid ${prev.pid}`);
    resumed = true; // the last night never finished cleanly: its process died
    previousPid = prev.pid;
    runId ??= prev.runId;
  }
  runId ??= `night-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}`;
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, runId }));
  return { runId, resumed, previousPid };
}

async function reviewIssue(issue: SecurityIssue, base: string, runId: string, takeOver: boolean, log: RunLog, ledger: Ledger) {
  const journal = new FileOmegaDurableTaskJournalStore(paths.journal);
  const ledgerEvent = (kind: string, key: string) => log.event(`ledger.${kind}`, { key, issue: issue.key });
  const steps: OmegaDurableTaskStepDefinition[] = [
    {
      stepId: "worktree",
      stepKind: "activity",
      handler: async () => {
        log.event("step.worktree", { issue: issue.key });
        return { result: { dir: await prepareWorktree(issue, base) } };
      }
    },
    {
      stepId: "investigate",
      stepKind: "activity",
      handler: async ({ priorResults }) => {
        const dir = (priorResults.worktree as any).dir as string;
        log.event("step.investigate.start", { issue: issue.key, rule: issue.rule, file: issue.file });
        const outcome = await investigate(issue, dir);
        log.event("step.investigate.done", {
          issue: issue.key,
          verdict: outcome.verdict?.verdict ?? "none",
          tirionExit: outcome.tirionExit,
          timedOut: outcome.timedOut,
          session: outcome.sessionId ?? "",
          subagent: outcome.subagentSessionId ?? "",
          tail: outcome.transcriptTail
        });
        return { result: json(outcome) };
      }
    },
    {
      stepId: "verify",
      stepKind: "activity",
      handler: async ({ priorResults }) => {
        const dir = (priorResults.worktree as any).dir as string;
        const outcome = priorResults.investigate as unknown as InvestigationOutcome;
        const check = await verify(issue, dir, base, outcome.verdict);
        log.event("step.verify", { issue: issue.key, final: check.finalVerdict, confirmed: check.confirmed, reason: check.reason, checks: check.checks });
        return { result: json(check) };
      }
    },
    {
      stepId: "publish",
      stepKind: "activity",
      handler: async ({ priorResults }) => {
        const dir = (priorResults.worktree as any).dir as string;
        const outcome = priorResults.investigate as unknown as InvestigationOutcome;
        const check = priorResults.verify as unknown as Verification;
        if (check.finalVerdict === "undecided" || !outcome.verdict) {
          log.event("step.publish.skipped", { issue: issue.key, reason: "undecided: nothing to land" });
          return { result: null };
        }
        if (process.env.VOIR_NO_PUSH === "1") {
          log.event("step.publish.skipped", { issue: issue.key, reason: "VOIR_NO_PUSH=1 (dry run)" });
          return { result: null };
        }
        const published = await publish(issue, dir, outcome.verdict, check, ledger, ledgerEvent);
        log.event("step.publish", { issue: issue.key, pr: published.pr, url: published.url, commit: published.commit });
        return { result: json(published) };
      }
    },
    {
      stepId: "sonar",
      stepKind: "activity",
      handler: async ({ priorResults }) => {
        const published = priorResults.publish as unknown as Published | null;
        if (!published) return { result: null };
        // Give SonarQube up to 15 minutes to analyse the pull request; record whatever it said by then.
        for (let i = 0; i < 30; i++) {
          const analysis = await pullRequestAnalysis(published.pr).catch((e) => ({ analysed: false, error: String(e) }));
          if (analysis.analysed) {
            log.event("step.sonar", { issue: issue.key, pr: published.pr, ...analysis });
            return { result: json(analysis) };
          }
          await sleep(30_000);
        }
        log.event("step.sonar", { issue: issue.key, pr: published.pr, analysed: false });
        return { result: json({ analysed: false }) };
      }
    },
    {
      stepId: "queue",
      stepKind: "activity",
      handler: async ({ priorResults }) => {
        const check = priorResults.verify as unknown as Verification;
        const published = (priorResults.publish ?? undefined) as unknown as Published | undefined;
        const request = await enqueue(runId, issue, check, published ?? undefined, ledger, ledgerEvent);
        log.event("step.queue", { issue: issue.key, request: request.id, verdict: check.finalVerdict });
        return { result: { requestId: request.id } };
      }
    }
  ];
  const receipt = await runOmegaDurableTaskEpoch({
    taskId: "voir",
    epochId: `${runId}:${issue.key}`,
    steps,
    journal,
    claimLeaseMs: (config.tirionTimeoutSec + 1200) * 1000,
    // The previous process is confirmed dead (see claimRun): take over whatever step it was in.
    takeOverStepIds: takeOver ? steps.map((s) => s.stepId) : undefined,
    metadata: { issue: issue.key, rule: issue.rule }
  });
  for (const s of receipt.steps) {
    if (s.replayed) log.event("step.replayed", { issue: issue.key, step: s.stepId });
  }
  if (receipt.status === "failed") {
    const failed = receipt.steps.filter((s) => s.status === "failed");
    log.event("issue.failed", {
      issue: issue.key,
      step: failed.map((s) => s.stepId).join(","),
      error: failed.map((s) => s.error ?? "").join("; ").slice(0, 500)
    });
  }
  log.event("issue.done", { issue: issue.key, status: receipt.status, summary: receipt.summary });
  return receipt;
}

async function main() {
  const { runId, resumed, previousPid } = claimRun();
  const log = new RunLog(runId);
  log.event(resumed ? "night.resumed" : "night.start", { previousPid: previousPid ?? "", project: config.projectKey, target: config.targetRepo });
  if (resumed) {
    const swept = await sweepStaleSubagents({ event: (kind, data) => log.event(kind, data) });
    log.event("subagent.swept", { count: swept });
  }
  const ledger = new Ledger();
  const hours = Number(arg("hours") ?? 0); // 0 = one pass over the queue, then stop
  const limit = Number(arg("limit") ?? 0);
  const only = arg("issue");
  const deadline = Date.now() + hours * 3600_000;
  const doneThisRun = new Set<string>();
  const mailbox = new CrewMailbox({ event: (kind, data) => log.event(kind, data) });
  let takeOverSteps = resumed;
  let takeOverClaims = resumed;
  let limitReached = false;
  const progress = () => reviewProgress(runId, ledger, doneThisRun);
  const shutdown = (signal: string) => {
    log.event("night.signal", { signal });
    process.exit(130);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  do {
    const beforeScan = progress();
    if (limit && beforeScan.reviewed >= limit) {
      limitReached = true;
      break;
    }
    let issues = await openSecurityIssues();
    if (only) issues = issues.filter((i) => i.key === only);
    const byKey = new Map(issues.map((i) => [i.key, i]));
    const todo: SecurityIssue[] = [];
    for (const issue of issues) {
      if (ledger.get(`queue:${issue.key}`) || ledger.get(`triage.skip:${issue.key}`) || doneThisRun.has(issue.key)) continue;
      if (await mailbox.hasIssue(issue.key)) continue;
      todo.push(issue);
    }
    log.event("night.scan", { open: issues.length, todo: todo.length });
    const remaining = limit ? Math.max(0, limit - beforeScan.started) : todo.length;
    const fresh = limit ? todo.slice(0, remaining) : todo;
    if (fresh.length > 0) {
      const triaged = await triageIssues(fresh, { event: (kind, data) => log.event(kind, data) });
      let rank = 0;
      for (const decision of triaged.order) {
        rank += 1;
        await mailbox.sendHandoff(decision.issueKey, decision.why, rank, ledger);
      }
      for (const decision of triaged.skip) await recordSkip(ledger, decision);
    }
    let base = "";
    for (;;) {
      if (limit) {
        const now = progress();
        if (now.reviewed >= limit || (now.started >= limit && now.reviewed >= now.started)) {
          limitReached = true;
          break;
        }
      }
      const claim = await mailbox.claimNext(config.tirionTimeoutSec + 1200, {
        takeOver: takeOverClaims,
        ...(only ? { taskId: only } : {})
      });
      if (!claim) break;
      const issue = byKey.get(claim.issueKey);
      if (!issue) {
        log.event("issue.error", { issue: claim.issueKey, error: "claimed handoff is no longer an open SonarQube issue" });
        await mailbox.ack(claim, "issue is no longer open in SonarQube");
        continue;
      }
      if (!base) base = await baseCommit();
      try {
        await reviewIssue(issue, base, runId, takeOverSteps, log, ledger);
        takeOverSteps = false;
        await mailbox.ack(claim, `issue ${issue.key} finished`);
      } catch (e) {
        const error = String(e).slice(0, 500);
        if (handoffAttemptsExhausted(claim)) {
          const attempts = claim.delivery.attempts;
          log.event("issue.gaveup", { issue: issue.key, attempts, error });
          await mailbox.ack(claim, `Voir gave up on ${issue.key} after ${attempts} attempts: ${error}`);
        } else {
          log.event("issue.error", { issue: issue.key, error });
        }
      }
      doneThisRun.add(issue.key);
      await writeMorningReport(runId, { event: (kind, data) => log.event(kind, data) });
      if (hours && Date.now() > deadline) break;
    }
    if (limitReached) break;
    takeOverClaims = false;
    if (!hours || Date.now() > deadline) break;
    log.event("night.idle", { next: "rescan in 10 minutes" });
    await sleep(600_000);
  } while (Date.now() < deadline);

  if (limitReached) log.event("night.limit", { limit, reviewed: progress().reviewed });
  await writeMorningReport(runId, { final: true, event: (kind, data) => log.event(kind, data) });
  log.event("night.end", { reviewed: doneThisRun.size });
  rmSync(join(config.stateDir, "night.pid"), { force: true });
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
