import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CrewMailbox, handoffAttemptsExhausted } from "../src/crew/mailbox.js";
import { Ledger } from "../src/ledger.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "voir-mailbox-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("sending the same issue twice gives one message", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "mailbox.json");
    const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const mailbox = new CrewMailbox({ file, event: (kind, data = {}) => events.push({ kind, data }) });
    const first = await mailbox.sendHandoff("AY-1", "reachable request handler", 1);
    const second = await mailbox.sendHandoff("AY-1", "reachable request handler", 1);
    assert.ok(first);
    assert.equal(second?.id, first?.id);
    const all = await mailbox.allDeliveries();
    assert.equal(all.length, 1);
    assert.equal(all[0].message.to.id, "investigator");
    assert.deepEqual(all[0].message.content, { issueKey: "AY-1", why: "reachable request handler", rank: 1 });
    // A fresh instance (a restarted night) still sees the message.
    const restarted = new CrewMailbox({ file });
    assert.equal(await restarted.hasIssue("AY-1"), true);
    assert.equal(
      events.filter((e) => e.kind === "handoff.sent").length,
      2
    );

    // The ledger already finished another issue: nothing is handed over for it.
    const ledger = new Ledger(join(dir, "ledger.json"));
    await ledger.once(
      "queue:AY-2",
      async () => ({ requestId: "q1" }),
      async () => ({ requestId: "q1" })
    );
    const skipped = await mailbox.sendHandoff("AY-2", "already done", 2, ledger);
    assert.equal(skipped, undefined);
    assert.equal((await mailbox.allDeliveries()).length, 1);
  });
});

test("claim then ack empties the queue", async () => {
  await withTempDir(async (dir) => {
    const mailbox = new CrewMailbox({ file: join(dir, "mailbox.json") });
    await mailbox.sendHandoff("AY-1", "why", 1);
    const claim = await mailbox.claimNext(60);
    assert.ok(claim);
    assert.equal(claim.issueKey, "AY-1");
    assert.equal(claim.why, "why");
    assert.equal(claim.rank, 1);
    assert.equal(await mailbox.claimNext(60), undefined);
    await mailbox.ack(claim, "issue AY-1 finished");
    assert.equal(await mailbox.claimNext(60), undefined);
    const all = await mailbox.allDeliveries();
    assert.equal(all.length, 1);
    assert.equal(all[0].status, "acknowledged");
  });
});

test("a claim with no ack becomes claimable again after the lease runs out", async () => {
  await withTempDir(async (dir) => {
    const mailbox = new CrewMailbox({ file: join(dir, "mailbox.json") });
    await mailbox.sendHandoff("AY-1", "why", 1);
    const first = await mailbox.claimNext(1);
    assert.ok(first);
    assert.equal(first.delivery.attempts, 1);
    assert.equal(await mailbox.claimNext(60), undefined);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = await mailbox.claimNext(60);
    assert.ok(second);
    assert.equal(second.issueKey, "AY-1");
    assert.equal(second.delivery.id, first.delivery.id);
    assert.equal(second.delivery.attempts, 2);
  });
});

test("takeover reclaims an unacked claim straight away", async () => {
  await withTempDir(async (dir) => {
    const mailbox = new CrewMailbox({ file: join(dir, "mailbox.json") });
    await mailbox.sendHandoff("AY-9", "why", 1);
    const held = await mailbox.claimNext(3600);
    assert.ok(held);
    assert.equal(await mailbox.claimNext(60), undefined);
    const taken = await mailbox.claimNext(3600, { takeOver: true });
    assert.ok(taken);
    assert.equal(taken.issueKey, "AY-9");
    assert.equal(taken.delivery.id, held.delivery.id);
    assert.equal(taken.delivery.attempts, 2);
  });
});

test("a handoff is given up on its third attempt", async () => {
  await withTempDir(async (dir) => {
    const mailbox = new CrewMailbox({ file: join(dir, "mailbox.json") });
    await mailbox.sendHandoff("AY-3", "why", 1);
    const first = await mailbox.claimNext(3600, { takeOver: true });
    assert.ok(first);
    assert.equal(first.delivery.attempts, 1);
    assert.equal(handoffAttemptsExhausted(first), false);
    const second = await mailbox.claimNext(3600, { takeOver: true });
    assert.ok(second);
    assert.equal(second.delivery.attempts, 2);
    assert.equal(handoffAttemptsExhausted(second), false);
    const third = await mailbox.claimNext(3600, { takeOver: true });
    assert.ok(third);
    assert.equal(third.delivery.attempts, 3);
    assert.equal(handoffAttemptsExhausted(third), true);
    await mailbox.ack(third, "Voir gave up on AY-3 after 3 attempts");
    assert.equal(await mailbox.claimNext(3600, { takeOver: true }), undefined);
    const all = await mailbox.allDeliveries();
    assert.equal(all.length, 1);
    assert.equal(all[0].status, "acknowledged");
    assert.match(all[0].acknowledgement?.summary ?? "", /gave up/);
  });
});
