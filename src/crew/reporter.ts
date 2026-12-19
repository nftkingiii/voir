import type { JsonObject, ModelProvider } from "@future-agi/omega-core";
import { errorReason, runJsonAgent } from "./agent.js";

export type ReporterEvent = (kind: string, data?: Record<string, unknown>) => void;

/** The facts JSON the morning report hands to the reporter agent. */
export interface NightFacts {
  /** Human-readable duration: "3 minutes" under an hour, "6 h 18 min" from an hour up. */
  duration: string;
  durationHours: number;
  durationMinutes: number;
  reviewed: number;
  verdicts: { fix: number; safe: number; false_positive: number; undecided: number };
  confirmed: number;
  /** Distinct issues waiting on a human decision that Voir could not settle. */
  needsYou: number;
  /** Subset of needsYou: undecided because Voir's re-run disagreed with Tirion. */
  overruled: number;
  prsOpened: number;
  sonar: Array<{ pr: number; gate: string; newSecurityIssues: number }>;
  sonarAnalysed: number;
  sonarPassed: number;
  sonarFailed: number;
  sonarNewSecurityIssues: number;
  resumes: number;
  replays: number;
  fallbacks: number;
  gaveUp: number;
  errors: number;
}

export const REPORTER_TIMEOUT_MS = 60_000;
export const BRIEF_MAX = 600;

const BRIEF_OUTPUT: JsonObject = {
  type: "object",
  properties: { paragraph: { type: "string", maxLength: BRIEF_MAX } },
  required: ["paragraph"],
  additionalProperties: false
};

const INSTRUCTIONS = `You are the reporter of Voir, an overnight security review crew.
Write "The night in brief": 3 to 5 plain sentences for the engineer who wakes up to the morning report.
Rules:
- Be honest about what went wrong first: errors, gave-ups, restarts, model fallbacks, failed SonarQube gates.
- When issues need a human decision, state needsYou and overruled as one group, for example "1 issue needs you: Voir's re-run overruled Tirion's verdict." overruled is part of needsYou, not extra: never add them or describe them as separate items.
- Use no hype and no selling adjectives.
- Use only numbers that appear in the facts JSON. Never invent or calculate a number.
- Keep the paragraph to ${BRIEF_MAX} characters or fewer.
- Reply with JSON {"paragraph": "..."} and nothing else.`;

function collectNumbers(value: unknown, out: Set<number>): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, out);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) collectNumbers(item, out);
  }
}

const wordNumbers: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12
};

/** Code-side validation: 600 characters or fewer, every number appears among the facts' values, and any "N issues need ..." total matches needsYou. */
export function validateBrief(paragraph: string, facts: NightFacts): string {
  const cleaned = paragraph.trim();
  if (cleaned.length === 0) throw new Error("reporter paragraph is empty");
  if (cleaned.length > BRIEF_MAX) {
    throw new Error(`reporter paragraph is ${cleaned.length} characters, over ${BRIEF_MAX}`);
  }
  const allowed = new Set<number>();
  collectNumbers(facts, allowed);
  for (const token of cleaned.match(/\d+(?:\.\d+)?/g) ?? []) {
    if (!allowed.has(Number(token))) {
      throw new Error(`reporter paragraph uses number ${token} that is not in the facts`);
    }
  }
  for (const match of cleaned.matchAll(/\b(\d+(?:\.\d+)?|[a-z]+)\s+(?:items?|issues?|findings?)\s+need(?:s)?\b/gi)) {
    const raw = match[1].toLowerCase();
    const total = wordNumbers[raw] ?? (Number.isFinite(Number(raw)) ? Number(raw) : undefined);
    if (total !== undefined && total !== facts.needsYou) {
      throw new Error(`reporter paragraph says "${match[0]}" but needsYou is ${facts.needsYou}`);
    }
  }
  return cleaned;
}

/** Deterministic paragraph built from the same facts, used when the model fails. */
export function fallbackBrief(facts: NightFacts): string {
  const problems: string[] = [];
  if (facts.errors > 0) problems.push(`${facts.errors} errors`);
  if (facts.gaveUp > 0) problems.push(`${facts.gaveUp} gave up`);
  if (facts.resumes > 0) problems.push(`${facts.resumes} restarts`);
  if (facts.fallbacks > 0) problems.push(`${facts.fallbacks} model fallbacks`);
  const lead = problems.length
    ? `What went wrong first: ${problems.join(", ")}.`
    : "Nothing went wrong in the log: no errors, gave-ups, restarts or model fallbacks.";
  const needsYou =
    facts.needsYou === 0
      ? "No issues need you."
      : facts.overruled === 0
        ? `${facts.needsYou} ${facts.needsYou === 1 ? "issue needs" : "issues need"} you.`
        : `${facts.needsYou} ${facts.needsYou === 1 ? "issue needs" : "issues need"} you: Voir's re-run overruled Tirion's verdict${facts.overruled === facts.needsYou ? "" : ` on ${facts.overruled} of them`}.`;
  const prs = facts.prsOpened === 0 ? "No pull requests were opened." : `${facts.prsOpened} pull requests were opened.`;
  const sonar =
    facts.sonarAnalysed === 0
      ? "No SonarQube pull request gate results were recorded."
      : `SonarQube analysed ${facts.sonarAnalysed} pull requests: ${facts.sonarPassed} passed the gate and ${facts.sonarFailed} did not, with ${facts.sonarNewSecurityIssues} new security issues.`;
  return `${lead} ${needsYou} Voir reviewed ${facts.reviewed} issues in ${facts.duration}: ${facts.verdicts.fix} fixed, ${facts.verdicts.safe} safe, ${facts.verdicts.false_positive} not reachable, ${facts.verdicts.undecided} undecided. ${facts.confirmed} confirmed by re-run. ${prs} ${sonar} Replays: ${facts.replays}. Model fallbacks: ${facts.fallbacks}.`;
}

export interface ReporterOutcome {
  paragraph: string;
  fallback: boolean;
  model: string;
  reason?: string;
}

export interface ReporterOptions {
  /** Injected in tests; the real report uses the chat-completions provider from the environment. */
  provider?: ModelProvider;
  model?: string;
  timeoutMs?: number;
  event?: ReporterEvent;
}

/**
 * Reporter agent: an Omega agent writes the brief paragraph from the facts JSON. If the model fails,
 * times out, is missing or answers something that does not validate, the deterministic paragraph is
 * used instead and `reporter.fallback` is logged with the reason.
 */
export async function writeNightBrief(facts: NightFacts, options: ReporterOptions = {}): Promise<ReporterOutcome> {
  const event = options.event ?? (() => {});
  const model = options.model ?? (options.provider ? options.provider.id : process.env.OMEGA_MODEL ?? "auto");
  const timeoutMs = options.timeoutMs ?? REPORTER_TIMEOUT_MS;
  try {
    const paragraph = await runJsonAgent<string>({
      role: "reporter",
      name: "Voir reporter",
      instructions: INSTRUCTIONS,
      output: BRIEF_OUTPUT,
      input: `Tonight's facts:\n${JSON.stringify(facts, null, 2)}`,
      timeoutMs,
      provider: options.provider,
      event,
      validate: (value) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          throw new Error("reporter output is not a JSON object");
        }
        const raw = (value as { paragraph?: unknown }).paragraph;
        if (typeof raw !== "string") throw new Error("reporter output paragraph must be a string");
        return validateBrief(raw, facts);
      }
    });
    event("reporter.done", { model, fallback: false, chars: paragraph.length });
    return { paragraph, fallback: false, model };
  } catch (error) {
    const reason = errorReason(error);
    const paragraph = fallbackBrief(facts);
    event("reporter.done", { model, fallback: true, chars: paragraph.length });
    return { paragraph, fallback: true, model, reason };
  }
}
