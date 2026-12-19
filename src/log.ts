import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

type EventData = Record<string, unknown>;
type Rule = { kind: string; role: string; sentence: (kind: string, data: EventData) => string };

const text = (value: unknown, max = 80): string => {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "";
  return String(value).replace(/\s+/g, " ").slice(0, max);
};

/** Event kind -> role and one short human sentence. Specific kinds come before their wildcard. */
const rules: Rule[] = [
  { kind: "night.scan", role: "triage", sentence: (_k, d) => `${text(d.todo)} open issues to review (${text(d.open)} scanned)` },
  {
    kind: "night.resumed",
    role: "crew",
    sentence: (_k, d) => `picked up again after pid ${text(d.previousPid)}: steps replayed from the journal`
  },
  { kind: "night.signal", role: "crew", sentence: (_k, d) => `process stopped (${text(d.signal)})` },
  { kind: "night.start", role: "crew", sentence: (_k, d) => `night started on ${text(d.project)} (${text(d.target)})` },
  { kind: "night.idle", role: "crew", sentence: (_k, d) => text(d.next, 120) || "night idle" },
  { kind: "night.end", role: "crew", sentence: (_k, d) => `night ended after ${text(d.reviewed)} issues` },
  {
    kind: "night.limit",
    role: "crew",
    sentence: (_k, d) => `night stopped at the limit of ${text(d.limit)} issues (${text(d.reviewed)} reviewed)`
  },
  { kind: "night.*", role: "crew", sentence: (k) => k },

  {
    kind: "triage.fallback",
    role: "triage",
    sentence: (_k, d) => `model triage failed, using SonarQube severity order: ${text(d.reason, 100)}`
  },
  {
    kind: "triage.done",
    role: "triage",
    sentence: (_k, d) =>
      `ordered ${text(d.ordered)} issues, skipped ${text(d.skipped)} (${text(d.model)}${d.fallback ? ", fallback" : ""})`
  },
  {
    kind: "handoff.sent",
    role: "triage",
    sentence: (_k, d) => `handed ${text(d.issue)} to the investigator (rank ${text(d.rank)})`
  },
  {
    kind: "handoff.claimed",
    role: "investigator",
    sentence: (_k, d) => `claimed ${text(d.issue)} from the mailbox (attempt ${text(d.attempt)})`
  },
  {
    kind: "handoff.acked",
    role: "investigator",
    sentence: (_k, d) => `acked ${text(d.issue)} in the mailbox`
  },

  { kind: "step.worktree", role: "investigator", sentence: (_k, d) => `prepared worktree for ${text(d.issue)}` },
  {
    kind: "step.investigate.start",
    role: "investigator",
    sentence: (_k, d) => `${text(d.file)} ${text(d.rule)} -> investigating`
  },
  {
    kind: "step.investigate.done",
    role: "investigator",
    sentence: (_k, d) =>
      `${text(d.issue)} -> verdict ${text(d.verdict)} (Tirion exit ${text(d.tirionExit)}${d.timedOut ? ", timed out" : ""})`
  },
  { kind: "step.investigate.*", role: "investigator", sentence: (k) => k },
  {
    kind: "subagent.killed",
    role: "investigator",
    sentence: (_k, d) => `stopped orphaned investigator pid ${text(d.pid)} for ${text(d.issue)}`
  },
  {
    kind: "subagent.swept",
    role: "investigator",
    sentence: (_k, d) => `swept ${text(d.count)} interrupted subagent sessions after the restart`
  },
  { kind: "subagent.*", role: "investigator", sentence: (k) => k },

  {
    kind: "step.verify",
    role: "verifier",
    sentence: (_k, d) => `${text(d.issue)} -> ${text(d.final)} (${d.confirmed ? "confirmed" : "not confirmed"})`
  },

  { kind: "step.publish", role: "publisher", sentence: (_k, d) => `opened draft PR #${text(d.pr)} for ${text(d.issue)}` },
  {
    kind: "step.publish.skipped",
    role: "publisher",
    sentence: (_k, d) => `publish skipped for ${text(d.issue)}: ${text(d.reason)}`
  },
  { kind: "step.publish*", role: "publisher", sentence: (k) => k },
  {
    kind: "step.sonar*",
    role: "publisher",
    sentence: (_k, d) => `SonarQube on PR #${text(d.pr)}: ${d.analysed ? `gate ${text(d.gate)}` : "not analysed yet"}`
  },
  { kind: "ledger.*", role: "publisher", sentence: (k, d) => `ledger ${k.slice(7)} ${text(d.key)}` },

  { kind: "step.queue", role: "queue", sentence: (_k, d) => `queued ${text(d.verdict)} for a human (${text(d.issue)})` },

  {
    kind: "morning.start",
    role: "morning",
    sentence: (_k, d) => `morning started in ${text(d.mode)} mode on ${text(d.target)} (${text(d.queued)} queued)`
  },
  {
    kind: "morning.pending",
    role: "morning",
    sentence: (_k, d) => `${text(d.issue)} (${text(d.verdict)}) is still waiting for a human`
  },
  {
    kind: "morning.rejected",
    role: "morning",
    sentence: (_k, d) =>
      `${d.dryRun ? "would record the rejection of" : "rejected"} ${text(d.issue)}${text(d.reason) ? `: ${text(d.reason, 100)}` : ""}`
  },
  {
    kind: "morning.landed",
    role: "morning",
    sentence: (_k, d) => `${d.dryRun ? "would merge" : "merged"} PR #${text(d.pr)} for ${text(d.issue)}`
  },
  {
    kind: "morning.recorded",
    role: "morning",
    sentence: (_k, d) =>
      `${d.dryRun ? "would record" : "recorded"} SonarQube transition ${text(d.transition)} for ${text(d.issue)}`
  },
  { kind: "morning.blocked", role: "morning", sentence: (_k, d) => `${text(d.issue)} blocked: ${text(d.reason, 120)}` },
  {
    kind: "morning.skipped",
    role: "morning",
    sentence: (_k, d) => `${text(d.issue)} skipped: ${text(d.reason, 120)}`
  },
  {
    kind: "morning.end",
    role: "morning",
    sentence: (_k, d) =>
      `morning ended: ${text(d.landed)} landed, ${text(d.recorded)} recorded, ${text(d.rejected)} rejected, ${text(d.blocked)} blocked, ${text(d.pending)} pending, ${text(d.skipped)} skipped`
  },
  {
    kind: "report.*",
    role: "reporter",
    sentence: (_k, d) => (text(d.path) ? `morning report written to ${text(d.path)}` : "morning report written")
  },
  {
    kind: "reporter.fallback",
    role: "reporter",
    sentence: (_k, d) => `reporter agent failed, used a generated summary: ${text(d.reason, 100)}`
  },
  {
    kind: "reporter.done",
    role: "reporter",
    sentence: (_k, d) => `brief written by the reporter agent (${text(d.model)}${d.fallback ? ", fallback" : ""})`
  },
  { kind: "reporter.*", role: "reporter", sentence: (k) => k },
  {
    kind: "step.replayed",
    role: "crew",
    sentence: (_k, d) => `picked up again: ${text(d.step)} replayed from the journal`
  },
  {
    kind: "issue.failed",
    role: "crew",
    sentence: (_k, d) => `${text(d.issue)} failed at ${text(d.step)}: ${text(d.error, 100)}`
  },
  {
    kind: "issue.gaveup",
    role: "crew",
    sentence: (_k, d) => `${text(d.issue)} given up after ${text(d.attempts)} attempts: ${text(d.error, 100)}`
  },
  { kind: "issue.error", role: "crew", sentence: (_k, d) => `${text(d.issue)} failed: ${text(d.error, 100)}` },
  { kind: "issue.done", role: "crew", sentence: (_k, d) => `${text(d.issue)} finished (${text(d.status)})` },
  { kind: "issue.*", role: "crew", sentence: (k) => k }
];

function describe(kind: string, data: EventData): { role: string; sentence: string } {
  for (const rule of rules) {
    const matches = rule.kind.endsWith("*") ? kind.startsWith(rule.kind.slice(0, -1)) : kind === rule.kind;
    if (matches) return { role: rule.role, sentence: rule.sentence(kind, data) || kind };
  }
  return { role: "crew", sentence: kind };
}

/** One timestamped line per event, in runs/<runId>.jsonl and a readable runs/<runId>.log, flushed immediately. */
export class RunLog {
  readonly file: string;
  readonly readableFile: string;

  constructor(readonly runId: string) {
    mkdirSync(config.runsDir, { recursive: true });
    this.file = join(config.runsDir, `${runId}.jsonl`);
    this.readableFile = join(config.runsDir, `${runId}.log`);
  }

  event(kind: string, data: Record<string, unknown> = {}): void {
    const at = new Date().toISOString();
    const line = { at, run: this.runId, pid: process.pid, kind, ...data };
    appendFileSync(this.file, JSON.stringify(line) + "\n");
    const { role, sentence } = describe(kind, data);
    const stamp = at.slice(0, 16).replace("T", " ");
    const readable = `${stamp}  ${role.padEnd(12)}  ${sentence}`.slice(0, 160);
    appendFileSync(this.readableFile, readable + "\n");
    const detail = Object.entries(data)
      .filter(([, v]) => typeof v !== "object")
      .map(([k, v]) => `${k}=${String(v).slice(0, 80)}`)
      .join(" ");
    console.log(`${line.at} ${kind}${detail ? " " + detail : ""}`);
  }
}
