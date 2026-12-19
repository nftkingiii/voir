import { config } from "./config.js";
import { must } from "./shell.js";

/** Exact variable names Voir never hands to a child process, plus the suffixes that mark a secret. */
const SECRET_NAMES = new Set([
  "FIREWORKS_API_KEY",
  "OMEGA_MODEL_API_KEY",
  "OMEGA_MODEL_BASE_URL",
  "GH_TOKEN",
  "GITHUB_TOKEN"
]);
const SECRET_SUFFIXES = ["_API_KEY", "_TOKEN", "_SECRET"];

export function isSecretName(name: string): boolean {
  return SECRET_NAMES.has(name) || SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** GitHub repositories that are the upstream project; Voir may only write to its own fork. */
const UPSTREAM_OWNERS = new Set(["wazo-platform"]);
const UPSTREAM_REPOS = new Set(["wazo-platform/wazo-plugind"]);

export function isUpstreamRepo(repo: string): boolean {
  const normalized = repo.trim().toLowerCase();
  if (UPSTREAM_REPOS.has(normalized)) return true;
  if (UPSTREAM_OWNERS.has(normalized.split("/")[0] ?? "")) return true;
  const configured = process.env.VOIR_UPSTREAM_REPO?.trim().toLowerCase();
  return Boolean(configured) && normalized === configured;
}

/** Refuse any repository argument that is not config.targetRepo, and refuse an upstream target. */
export function assertTargetRepo(repo: string = config.targetRepo): void {
  if (!config.targetRepo || !config.targetRepo.trim()) {
    throw new Error("Refusing to write: config.targetRepo is not set");
  }
  if (repo !== config.targetRepo) {
    throw new Error(`Refusing to write: repository ${repo} is not the configured target repository ${config.targetRepo}`);
  }
  if (isUpstreamRepo(config.targetRepo)) {
    throw new Error(`Refusing to write: ${config.targetRepo} is the upstream project, not Voir's fork`);
  }
}

/** Validate every --repo/-R argument in a gh command line before it runs. */
export function assertRepoArguments(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--repo" || arg === "-R") {
      const value = args[i + 1];
      if (value === undefined) throw new Error("Refusing to write: --repo requires a repository argument");
      assertTargetRepo(value);
      i += 1;
    } else if (arg.startsWith("--repo=")) {
      assertTargetRepo(arg.slice("--repo=".length));
    }
  }
}

/** A copy of process.env with Voir's secrets removed; names listed in `keep` stay. */
export function childEnv(keep: string[] = []): NodeJS.ProcessEnv {
  const kept = new Set(keep);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (isSecretName(name) && !kept.has(name)) continue;
    env[name] = value;
  }
  return env;
}

/** Shapes that look like credentials no matter what variable they came from. */
const SECRET_PATTERNS = [
  "fw_[A-Za-z0-9]{16,}",
  "squ_[A-Za-z0-9]{20,}",
  "sqa_[A-Za-z0-9]{20,}",
  "gh[pousr]_[A-Za-z0-9]{20,}",
  "sk-[A-Za-z0-9]{20,}",
  "-----BEGIN [A-Z ]*PRIVATE KEY-----"
];

/**
 * Refuse to push a change that would leak a credential: checks the diff that would be published for
 * the value of any currently-set secret-named variable and for common token shapes. Errors name the
 * variable or pattern, never the matched value.
 */
export async function assertPublishable(dir: string, baseRef: string): Promise<void> {
  const diff = await must("git", ["diff", `${baseRef}...HEAD`], { cwd: dir });
  for (const [name, value] of Object.entries(process.env)) {
    if (!isSecretName(name) || !value || value.length < 8) continue;
    if (diff.includes(value)) {
      throw new Error(`Refusing to publish: diff contains the value of ${name}`);
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    if (new RegExp(pattern).test(diff)) {
      throw new Error(`Refusing to publish: diff matches secret pattern ${pattern}`);
    }
  }
}
