import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { paths } from "./config.js";

/**
 * Exactly-once outward actions.
 *
 * Omega's durable epochs replay finished steps, but a step that was running when the process died is
 * re-run, and its side effect (a pushed branch, an opened pull request, a queued approval) may already
 * exist. Every outward action therefore goes through `once`: it records the intent first, and on a
 * re-run asks `find` whether the effect already happened before calling `act` again.
 */
type Entry = { status: "intended" | "done"; at: string; result?: unknown; recoveredBy?: "find" };

export class Ledger {
  private entries: Record<string, Entry>;

  constructor(private readonly file = paths.ledger) {
    this.entries = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.entries, null, 2));
    renameSync(tmp, this.file); // atomic replace: a kill never leaves half a ledger
  }

  get(key: string): Entry | undefined {
    return this.entries[key];
  }

  /** Issue keys whose queue step finished for the given run, read from the existing ledger entries. */
  finishedIssuesForRun(runId: string): Set<string> {
    const keys = new Set<string>();
    for (const [key, entry] of Object.entries(this.entries)) {
      if (!key.startsWith("queue:") || entry.status !== "done") continue;
      const result = entry.result as { runId?: unknown } | undefined;
      if (result && result.runId === runId) keys.add(key.slice("queue:".length));
    }
    return keys;
  }

  async once<T>(
    key: string,
    act: () => Promise<T>,
    find: () => Promise<T | undefined>,
    onEvent?: (kind: "skipped" | "recovered" | "acted", key: string) => void
  ): Promise<T> {
    const entry = this.entries[key];
    if (entry?.status === "done") {
      onEvent?.("skipped", key);
      return entry.result as T;
    }
    if (entry?.status === "intended") {
      // We crashed between deciding and recording the outcome: look before acting again.
      const existing = await find();
      if (existing !== undefined) {
        this.entries[key] = { status: "done", at: new Date().toISOString(), result: existing, recoveredBy: "find" };
        this.save();
        onEvent?.("recovered", key);
        return existing;
      }
    }
    this.entries[key] = { status: "intended", at: new Date().toISOString() };
    this.save();
    const result = await act();
    this.entries[key] = { status: "done", at: new Date().toISOString(), result };
    this.save();
    onEvent?.("acted", key);
    return result;
  }
}
