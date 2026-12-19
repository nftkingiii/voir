import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDuration } from "../src/report.js";

test("duration is formatted for people", () => {
  assert.equal(formatDuration(3), "3 minutes");
  assert.equal(formatDuration(378), "6 h 18 min");
});
