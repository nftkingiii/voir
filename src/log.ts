import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

/** One timestamped line per event, in runs/<runId>.jsonl, flushed immediately so a kill loses nothing written. */
export class RunLog {
  readonly file: string;

  constructor(readonly runId: string) {
    mkdirSync(config.runsDir, { recursive: true });
    this.file = join(config.runsDir, `${runId}.jsonl`);
  }

  event(kind: string, data: Record<string, unknown> = {}): void {
    const line = { at: new Date().toISOString(), run: this.runId, pid: process.pid, kind, ...data };
    appendFileSync(this.file, JSON.stringify(line) + "\n");
    const detail = Object.entries(data)
      .filter(([, v]) => typeof v !== "object")
      .map(([k, v]) => `${k}=${String(v).slice(0, 80)}`)
      .join(" ");
    console.log(`${line.at} ${kind}${detail ? " " + detail : ""}`);
  }
}
