import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Set the runs directory before importing log.ts, whose config reads it once at module load.
const dir = mkdtempSync(join(tmpdir(), "voir-log-"));
process.env.VOIR_RUNS_DIR = dir;
const { RunLog } = await import("../src/log.js");
after(() => rmSync(dir, { recursive: true, force: true }));

test("one event writes one JSONL line and one readable line with the right role", () => {
  const log = new RunLog("test-run");
  log.event("step.verify", { issue: "wazo_plugind/http.py:274", final: "safe", confirmed: true });

  const jsonl = readFileSync(join(dir, "test-run.jsonl"), "utf8").split("\n").filter(Boolean);
  assert.equal(jsonl.length, 1);
  const event = JSON.parse(jsonl[0]);
  assert.equal(event.kind, "step.verify");
  assert.equal(event.final, "safe");

  const readable = readFileSync(join(dir, "test-run.log"), "utf8").split("\n").filter(Boolean);
  assert.equal(readable.length, 1);
  assert.match(readable[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}verifier {4}/);
  assert.ok(readable[0].includes("safe"), readable[0]);
  assert.ok(readable[0].length <= 160);
});

test("an unknown kind falls back to crew and the kind itself", () => {
  const log = new RunLog("test-run-unknown");
  log.event("something.odd", { hidden: { nested: true } });
  const readable = readFileSync(join(dir, "test-run-unknown.log"), "utf8").split("\n").filter(Boolean);
  assert.equal(readable.length, 1);
  assert.ok(readable[0].includes("crew"), readable[0]);
  assert.ok(readable[0].includes("something.odd"), readable[0]);
  assert.ok(!readable[0].includes("nested"), "no object field may be written");
});
