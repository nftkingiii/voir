import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { config, paths } from "./config.js";
import { childEnv } from "./guard.js";
import type { Verdict } from "./investigate.js";
import { evidenceDir } from "./prompt.js";
import { must, run } from "./shell.js";
import type { SecurityIssue } from "./sonar.js";

/**
 * Voir does not take Tirion's word for it. It re-runs the attack test itself:
 *  - "fix":   the test must FAIL on the original code (the attack worked) and PASS on the fixed code,
 *             and the project's unit tests must not get worse.
 *  - "safe":  the test must PASS on the original code (the attack is blocked as it stands).
 *  - "false_positive": a test is optional; if there is one it must pass.
 *  - "undecided": nothing to check.
 * Anything that does not hold turns the verdict into "undecided", with the reason.
 */
export interface Check {
  name: string;
  expected: "pass" | "fail";
  actual: "pass" | "fail" | "error";
  ok: boolean;
  detail: string;
}

export interface Verification {
  confirmed: boolean;
  finalVerdict: Verdict["verdict"];
  checks: Check[];
  reason: string;
}

async function pytest(cwd: string, target: string): Promise<{ outcome: "pass" | "fail" | "error"; detail: string }> {
  const r = await run(config.python, ["-m", "pytest", target, "-q", "-p", "no:cacheprovider"], {
    cwd,
    env: childEnv(),
    timeoutMs: 600_000
  });
  const tail = (r.stdout + r.stderr).trim().split("\n").slice(-3).join(" | ");
  if (r.timedOut) return { outcome: "error", detail: `timed out: ${tail}` };
  // pytest: 0 all passed, 1 some failed, 2+ errors/usage/no tests collected
  if (r.code === 0) return { outcome: "pass", detail: tail };
  if (r.code === 1) return { outcome: "fail", detail: tail };
  return { outcome: "error", detail: `exit ${r.code}: ${tail}` };
}

/** A throwaway checkout of the original code with only the evidence folder copied in. */
async function originalWithEvidence(issue: SecurityIssue, dir: string, base: string): Promise<string> {
  const scratch = join(paths.worktrees, `${issue.key}-original`);
  if (existsSync(scratch)) {
    await run("git", ["worktree", "remove", "--force", scratch], { cwd: config.targetDir });
    rmSync(scratch, { recursive: true, force: true });
  }
  await must("git", ["worktree", "add", "-q", "--detach", scratch, base], { cwd: config.targetDir });
  cpSync(join(dir, evidenceDir(issue)), join(scratch, evidenceDir(issue)), { recursive: true });
  return scratch;
}

export async function verify(issue: SecurityIssue, dir: string, base: string, verdict: Verdict | undefined): Promise<Verification> {
  if (!verdict) {
    return { confirmed: false, finalVerdict: "undecided", checks: [], reason: "Tirion left no readable verdict.json" };
  }
  if (verdict.verdict === "undecided") {
    return { confirmed: true, finalVerdict: "undecided", checks: [], reason: "Tirion could not decide; nothing to verify" };
  }
  const test = join(evidenceDir(issue), "test_attack.py");
  const checks: Check[] = [];
  const add = (name: string, expected: "pass" | "fail", r: { outcome: "pass" | "fail" | "error"; detail: string }) =>
    checks.push({ name, expected, actual: r.outcome, ok: r.outcome === expected, detail: r.detail });

  if (!existsSync(join(dir, test))) {
    if (verdict.verdict === "false_positive") {
      return { confirmed: true, finalVerdict: "false_positive", checks, reason: "No attack test; the verdict rests on reasoning only" };
    }
    return { confirmed: false, finalVerdict: "undecided", checks, reason: `Verdict "${verdict.verdict}" came without ${test}` };
  }

  if (verdict.verdict === "fix") {
    add("attack test on the fixed code", "pass", await pytest(dir, test));
    const original = await originalWithEvidence(issue, dir, base);
    add("attack test on the original code", "fail", await pytest(original, test));
    const before = await pytest(original, "wazo_plugind/tests");
    const after = await pytest(dir, "wazo_plugind/tests");
    checks.push({
      name: "existing unit tests",
      expected: "pass",
      actual: after.outcome,
      ok: after.outcome === "pass" || after.outcome === before.outcome,
      detail: `before: ${before.outcome} (${before.detail}); after: ${after.outcome} (${after.detail})`
    });
    await run("git", ["worktree", "remove", "--force", original], { cwd: config.targetDir });
  } else {
    // "safe" and "false_positive": the unchanged code must already block the attack.
    const original = await originalWithEvidence(issue, dir, base);
    add("attack test on the original code", "pass", await pytest(original, test));
    await run("git", ["worktree", "remove", "--force", original], { cwd: config.targetDir });
  }

  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    return {
      confirmed: false,
      finalVerdict: "undecided",
      checks,
      reason: `Tirion said "${verdict.verdict}" but Voir's re-run disagreed: ${failed.map((c) => `${c.name} was ${c.actual}, expected ${c.expected}`).join("; ")}`
    };
  }
  return { confirmed: true, finalVerdict: verdict.verdict, checks, reason: "Voir's own re-run matches the verdict" };
}
