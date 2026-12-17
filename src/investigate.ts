import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentSessionRecord
} from "@future-agi/omega-core";
import { config, paths } from "./config.js";
import { childEnv } from "./guard.js";
import { evidenceDir, investigationPrompt } from "./prompt.js";
import { must, run } from "./shell.js";
import type { SecurityIssue } from "./sonar.js";

export type VerdictKind = "fix" | "safe" | "false_positive" | "undecided";

export interface Verdict {
  verdict: VerdictKind;
  summary: string;
  attack: string;
  reasoning: string;
  changedFiles: string[];
  testCommand: string;
  testResult: string;
  openQuestions: string[];
}

export const branchFor = (issue: SecurityIssue) => `voir/${issue.key}`;
export const worktreeFor = (issue: SecurityIssue) => join(paths.worktrees, issue.key);

/**
 * One supervisor per process, with a stable id across restarts. A fresh random supervisor id could not
 * sweep the interrupted sessions of the process it replaces: Omega's `canSweepRecord` only sweeps a
 * record from another supervisor when that supervisor's process is gone, which is what a resume needs.
 */
const SUPERVISOR_ID = "voir-night";
let sharedSupervisor: SubagentSupervisor | undefined;

function subagentSupervisor(): SubagentSupervisor {
  if (!sharedSupervisor) {
    sharedSupervisor = new SubagentSupervisor({
      supervisorId: SUPERVISOR_ID,
      store: new FileSubagentSessionStore(paths.subagents),
      runner: new CommandSubagentRunner({ defaultTimeoutMs: (config.tirionTimeoutSec + 60) * 1000 })
    });
  }
  return sharedSupervisor;
}

/** Marks sessions left running by a killed driver as failed; returns how many were swept. */
export async function sweepStaleSubagents(): Promise<number> {
  const swept = await subagentSupervisor().sweepStaleSessions("Voir restarted while the investigator was running.");
  return swept.length;
}

function envRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** Maps the Omega subagent status onto the fields callers already read from a Tirion run. */
function outcomeFromSession(session: SubagentSessionRecord): { tirionExit: number | null; timedOut: boolean } {
  if (session.status === "succeeded") return { tirionExit: session.result?.exitCode ?? 0, timedOut: false };
  if (session.status === "timed_out") return { tirionExit: null, timedOut: true };
  if (session.status === "cancelled") return { tirionExit: null, timedOut: false };
  return { tirionExit: session.result?.exitCode ?? null, timedOut: false };
}

/** The commit every worktree starts from: the target's main branch, as fetched tonight. */
export async function baseCommit(): Promise<string> {
  await must("git", ["fetch", "-q", "origin", config.baseBranch], { cwd: config.targetDir });
  return must("git", ["rev-parse", `origin/${config.baseBranch}`], { cwd: config.targetDir });
}

/** A clean worktree on branch voir/<issue> at the base commit. Safe to call again after a crash. */
export async function prepareWorktree(issue: SecurityIssue, base: string): Promise<string> {
  const dir = worktreeFor(issue);
  mkdirSync(paths.worktrees, { recursive: true });
  if (existsSync(dir)) {
    // Left over from an interrupted attempt: start the investigation again from a clean tree.
    await must("git", ["reset", "-q", "--hard", base], { cwd: dir });
    await must("git", ["clean", "-qfdx", "-e", ".pytest_cache"], { cwd: dir });
    return dir;
  }
  await run("git", ["worktree", "prune"], { cwd: config.targetDir });
  await must("git", ["worktree", "add", "-q", "-B", branchFor(issue), dir, base], { cwd: config.targetDir });
  return dir;
}

export interface InvestigationOutcome {
  verdict?: Verdict;
  tirionExit: number | null;
  timedOut: boolean;
  sessionId?: string;
  subagentSessionId?: string;
  transcriptTail: string;
}

export interface InvestigateOptions {
  /** Injected in tests; the real night runs `config.tirion`. */
  tirion?: string;
  timeoutSec?: number;
  /** Injected in tests; overrides the `(tirionTimeoutSec + 60)` second wall-clock limit. */
  timeoutMs?: number;
}

/** Hand the issue to Tirion, headless, as an Omega supervised command subagent. */
export async function investigate(issue: SecurityIssue, dir: string, options: InvestigateOptions = {}): Promise<InvestigationOutcome> {
  mkdirSync(paths.prompts, { recursive: true });
  const promptFile = join(paths.prompts, `${issue.key}.md`);
  writeFileSync(promptFile, investigationPrompt(issue));
  const hooksFile = join(paths.prompts, "hooks.json");
  writeFileSync(
    hooksFile,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "Glob|Grep|glob|grep|list_dir|tree_view",
            hooks: [{ id: "voir-inside-worktree", command: "python3", args: [resolve("scripts/hooks/inside-worktree.py")], timeout: 10 }]
          }
        ]
      }
    })
  );
  const timeoutSec = options.timeoutSec ?? config.tirionTimeoutSec;
  const timeoutMs = options.timeoutMs ?? (timeoutSec + 60) * 1000;
  const profile = createShellSubagentProfile({
    id: "investigator",
    name: "Voir investigator",
    runtime: "shell",
    command: options.tirion ?? config.tirion,
    args: [
      "--prompt", `@${promptFile}`,
      "--hooks-config", `@${hooksFile}`,
      "-C", dir,
      "--access", "workspace",
      // Nobody is awake: anything that would need a human's yes fails the run instead of being guessed.
      "--prompt-permission-mode", "fail-on-ask",
      "--timeout", String(timeoutSec)
    ],
    timeoutMs
  });
  // inheritEnv: false keeps Voir's secrets out; the explicit env is the filtered childEnv, so Tirion still
  // gets PATH and HOME (and SONARQUBE_TOKEN, which it reads through MCP).
  const sandbox = new LocalSandbox({
    mode: "local",
    root: dir,
    inheritEnv: false,
    env: envRecord(childEnv(["SONARQUBE_TOKEN"])),
    timeoutMs
  });
  const supervisor = subagentSupervisor();
  let session: SubagentSessionRecord;
  try {
    const started = await supervisor.start({
      task: `Investigate SonarQube issue ${issue.key} (${issue.rule}) in ${issue.file}; follow the prompt file.`,
      profile,
      sandbox,
      timeoutMs,
      metadata: { issue: issue.key }
    });
    session = await supervisor.wait(started.id);
  } finally {
    await sandbox.dispose();
  }
  const result = session.result;
  const { tirionExit, timedOut } = outcomeFromSession(session);
  const stdout = result?.stdout ?? "";
  const stderr = result?.stderr ?? "";
  const file = join(dir, evidenceDir(issue), "verdict.json");
  let verdict: Verdict | undefined;
  if (existsSync(file)) {
    try {
      verdict = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      verdict = undefined;
    }
  }
  return {
    verdict,
    tirionExit,
    timedOut,
    sessionId: stderr.match(/session (sess_[a-z0-9]+)/)?.[1],
    subagentSessionId: session.id,
    transcriptTail: (stderr + "\n" + stdout).trim().slice(-1500)
  };
}
