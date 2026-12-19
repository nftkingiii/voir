import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger.js";
import { issuesStartedInRun, reviewProgress } from "../src/night.js";

test("the limit counts issues finished before a restart in the same run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voir-night-"));
  try {
    const journalFile = join(dir, "journal.jsonl");
    writeFileSync(
      journalFile,
      [
        JSON.stringify({ epochId: "run-1:A", stepId: "worktree" }),
        JSON.stringify({ epochId: "run-0:Z", stepId: "worktree" })
      ].join("\n") + "\n"
    );
    const ledger = new Ledger(join(dir, "ledger.json"));
    await ledger.once("queue:A", async () => ({ runId: "run-1" }), async () => undefined);
    await ledger.once("queue:Z", async () => ({ runId: "run-0" }), async () => undefined);
    assert.deepEqual([...issuesStartedInRun("run-1", journalFile)], ["A"]);
    const afterRestart = reviewProgress("run-1", new Ledger(join(dir, "ledger.json")), [], journalFile);
    assert.equal(afterRestart.reviewed, 1);
    assert.equal(afterRestart.started, 1);
    assert.equal(2 - afterRestart.started, 1);

    appendFileSync(journalFile, JSON.stringify({ epochId: "run-1:B", stepId: "worktree" }) + "\n");
    const inProgress = reviewProgress("run-1", ledger, [], journalFile);
    assert.equal(inProgress.reviewed, 1);
    assert.equal(inProgress.started, 2);
    assert.equal(Math.max(0, 2 - inProgress.started), 0);
    await ledger.once("queue:B", async () => ({ runId: "run-1" }), async () => undefined);
    assert.equal(reviewProgress("run-1", ledger, [], journalFile).reviewed, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
