import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSubagentSessionStore } from "@future-agi/omega-core";

// Keep the subagent store, prompts and worktrees out of the repository's .voir/ and parent folders.
const stateDir = mkdtempSync(join(tmpdir(), "voir-investigate-state-"));
process.env.VOIR_STATE_DIR = stateDir;
process.env.VOIR_WORKTREES = join(stateDir, "worktrees");
const { investigate, prepareWorktree, sweepStaleSubagents } = await import("../src/investigate.js");
const { paths } = await import("../src/config.js");
after(() => rmSync(stateDir, { recursive: true, force: true }));

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "voir-investigate-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeTirion(dir: string, issueKey: string, options: { sleepSec?: number } = {}) {
  const script = join(dir, "fake-tirion.sh");
  const envDump = join(dir, "env.txt");
  const argsDump = join(dir, "args.txt");
  const verdict = JSON.stringify({
    verdict: "fix",
    summary: "s",
    attack: "a",
    reasoning: "r",
    changedFiles: [],
    testCommand: "c",
    testResult: "passed",
    openQuestions: []
  });
  const body = options.sleepSec
    ? `#!/bin/sh\nsleep ${options.sleepSec}\n`
    : `#!/bin/sh
set -eu
printf '%s\\n' "$@" > '${argsDump}'
env > '${envDump}'
dir=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-C" ]; then dir="$arg"; fi
  prev="$arg"
done
mkdir -p "$dir/security-review/${issueKey}"
cat > "$dir/security-review/${issueKey}/verdict.json" <<'EOF'
${verdict}
EOF
exit 0
`;
  writeFileSync(script, body);
  chmodSync(script, 0o755);
  return { script, envDump, argsDump };
}

const issue = {
  key: "AY-10",
  rule: "python:S1",
  file: "src/app.py",
  line: 10,
  message: "test issue",
  severity: "HIGH",
  status: "OPEN"
};

test("investigate runs Tirion as a supervised subagent and keeps secrets out of its environment", async () => {
  await withTempDir(async (dir) => {
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });
    const fake = fakeTirion(dir, issue.key);
    const previousKey = process.env.FIREWORKS_API_KEY;
    const previousSonar = process.env.SONARQUBE_TOKEN;
    process.env.FIREWORKS_API_KEY = "fw_investigate_test_secret";
    process.env.SONARQUBE_TOKEN = "squ_investigate_test_secret";
    try {
      const outcome = await investigate(issue, worktree, { tirion: fake.script, timeoutSec: 5, timeoutMs: 15_000 });
      assert.equal(outcome.verdict?.verdict, "fix");
      assert.equal(outcome.tirionExit, 0);
      assert.equal(outcome.timedOut, false);
      assert.ok(outcome.subagentSessionId);

      const childEnvText = readFileSync(fake.envDump, "utf8");
      assert.ok(!childEnvText.includes("FIREWORKS_API_KEY"), "FIREWORKS_API_KEY must not reach the child");
      assert.ok(!childEnvText.includes("fw_investigate_test_secret"), "the key value must not reach the child");
      assert.ok(childEnvText.includes("SONARQUBE_TOKEN=squ_investigate_test_secret"));
      assert.ok(childEnvText.includes("PATH="));

      const args = readFileSync(fake.argsDump, "utf8").split("\n").filter(Boolean);
      const afterFlag = (flag: string) => args[args.indexOf(flag) + 1];
      assert.equal(args[0], "--prompt");
      assert.ok(args[1].startsWith("@"));
      assert.ok(afterFlag("--hooks-config")?.startsWith("@"));
      assert.equal(afterFlag("-C"), worktree);
      assert.equal(afterFlag("--access"), "workspace");
      assert.equal(afterFlag("--prompt-permission-mode"), "fail-on-ask");
      assert.equal(afterFlag("--timeout"), "5");

      const store = new FileSubagentSessionStore(join(stateDir, "subagents.json"));
      const recorded = await store.get(outcome.subagentSessionId!);
      assert.ok(recorded, "the Omega subagent session is recorded");
      assert.equal(recorded.status, "succeeded");
    } finally {
      if (previousKey === undefined) delete process.env.FIREWORKS_API_KEY;
      else process.env.FIREWORKS_API_KEY = previousKey;
      if (previousSonar === undefined) delete process.env.SONARQUBE_TOKEN;
      else process.env.SONARQUBE_TOKEN = previousSonar;
    }
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPid(file: string, timeoutMs = 5000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`pidfile ${file} was not written`);
}

test("investigate maps a timed-out subagent to timedOut", async () => {
  await withTempDir(async (dir) => {
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });
    const fake = fakeTirion(dir, issue.key, { sleepSec: 5 });
    const started = Date.now();
    const outcome = await investigate(issue, worktree, { tirion: fake.script, timeoutSec: 5, timeoutMs: 300 });
    assert.equal(outcome.timedOut, true);
    assert.equal(outcome.tirionExit, null);
    assert.equal(outcome.verdict, undefined);
    assert.ok(Date.now() - started < 4000, "the sleeper is stopped at the injected timeout");
  });
});

test("resume cleanup stops a recorded orphaned investigator and leaves unrelated processes alone", async () => {
  await withTempDir(async (dir) => {
    const worktree = join(dir, "worktree");
    mkdirSync(worktree, { recursive: true });
    const script = join(dir, "fake-tirion.sh");
    writeFileSync(script, "#!/bin/sh\ntrap 'exit 143' TERM\nwhile true; do sleep 1; done\n");
    chmodSync(script, 0o755);
    const orphan = { ...issue, key: "AY-20" };
    const unrelatedIssue = { ...issue, key: "AY-21" };
    const unrelated = spawn("sleep", ["60"], { stdio: "ignore" });
    const pidFile = join(paths.pids, `${orphan.key}.pid`);
    const unrelatedPidFile = join(paths.pids, `${unrelatedIssue.key}.pid`);
    let pid: number | undefined;
    let running: Promise<unknown> | undefined;
    try {
      running = investigate(orphan, worktree, { tirion: script, timeoutSec: 60, timeoutMs: 60_000 });
      pid = await waitForPid(pidFile);
      assert.ok(alive(pid), "the fake Tirion is running");

      const worktreeDir = join(paths.worktrees, orphan.key);
      mkdirSync(worktreeDir, { recursive: true });
      await assert.rejects(prepareWorktree(orphan, "HEAD"), /refusing to reset worktree/);

      mkdirSync(paths.pids, { recursive: true });
      writeFileSync(unrelatedPidFile, String(unrelated.pid));
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      await sweepStaleSubagents({ event: (kind, data = {}) => events.push({ kind, data }) });

      assert.equal(alive(pid), false, "the orphaned investigator is stopped");
      const killed = events.find((e) => e.kind === "subagent.killed" && e.data.issue === orphan.key);
      assert.ok(killed, "subagent.killed was logged");
      assert.equal(killed.data.pid, pid);
      assert.equal(
        events.some((e) => e.kind === "subagent.killed" && e.data.issue === unrelatedIssue.key),
        false
      );
      assert.ok(alive(unrelated.pid!), "the unrelated process is left alone");
      await running;
    } finally {
      if (pid !== undefined && alive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      unrelated.kill("SIGKILL");
      rmSync(pidFile, { force: true });
      rmSync(unrelatedPidFile, { force: true });
      rmSync(join(paths.worktrees, orphan.key), { recursive: true, force: true });
      if (running) await running.catch(() => {});
    }
  });
});
