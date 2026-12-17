import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/shell.js";

test("run() ignores EPIPE when the child exits without reading stdin", async () => {
  const input = "x".repeat(1_000_000);
  for (let i = 0; i < 50; i++) {
    const result = await run("true", [], { input });
    assert.equal(result.code, 0);
  }
});
