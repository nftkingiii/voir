import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModelProvider } from "@future-agi/omega-core";
import { fallbackBrief, writeNightBrief, type NightFacts } from "../src/crew/reporter.js";

const facts: NightFacts = {
  hours: 1.2,
  reviewed: 3,
  verdicts: { fix: 1, safe: 1, false_positive: 0, undecided: 1 },
  confirmed: 2,
  unconfirmed: 1,
  prsOpened: 1,
  sonar: [{ pr: 12, gate: "OK", newSecurityIssues: 0 }],
  sonarAnalysed: 1,
  sonarPassed: 1,
  sonarFailed: 0,
  sonarNewSecurityIssues: 0,
  resumes: 0,
  replays: 0,
  fallbacks: 0,
  gaveUp: 0,
  errors: 0
};

/** A stand-in chat-completions provider: never touches the network. */
function fakeProvider(reply: string | (() => Promise<string>)): ModelProvider {
  return {
    id: "fake-reporter",
    supports: ["text"],
    generate: async () => ({ content: typeof reply === "function" ? await reply() : reply })
  };
}

function collect() {
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  return { events, event: (kind: string, data: Record<string, unknown> = {}) => events.push({ kind, data }) };
}

test("reporter keeps a valid paragraph and logs reporter.done", async () => {
  const paragraph =
    "No errors, gave-ups or restarts were logged. Voir reviewed 3 issues in 1.2 hours and opened 1 pull request. SonarQube analysed 1 pull request and the gate passed with 0 new security issues. Two verdicts were confirmed by re-run and 1 was not.";
  const log = collect();
  const result = await writeNightBrief(facts, { provider: fakeProvider(JSON.stringify({ paragraph })), event: log.event });
  assert.equal(result.fallback, false);
  assert.equal(result.paragraph, paragraph);
  assert.equal(
    log.events.some((e) => e.kind === "reporter.fallback"),
    false
  );
  const done = log.events.find((e) => e.kind === "reporter.done");
  assert.ok(done);
  assert.equal(done.data.fallback, false);
  assert.equal(done.data.model, "fake-reporter");
});

test("reporter falls back when the paragraph invents a number", async () => {
  const log = collect();
  const paragraph = "Voir reviewed 3 issues and fixed 999 of them.";
  const result = await writeNightBrief(facts, { provider: fakeProvider(JSON.stringify({ paragraph })), event: log.event });
  assert.equal(result.fallback, true);
  assert.equal(result.paragraph, fallbackBrief(facts));
  const fallback = log.events.find((e) => e.kind === "reporter.fallback");
  assert.ok(fallback);
  assert.match(String(fallback.data.reason), /999/);
  const done = log.events.find((e) => e.kind === "reporter.done");
  assert.ok(done);
  assert.equal(done.data.fallback, true);
});

test("reporter falls back when the model does not answer before the timeout", async () => {
  const log = collect();
  const result = await writeNightBrief(facts, {
    provider: fakeProvider(() => new Promise<string>(() => {})),
    timeoutMs: 50,
    event: log.event
  });
  assert.equal(result.fallback, true);
  assert.equal(result.paragraph, fallbackBrief(facts));
  const fallback = log.events.find((e) => e.kind === "reporter.fallback");
  assert.ok(fallback);
  assert.match(String(fallback.data.reason), /timed out/i);
});
