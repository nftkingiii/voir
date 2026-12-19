import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryPermissionStore, type PermissionRequestRecord } from "@future-agi/omega-core";
import { config } from "../src/config.js";
import { Ledger } from "../src/ledger.js";
import { runMorning, type GhRunner, type MorningSonar } from "../src/morning.js";
import type { PullRequestAnalysis } from "../src/sonar.js";

async function addRequest(
  store: InMemoryPermissionStore,
  status: PermissionRequestRecord["status"],
  args: Record<string, unknown>,
  decisionReason?: string
): Promise<PermissionRequestRecord> {
  const now = new Date().toISOString();
  const issueKey = String(args.issueKey);
  const record: PermissionRequestRecord = {
    id: `voir-${issueKey}`,
    status,
    toolName: "voir_land_verdict",
    callId: `run:${issueKey}`,
    runId: "night-test",
    traceId: "night-test",
    agentId: "voir",
    sessionId: "night-test",
    reason: "test",
    arguments: args as PermissionRequestRecord["arguments"],
    argumentKeys: Object.keys(args),
    permissions: [],
    requestedAt: now,
    updatedAt: now,
    ...(decisionReason !== undefined ? { decisionReason } : {})
  };
  await store.createRequest(record);
  return record;
}

async function makeStore(
  status: PermissionRequestRecord["status"],
  args: Record<string, unknown>,
  decisionReason?: string
): Promise<InMemoryPermissionStore> {
  const store = new InMemoryPermissionStore();
  await addRequest(store, status, args, decisionReason);
  return store;
}

function tempLedger() {
  const dir = mkdtempSync(join(tmpdir(), "voir-morning-"));
  return { dir, ledger: new Ledger(join(dir, "ledger.json")), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function collect() {
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  return { events, event: (kind: string, data: Record<string, unknown> = {}) => events.push({ kind, data }) };
}

function fakeGh(view?: (pr: number) => any) {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify(view ? view(Number(args[2])) : { state: "OPEN", mergeable: "MERGEABLE", isDraft: true });
    }
    return "";
  };
  const writes = () => calls.filter((args) => !(args[0] === "pr" && (args[1] === "view" || args[1] === "list")));
  return { gh, calls, writes };
}

function fakeSonar(options: { analysis?: PullRequestAnalysis; failTransitions?: Set<string> } = {}) {
  const analysisCalls: number[] = [];
  const transitions: Array<{ issue: string; transition: string }> = [];
  const comments: Array<{ issue: string; text: string }> = [];
  const sonar: MorningSonar = {
    async pullRequestAnalysis(pr) {
      analysisCalls.push(pr);
      return options.analysis ?? { analysed: true, gate: "OK", newSecurityIssues: 0 };
    },
    async transitionIssue(issue, transition) {
      transitions.push({ issue, transition });
      if (options.failTransitions?.has(transition)) throw new Error(`${transition} rejected by SonarQube`);
    },
    async addIssueComment(issue, text) {
      comments.push({ issue, text });
    }
  };
  return { sonar, analysisCalls, transitions, comments };
}

test("a pending request causes no action", async () => {
  const store = await makeStore("pending", { issueKey: "P1", verdict: "fix", pr: 4, confirmedByRerun: true });
  const gh = fakeGh();
  const sonar = fakeSonar();
  const log = collect();
  const { ledger, cleanup } = tempLedger();
  try {
    const summary = await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: log.event });
    assert.equal(gh.calls.length, 0);
    assert.equal(sonar.analysisCalls.length, 0);
    assert.equal(sonar.transitions.length, 0);
    assert.equal(sonar.comments.length, 0);
    assert.equal(summary.counts.pending, 1);
    assert.ok(log.events.some((e) => e.kind === "morning.pending"));
  } finally {
    cleanup();
  }
});

test("an approved fix with gate OK is merged once and a second apply merges nothing", async () => {
  const store = await makeStore("approved", { issueKey: "F1", verdict: "fix", pr: 7, confirmedByRerun: true });
  const gh = fakeGh();
  const sonar = fakeSonar();
  const { ledger, cleanup } = tempLedger();
  try {
    const first = await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    assert.equal(first.counts.landed, 1);
    const ready = gh.calls.filter((c) => c[0] === "pr" && c[1] === "ready");
    const merge = gh.calls.filter((c) => c[0] === "pr" && c[1] === "merge");
    assert.equal(ready.length, 1);
    assert.equal(merge.length, 1);
    assert.ok(merge[0].includes("--squash"));
    assert.ok(merge[0].includes("--delete-branch"));
    assert.equal(merge[0][merge[0].indexOf("--repo") + 1], config.targetRepo);
    const callsAfterFirst = gh.calls.length;
    const second = await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    assert.equal(gh.calls.length, callsAfterFirst);
    assert.equal(gh.calls.filter((c) => c[0] === "pr" && c[1] === "merge").length, 1);
    assert.equal(second.counts.landed, 0);
  } finally {
    cleanup();
  }
});

test("an approved fix with gate ERROR or no analysis is blocked and not merged", async () => {
  for (const [name, analysis] of [
    ["ERROR gate", { analysed: true, gate: "ERROR", newSecurityIssues: 1 }],
    ["no analysis", { analysed: false }]
  ] as Array<[string, PullRequestAnalysis]>) {
    const store = await makeStore("approved", { issueKey: "F2", verdict: "fix", pr: 8, confirmedByRerun: true });
    const gh = fakeGh();
    const sonar = fakeSonar({ analysis });
    const log = collect();
    const { ledger, cleanup } = tempLedger();
    try {
      await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: log.event });
      assert.equal(gh.writes().length, 0, name);
      assert.ok(log.events.some((e) => e.kind === "morning.blocked"), name);
      assert.notEqual(ledger.get("morning:F2:merge")?.status, "done", name);
      assert.equal((await store.getRequest("voir-F2"))?.status, "approved", name);
    } finally {
      cleanup();
    }
  }
});

test("an approved false_positive transitions to falsepositive and comments once", async () => {
  const store = await makeStore("approved", {
    issueKey: "FP1",
    verdict: "false_positive",
    pr: 9,
    prUrl: "https://github.com/nftkingiii/wazo-plugind/pull/9",
    confirmedByRerun: true
  });
  const gh = fakeGh();
  const sonar = fakeSonar();
  const { ledger, cleanup } = tempLedger();
  try {
    await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    assert.deepEqual(sonar.transitions, [{ issue: "FP1", transition: "falsepositive" }]);
    assert.equal(sonar.comments.length, 1);
    assert.match(sonar.comments[0].text, /pull\/9/);
    assert.match(sonar.comments[0].text, /security-review\/FP1\/test_attack\.py/);
    assert.equal(gh.calls.filter((c) => c[1] === "comment").length, 1);
    assert.equal(gh.calls.filter((c) => c[1] === "close").length, 1);
    const callsAfterFirst = gh.calls.length;
    await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    assert.equal(sonar.transitions.length, 1);
    assert.equal(sonar.comments.length, 1);
    assert.equal(gh.calls.length, callsAfterFirst);
  } finally {
    cleanup();
  }
});

test("a safe verdict calls accept and falls back to wontfix when accept is rejected", async () => {
  const store = await makeStore("approved", { issueKey: "S1", verdict: "safe", pr: 10, confirmedByRerun: true });
  const gh = fakeGh();
  const sonar = fakeSonar({ failTransitions: new Set(["accept"]) });
  const { ledger, cleanup } = tempLedger();
  try {
    await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    assert.deepEqual(sonar.transitions, [
      { issue: "S1", transition: "accept" },
      { issue: "S1", transition: "wontfix" }
    ]);
    assert.equal(sonar.comments.length, 1);
    assert.match(sonar.comments[0].text, /wontfix/);
    await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    assert.equal(sonar.transitions.length, 2);
    assert.equal(sonar.comments.length, 1);
  } finally {
    cleanup();
  }
});

test("a rejected request with a PR closes it with the reason once", async () => {
  const store = await makeStore("rejected", { issueKey: "R1", verdict: "fix", pr: 3, confirmedByRerun: true }, "not exploitable here");
  const gh = fakeGh();
  const sonar = fakeSonar();
  const { ledger, cleanup } = tempLedger();
  try {
    await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    const comment = gh.calls.find((c) => c[1] === "comment");
    const close = gh.calls.filter((c) => c[1] === "close");
    assert.ok(comment);
    assert.match(comment.join(" "), /not exploitable here/);
    assert.equal(close.length, 1);
    assert.equal((ledger.get("morning:R1:reject")?.result as any)?.reason, "not exploitable here");
    const callsAfterFirst = gh.calls.length;
    await runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event });
    assert.equal(gh.calls.length, callsAfterFirst);
    assert.equal(gh.calls.filter((c) => c[1] === "close").length, 1);
  } finally {
    cleanup();
  }
});

test("a dry run makes no write calls at all", async () => {
  const store = new InMemoryPermissionStore();
  await addRequest(store, "approved", { issueKey: "D1", verdict: "fix", pr: 1, confirmedByRerun: true });
  await addRequest(store, "approved", { issueKey: "D2", verdict: "safe", pr: 2, confirmedByRerun: true });
  await addRequest(store, "rejected", { issueKey: "D3", verdict: "fix", pr: 3, confirmedByRerun: true }, "no");
  const gh = fakeGh();
  const sonar = fakeSonar();
  const log = collect();
  const { ledger, cleanup } = tempLedger();
  try {
    await runMorning({ apply: false, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: log.event });
    assert.equal(gh.writes().length, 0);
    assert.equal(sonar.transitions.length, 0);
    assert.equal(sonar.comments.length, 0);
    assert.equal(ledger.get("morning:D1:merge"), undefined);
    assert.equal(ledger.get("morning:D2:transition"), undefined);
    assert.equal(ledger.get("morning:D3:reject"), undefined);
    assert.equal((await store.getRequest("voir-D1"))?.status, "approved");
    assert.equal(log.events.find((e) => e.kind === "morning.start")?.data.mode, "dry run");
  } finally {
    cleanup();
  }
});

test("a repository other than config.targetRepo is refused", async () => {
  const store = await makeStore("approved", {
    issueKey: "X1",
    verdict: "fix",
    pr: 5,
    repo: "someone/else",
    confirmedByRerun: true
  });
  const gh = fakeGh();
  const sonar = fakeSonar();
  const { ledger, cleanup } = tempLedger();
  try {
    await assert.rejects(
      runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event }),
      /Refusing to write/
    );
    assert.equal(gh.calls.length, 0);
    assert.equal(sonar.analysisCalls.length, 0);
    assert.equal(ledger.get("morning:X1:merge"), undefined);
  } finally {
    cleanup();
  }
});

test("an upstream config.targetRepo is refused", async () => {
  const original = config.targetRepo;
  const store = await makeStore("approved", { issueKey: "X2", verdict: "fix", pr: 6, confirmedByRerun: true });
  const gh = fakeGh();
  const sonar = fakeSonar();
  const { ledger, cleanup } = tempLedger();
  try {
    config.targetRepo = "wazo-platform/wazo-plugind";
    await assert.rejects(
      runMorning({ apply: true, store, gh: gh.gh, sonar: sonar.sonar, ledger, event: collect().event }),
      /upstream/
    );
    assert.equal(gh.calls.length, 0);
    assert.equal(sonar.analysisCalls.length, 0);
  } finally {
    config.targetRepo = original;
    cleanup();
  }
});
