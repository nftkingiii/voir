import { agent, createOmega, type JsonObject, type ModelProvider } from "@future-agi/omega-core";
import { modelProviderFromEnv } from "./triage.js";

export type ReporterEvent = (kind: string, data?: Record<string, unknown>) => void;

/** The facts JSON the morning report hands to the reporter agent. */
export interface NightFacts {
  hours: number;
  reviewed: number;
  verdicts: { fix: number; safe: number; false_positive: number; undecided: number };
  confirmed: number;
  unconfirmed: number;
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
- Be honest about what went wrong first: errors, gave-ups, restarts, model fallbacks, failed SonarQube gates, unconfirmed verdicts.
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

/** Code-side validation: 600 characters or fewer, and every number appears among the facts' values. */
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
  return cleaned;
}

/** Deterministic paragraph built from the same facts, used when the model fails. */
export function fallbackBrief(facts: NightFacts): string {
  const problems: string[] = [];
  if (facts.errors > 0) problems.push(`${facts.errors} errors`);
  if (facts.gaveUp > 0) problems.push(`${facts.gaveUp} gave up`);
  if (facts.resumes > 0) problems.push(`${facts.resumes} restarts`);
  if (facts.fallbacks > 0) problems.push(`${facts.fallbacks} model fallbacks`);
  if (facts.unconfirmed > 0) problems.push(`${facts.unconfirmed} unconfirmed verdicts`);
  const lead = problems.length
    ? `What went wrong first: ${problems.join(", ")}.`
    : "Nothing went wrong in the log: no errors, gave-ups, restarts, model fallbacks or unconfirmed verdicts.";
  const prs = facts.prsOpened === 0 ? "No pull requests were opened." : `${facts.prsOpened} pull requests were opened.`;
  const sonar =
    facts.sonarAnalysed === 0
      ? "No SonarQube pull request gate results were recorded."
      : `SonarQube analysed ${facts.sonarAnalysed} pull requests: ${facts.sonarPassed} passed the gate and ${facts.sonarFailed} did not, with ${facts.sonarNewSecurityIssues} new security issues.`;
  return `${lead} Voir reviewed ${facts.reviewed} issues in ${facts.hours} hours: ${facts.verdicts.fix} fixed, ${facts.verdicts.safe} safe, ${facts.verdicts.false_positive} not reachable, ${facts.verdicts.undecided} undecided. ${facts.confirmed} confirmed by re-run and ${facts.unconfirmed} unconfirmed. ${prs} ${sonar} Replays: ${facts.replays}. Model fallbacks: ${facts.fallbacks}.`;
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
    const provider = options.provider ?? modelProviderFromEnv();
    const reporter = agent({
      id: "reporter",
      name: "Voir reporter",
      instructions: INSTRUCTIONS,
      model: provider.id,
      tools: [],
      output: BRIEF_OUTPUT
    });
    const app = createOmega({ providers: [provider], agents: [reporter] });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let result: { value: unknown };
    try {
      result = await Promise.race([
        app.runJson("reporter", `Tonight's facts:\n${JSON.stringify(facts, null, 2)}`, {
          output: BRIEF_OUTPUT,
          maxRepairs: 0,
          signal: controller.signal
        }),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error(`reporter timed out after ${timeoutMs}ms`)), {
            once: true
          });
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
    const value = result.value;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("reporter output is not a JSON object");
    }
    const raw = (value as { paragraph?: unknown }).paragraph;
    if (typeof raw !== "string") throw new Error("reporter output paragraph must be a string");
    const paragraph = validateBrief(raw, facts);
    event("reporter.done", { model, fallback: false, chars: paragraph.length });
    return { paragraph, fallback: false, model };
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
    event("reporter.fallback", { reason });
    const paragraph = fallbackBrief(facts);
    event("reporter.done", { model, fallback: true, chars: paragraph.length });
    return { paragraph, fallback: true, model, reason };
  }
}
