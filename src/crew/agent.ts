import {
  ChatCompletionsCompatibleProvider,
  agent,
  createOmega,
  type JsonObject,
  type ModelProvider
} from "@future-agi/omega-core";

export type AgentEvent = (kind: string, data?: Record<string, unknown>) => void;

const MODEL_REQUEST_TIMEOUT_MS = 90_000;

/** The OpenAI-compatible chat-completions provider Voir's model comes from the environment. */
export function modelProviderFromEnv(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const baseUrl = env.OMEGA_MODEL_BASE_URL;
  if (!baseUrl) throw new Error("OMEGA_MODEL_BASE_URL is not set: no chat-completions endpoint for triage");
  return new ChatCompletionsCompatibleProvider({
    id: "voir-model",
    model: env.OMEGA_MODEL ?? "auto",
    baseUrl,
    ...(env.OMEGA_MODEL_API_KEY ? { apiKey: env.OMEGA_MODEL_API_KEY } : {}),
    timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    totalTimeoutMs: MODEL_REQUEST_TIMEOUT_MS
  });
}

/** One sanitized, single-line reason for a failed agent call. */
export function errorReason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
}

export interface RunJsonAgentOptions<T> {
  /** Role id, used for the Omega agent id, the runJson id and the `<role>.fallback` event name. */
  role: string;
  name: string;
  instructions: string;
  output: JsonObject;
  input: string;
  timeoutMs: number;
  /** Injected in tests; the real night uses the chat-completions provider from the environment. */
  provider?: ModelProvider;
  event?: AgentEvent;
  /** Extra fields merged into the `<role>.fallback` event payload. */
  fallbackData?: Record<string, unknown>;
  /** The role's own validation and parsing of the raw JSON value. */
  validate?: (value: unknown) => T;
}

/**
 * Shared mechanics of a crew JSON agent call: build the provider, agent and Omega app, run it with a
 * timeout, log `<role>.fallback` with a sanitized reason on any failure (including validation), and
 * return the validated value. Roles keep their own validation, fallback content and done payloads.
 */
export async function runJsonAgent<T = unknown>(options: RunJsonAgentOptions<T>): Promise<T> {
  try {
    const provider = options.provider ?? modelProviderFromEnv();
    const worker = agent({
      id: options.role,
      name: options.name,
      instructions: options.instructions,
      model: provider.id,
      tools: [],
      output: options.output
    });
    const app = createOmega({ providers: [provider], agents: [worker] });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    let result: { value: unknown };
    try {
      result = await Promise.race([
        app.runJson(options.role, options.input, {
          output: options.output,
          maxRepairs: 0,
          signal: controller.signal
        }),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error(`${options.role} timed out after ${options.timeoutMs}ms`)), {
            once: true
          });
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
    return options.validate ? options.validate(result.value) : (result.value as T);
  } catch (error) {
    const reason = errorReason(error);
    options.event?.(`${options.role}.fallback`, { reason, ...(options.fallbackData ?? {}) });
    throw new Error(reason);
  }
}
