import { resolve } from "node:path";

/** Everything Voir needs to know about where it works. Overridable through environment variables. */
export const config = {
  /** SonarQube Cloud project whose security issues Voir reviews. */
  projectKey: process.env.VOIR_PROJECT_KEY ?? "nftkingiii_wazo-plugind",
  organization: process.env.VOIR_SONAR_ORG ?? "nftkingiii",
  /** GitHub repository that receives fix branches and pull requests (never the upstream project). */
  targetRepo: process.env.VOIR_TARGET_REPO ?? "nftkingiii/wazo-plugind",
  /** The branch SonarQube treats as main, which fixes target. */
  baseBranch: process.env.VOIR_BASE_BRANCH ?? "master",
  /** Local clone of the target repository; Voir makes one worktree per issue beside it. */
  targetDir: resolve(process.env.VOIR_TARGET_DIR ?? "../wazo-plugind"),
  /** Python interpreter with the target's dependencies installed, used to run attack tests. */
  python: process.env.VOIR_PYTHON ?? "python3",
  /** Where that interpreter's libraries live, so Tirion can read a dependency's code by path. */
  sitePackages: process.env.VOIR_SITE_PACKAGES ?? "the venv's lib/python3.x/site-packages",
  /** Voir's own state: the journal, the ledger, the morning queue, worktrees. Never committed. */
  stateDir: resolve(process.env.VOIR_STATE_DIR ?? ".voir"),
  /** Where the timestamped run logs and morning reports are written (committed as proof). */
  runsDir: resolve(process.env.VOIR_RUNS_DIR ?? "runs"),
  tirion: process.env.VOIR_TIRION ?? "tirion",
  /** Wall-clock limit for one Tirion investigation, in seconds. */
  tirionTimeoutSec: Number(process.env.VOIR_TIRION_TIMEOUT ?? 1500),
  sonarApi: "https://sonarcloud.io/api",
  sonarToken: process.env.SONARQUBE_TOKEN
};

export const paths = {
  journal: resolve(config.stateDir, "journal.jsonl"),
  ledger: resolve(config.stateDir, "ledger.json"),
  mailbox: resolve(config.stateDir, "mailbox.json"),
  subagents: resolve(config.stateDir, "subagents.json"),
  /** One pidfile per investigator run, so a resumed night can stop an orphaned Tirion. */
  pids: resolve(config.stateDir, "pids"),
  queue: resolve(config.stateDir, "morning-queue.json"),
  // Outside Voir's own folder, so Tirion working in a worktree never picks up Voir's tirion-settings.toml.
  worktrees: resolve(process.env.VOIR_WORKTREES ?? resolve(config.targetDir, "..", "voir-worktrees")),
  prompts: resolve(config.stateDir, "prompts")
};
