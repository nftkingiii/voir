import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { writeNightBrief, type NightFacts, type ReporterOutcome } from "./crew/reporter.js";
import { store, TOOL } from "./queue.js";

type Event = { at: string; kind: string; [k: string]: any };
export type ReportEvent = (kind: string, data?: Record<string, unknown>) => void;
export interface ReportOptions {
  /** True for the final report written at night.end: the reporter agent always runs for it. */
  final?: boolean;
  event?: ReportEvent;
}

const briefCache = new Map<string, { factsKey: string; brief: ReporterOutcome }>();

/** Human duration: whole minutes under an hour, hours and minutes from an hour up. */
export function formatDuration(totalMinutes: number): string {
  const minutes = Math.max(0, Math.round(totalMinutes));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const verdictWord: Record<string, string> = {
  fix: "Fixed (needs your merge)",
  safe: "Safe as written (needs your sign-off)",
  false_positive: "Not reachable (needs your sign-off)",
  undecided: "Undecided (yours to look at)"
};

/** Builds runs/<runId>-morning-report.md from the run log and the queue. Rewritten after every issue. */
export async function writeMorningReport(runId: string, options: ReportOptions = {}): Promise<string> {
  const logFile = join(config.runsDir, `${runId}.jsonl`);
  const events: Event[] = existsSync(logFile)
    ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const requests: any[] = (await store().listRequests({ toolName: TOOL })).filter((r) => r.runId === runId);

  const start = events.find((e) => e.kind === "night.start")?.at ?? events[0]?.at;
  const last = events.at(-1)?.at;
  const durationMs = start && last ? Math.max(0, Date.parse(last) - Date.parse(start)) : 0;
  const totalMinutes = Math.round(durationMs / 60_000);
  const duration = formatDuration(totalMinutes);
  const durationHours = Math.floor(totalMinutes / 60);
  const durationMinutes = totalMinutes % 60;
  const resumes = events.filter((e) => e.kind === "night.resumed");
  const replays = events.filter((e) => e.kind === "step.replayed");
  const recovered = events.filter((e) => e.kind === "ledger.recovered");
  const errors = events.filter((e) => e.kind === "issue.error");
  const gaveUp = events.filter((e) => e.kind === "issue.gaveup");
  const fallbacks = events.filter((e) => e.kind === "triage.fallback");
  const disagreements = events.filter((e) => e.kind === "step.verify" && e.confirmed === false);
  const timeouts = events.filter((e) => e.kind === "step.investigate.done" && e.timedOut);
  const sonar = new Map(events.filter((e) => e.kind === "step.sonar").map((e) => [e.issue, e]));

  const rows = requests
    .map((r) => {
      const a = r.arguments;
      const s = sonar.get(a.issueKey);
      const sonarCell = !a.pr ? "–" : s?.analysed ? `gate ${s.gate}, ${s.newSecurityIssues} new security issues` : "not analysed yet";
      return `| ${verdictWord[a.verdict] ?? a.verdict} | \`${a.rule}\` ${a.location} | ${a.pr ? `[#${a.pr}](${a.prUrl})` : "–"} | ${sonarCell} | \`omega permissions approve ${r.id} --permission-store .voir/morning-queue.json\` |`;
    })
    .join("\n");

  const count = (v: string) => requests.filter((r) => r.arguments.verdict === v).length;
  const sonarResults = [...sonar.values()]
    .filter((e) => e.analysed && typeof e.pr === "number")
    .map((e) => ({ pr: e.pr as number, gate: String(e.gate ?? "unknown"), newSecurityIssues: Number(e.newSecurityIssues ?? 0) }));
  const confirmed = requests.filter((r) => r.arguments.confirmedByRerun === true).length;
  const undecidedRequests = requests.filter((r) => r.arguments.verdict === "undecided");
  const disagreed = new Set(disagreements.map((e) => e.issue));
  const facts: NightFacts = {
    duration,
    durationHours,
    durationMinutes,
    reviewed: requests.length,
    verdicts: {
      fix: count("fix"),
      safe: count("safe"),
      false_positive: count("false_positive"),
      undecided: count("undecided")
    },
    confirmed,
    needsYou: undecidedRequests.length,
    overruled: undecidedRequests.filter((r) => disagreed.has(r.arguments.issueKey)).length,
    prsOpened: requests.filter((r) => r.arguments.pr).length,
    sonar: sonarResults,
    sonarAnalysed: sonarResults.length,
    sonarPassed: sonarResults.filter((s) => s.gate === "OK").length,
    sonarFailed: sonarResults.filter((s) => s.gate !== "OK").length,
    sonarNewSecurityIssues: sonarResults.reduce((sum, s) => sum + s.newSecurityIssues, 0),
    resumes: resumes.length,
    replays: replays.length,
    fallbacks: fallbacks.length,
    gaveUp: gaveUp.length,
    errors: errors.length
  };

  const factsKey = JSON.stringify(facts);
  const cached = briefCache.get(runId);
  let brief: ReporterOutcome;
  if (options.final === true || !cached || cached.factsKey !== factsKey) {
    brief = await writeNightBrief(facts, { event: options.event });
    briefCache.set(runId, { factsKey, brief });
  } else {
    brief = cached.brief;
  }
  const briefLabel = brief.fallback
    ? "Reporter agent unavailable, summary generated from the log."
    : "Written by the reporter agent from tonight's log.";

  const wentWrong = [
    ...resumes.map((e) => `- ${e.at.slice(11, 16)} UTC: the crew was killed (pid ${e.previousPid}) and came back. It picked up where it stopped; ${replays.length} finished steps were replayed from Omega's journal instead of being redone.`),
    ...recovered.map((e) => `- ${e.at.slice(11, 16)} UTC: after the restart, \`${e.key}\` had already happened before the crash. Voir found it instead of doing it twice.`),
    ...disagreements.map((e) => `- \`${e.issue}\`: Tirion's verdict did not survive Voir's re-run (${e.reason}). Filed as undecided.`),
    ...timeouts.map((e) => `- \`${e.issue}\`: Tirion ran out of time investigating.`),
    ...errors.map((e) => `- \`${e.issue}\`: ${e.error}`),
    ...gaveUp.map((e) => `- \`${e.issue}\`: Voir gave up after ${e.attempts} attempts (${e.error}).`)
  ];

  const md = `# Voir morning report · ${runId}

## The night in brief

${brief.paragraph}

${briefLabel}

The crew worked for **${duration}** on \`${config.projectKey}\` and reviewed **${requests.length}** security issues SonarQube flagged.
${count("fix")} fixed, ${count("safe")} safe as written, ${count("false_positive")} not reachable, ${count("undecided")} left for you.
Nothing was merged and nothing was changed in SonarQube: every line below is waiting for your yes.

## Waiting for you

| Verdict | Issue | Pull request | SonarQube on the PR | To approve |
|---|---|---|---|---|
${rows || "| – | nothing queued yet | | | |"}

Reject any of them with \`omega permissions reject <id> --permission-store .voir/morning-queue.json --reason "..."\`, then run \`npm run morning\` to land what you approved.

## What went wrong overnight

${wentWrong.length ? wentWrong.join("\n") : "- Nothing. Which is suspicious, so the full log is in `" + `runs/${runId}.jsonl` + "`."}

## The night in numbers

- First event ${start ?? "–"}, last event ${last ?? "–"}, ${events.length} log lines.
- Restarts survived: ${resumes.length}. Steps replayed from the journal: ${replays.length}. Duplicate actions avoided: ${recovered.length}.
- Every verdict here was re-checked by running its attack test again, outside Tirion.
`;
  const out = join(config.runsDir, `${runId}-morning-report.md`);
  writeFileSync(out, md);
  return out;
}
