import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSubagentSessionStore } from "@future-agi/omega-core";

// Keep the subagent store and prompts out of the repository's .voir/.
const stateDir = mkdtempSync(join(tmpdir(), "voir-investigate-state-"));
process.env.VOIR_STATE_DIR = stateDir;
const { investigate } = await import("../src/investigate.js");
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
