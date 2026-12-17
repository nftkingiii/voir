import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModelProvider } from "@future-agi/omega-core";
import { triageIssues, WHY_MAX } from "../src/crew/triage.js";
import type { SecurityIssue } from "../src/sonar.js";

const issue = (key: string, severity: string, file = "src/app.py", line = 10): SecurityIssue => ({
  key,
  rule: "python:S1",
  file,
  line,
  message: `issue ${key}`,
  severity,
  status: "OPEN"
});

/** A stand-in chat-completions provider: never touches the network. */
function fakeProvider(reply: string | (() => Promise<string>)): ModelProvider {
  return {
    id: "fake-triage",
    supports: ["text"],
    generate: async () => ({ content: typeof reply === "function" ? await reply() : reply })
  };
}

function collect() {
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  return { events, event: (kind: string, data: Record<string, unknown> = {}) => events.push({ kind, data }) };
}

test("triage keeps valid model output and logs triage.done", async () => {
  const issues = [issue("AY-1", "MEDIUM", "tests/helper.py", 5), issue("AY-2", "HIGH", "src/api.py", 12)];
  const reply = JSON.stringify({
    order: [
      { issueKey: "AY-2", why: "reachable request handler trusts user input" },
      { issueKey: "AY-1", why: "test helper only, lower priority" }
    ],
    skip: []
  });
  const log = collect();
  const result = await triageIssues(issues, { provider: fakeProvider(reply), event: log.event });
  assert.equal(result.fallback, false);
  assert.deepEqual(
    result.order.map((d) => d.issueKey),
    ["AY-2", "AY-1"]
  );
  assert.deepEqual(result.skip, []);
  assert.equal(
    log.events.some((e) => e.kind === "triage.fallback"),
    false
  );
  const done = log.events.find((e) => e.kind === "triage.done");
  assert.ok(done);
  assert.equal(done.data.ordered, 2);
  assert.equal(done.data.skipped, 0);
  assert.equal(done.data.model, "fake-triage");
  assert.equal(done.data.fallback, false);
});

test("triage falls back to SonarQube severity order when the model output does not validate", async () => {
  const issues = [issue("AY-1", "MEDIUM"), issue("AY-2", "BLOCKER"), issue("AY-3", "LOW")];
  const cases: Array<{ name: string; reply: string | (() => Promise<string>) }> = [
    { name: "non-JSON", reply: "not json at all" },
    {
      name: "missing key",
      reply: JSON.stringify({ order: [{ issueKey: "AY-1", why: "a" }, { issueKey: "AY-2", why: "b" }], skip: [] })
    },
    {
      name: "duplicate key",
      reply: JSON.stringify({
        order: [
          { issueKey: "AY-1", why: "a" },
          { issueKey: "AY-2", why: "b" },
          { issueKey: "AY-3", why: "c" }
        ],
        skip: [{ issueKey: "AY-1", why: "duplicate" }]
      })
    },
    {
      name: "why too long",
      reply: JSON.stringify({
        order: [
          { issueKey: "AY-1", why: "a".repeat(WHY_MAX + 1) },
          { issueKey: "AY-2", why: "b" },
          { issueKey: "AY-3", why: "c" }
        ],
        skip: []
      })
    },
    {
      name: "model throws",
      reply: async () => {
        throw new Error("endpoint down");
      }
    }
  ];
  for (const c of cases) {
    const log = collect();
    const result = await triageIssues(issues, { provider: fakeProvider(c.reply), event: log.event });
    assert.equal(result.fallback, true, c.name);
    assert.deepEqual(
      result.order.map((d) => d.issueKey),
      ["AY-2", "AY-1", "AY-3"],
      c.name
    );
    assert.deepEqual(result.skip, [], c.name);
    assert.ok(
      result.order.every((d) => d.why.length <= WHY_MAX),
      c.name
    );
    const fallbackEvent = log.events.find((e) => e.kind === "triage.fallback");
    assert.ok(fallbackEvent, c.name);
    assert.equal(typeof fallbackEvent.data.reason, "string", c.name);
    assert.ok(String(fallbackEvent.data.reason).length > 0, c.name);
    const done = log.events.find((e) => e.kind === "triage.done");
    assert.ok(done, c.name);
    assert.equal(done.data.fallback, true, c.name);
  }
});

test("triage falls back when the model does not answer before the timeout", async () => {
  const issues = [issue("AY-1", "MEDIUM"), issue("AY-2", "HIGH")];
  const log = collect();
  const result = await triageIssues(issues, {
    provider: fakeProvider(() => new Promise<string>(() => {})),
    timeoutMs: 50,
    event: log.event
  });
  assert.equal(result.fallback, true);
  assert.deepEqual(
    result.order.map((d) => d.issueKey),
    ["AY-2", "AY-1"]
  );
  const fallbackEvent = log.events.find((e) => e.kind === "triage.fallback");
  assert.ok(fallbackEvent);
  assert.match(String(fallbackEvent.data.reason), /timed out/i);
});
