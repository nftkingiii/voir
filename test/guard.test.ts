import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv, assertPublishable } from "../src/guard.js";

test("childEnv drops FIREWORKS_API_KEY and keeps it when listed in keep", () => {
  const previous = process.env.FIREWORKS_API_KEY;
  const previousSonar = process.env.SONARQUBE_TOKEN;
  process.env.FIREWORKS_API_KEY = "fw_childenv_test_placeholder";
  process.env.SONARQUBE_TOKEN = "squ_childenv_test_placeholder";
  try {
    assert.equal(childEnv().FIREWORKS_API_KEY, undefined);
    assert.equal(childEnv().SONARQUBE_TOKEN, undefined);
    assert.equal(childEnv(["FIREWORKS_API_KEY"]).FIREWORKS_API_KEY, "fw_childenv_test_placeholder");
    assert.equal(childEnv(["SONARQUBE_TOKEN"]).SONARQUBE_TOKEN, "squ_childenv_test_placeholder");
    assert.ok(childEnv().PATH !== undefined || Object.keys(childEnv()).length > 0);
  } finally {
    if (previous === undefined) delete process.env.FIREWORKS_API_KEY;
    else process.env.FIREWORKS_API_KEY = previous;
    if (previousSonar === undefined) delete process.env.SONARQUBE_TOKEN;
    else process.env.SONARQUBE_TOKEN = previousSonar;
  }
});

test("assertPublishable throws on a diff containing a fake fw_ key and passes on a clean diff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voir-guard-"));
  const fakeKey = "fw_notaRealKey00000000"; // matches fw_[A-Za-z0-9]{16,}; never a real credential
  try {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
        stdio: "pipe"
      });
    git("init", "-q");
    git("config", "user.email", "voir@example.invalid");
    git("config", "user.name", "Voir");
    writeFileSync(join(dir, "notes.txt"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");

    writeFileSync(join(dir, "notes.txt"), "clean change\n");
    git("add", "-A");
    git("commit", "-q", "-m", "clean");
    await assertPublishable(dir, "HEAD~1"); // clean diff: must not throw

    writeFileSync(join(dir, "notes.txt"), `token: ${fakeKey}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "leak");
    await assert.rejects(assertPublishable(dir, "HEAD~1"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.length > 0);
      assert.ok(!err.message.includes(fakeKey), `error must not leak the value: ${err.message}`);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
