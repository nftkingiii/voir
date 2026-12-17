import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  transcriptTail: string;
}

/** Hand the issue to Tirion, headless. Tirion reads SonarQube through MCP and writes the evidence files. */
export async function investigate(issue: SecurityIssue, dir: string): Promise<InvestigationOutcome> {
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
  const r = await run(
    config.tirion,
    [
      "--prompt", `@${promptFile}`,
      "--hooks-config", `@${hooksFile}`,
      "-C", dir,
      "--access", "workspace",
      // Nobody is awake: anything that would need a human's yes fails the run instead of being guessed.
      "--prompt-permission-mode", "fail-on-ask",
      "--timeout", String(config.tirionTimeoutSec)
    ],
    { cwd: dir, env: childEnv(["SONARQUBE_TOKEN"]), timeoutMs: (config.tirionTimeoutSec + 60) * 1000 }
  );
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
    tirionExit: r.code,
    timedOut: r.timedOut,
    sessionId: r.stderr.match(/session (sess_[a-z0-9]+)/)?.[1],
    transcriptTail: (r.stderr + "\n" + r.stdout).trim().slice(-1500)
  };
}
