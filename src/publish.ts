import { config } from "./config.js";
import { assertPublishable, assertTargetRepo } from "./guard.js";
import { branchFor, type Verdict } from "./investigate.js";
import type { Ledger } from "./ledger.js";
import { evidenceDir } from "./prompt.js";
import { must, run } from "./shell.js";
import type { SecurityIssue } from "./sonar.js";
import type { Verification } from "./verify.js";

/** Marker in every PR body, so a re-run after a crash finds the PR instead of opening a second one. */
const marker = (issue: SecurityIssue) => `<!-- voir:${issue.key} -->`;

export interface Published {
  branch: string;
  commit: string;
  pr: number;
  url: string;
}

async function findPr(issue: SecurityIssue): Promise<Published | undefined> {
  assertTargetRepo(config.targetRepo);
  const out = await must("gh", [
    "pr", "list", "--repo", config.targetRepo, "--state", "all", "--head", branchFor(issue),
    "--json", "number,url,body,headRefOid"
  ]);
  const pr = (JSON.parse(out) as any[]).find((p) => String(p.body).includes(marker(issue)));
  return pr ? { branch: branchFor(issue), commit: pr.headRefOid, pr: pr.number, url: pr.url } : undefined;
}

function body(issue: SecurityIssue, verdict: Verdict, check: Verification): string {
  const rows = check.checks.map((c) => `| ${c.name} | ${c.expected} | ${c.actual} | ${c.ok ? "yes" : "no"} |`).join("\n");
  return `${marker(issue)}
**Voir verdict: \`${check.finalVerdict}\`** for SonarQube issue \`${issue.key}\` (${issue.rule}, ${issue.severity}) at \`${issue.file}${issue.line ? `:${issue.line}` : ""}\`.

${verdict.summary}

**Attack tried:** ${verdict.attack}

**Why:** ${verdict.reasoning}

**Voir's own re-run of the attack test**

| check | expected | actual | holds |
|---|---|---|---|
${rows || "| (no test) | | | |"}

${verdict.openQuestions?.length ? `**For the reviewer:**\n${verdict.openQuestions.map((q) => `- ${q}`).join("\n")}\n` : ""}
Evidence: \`${evidenceDir(issue)}/\`. Draft until a human approves it in the morning queue; Voir never merges or changes SonarQube on its own.`;
}

/** Commit the evidence (and fix), push the branch and open a draft PR on the fork. Exactly once. */
export async function publish(
  issue: SecurityIssue,
  dir: string,
  verdict: Verdict,
  check: Verification,
  ledger: Ledger,
  log: (kind: "skipped" | "recovered" | "acted", key: string) => void
): Promise<Published> {
  const branch = branchFor(issue);
  return ledger.once(
    `publish:${issue.key}`,
    async () => {
      await must("git", ["add", "-A"], { cwd: dir });
      const staged = await run("git", ["diff", "--cached", "--quiet"], { cwd: dir });
      if (staged.code !== 0) {
        const subject =
          check.finalVerdict === "fix"
            ? `Block the ${issue.rule} attack in ${issue.file} and add its attack test`
            : `Record the ${check.finalVerdict.replace("_", " ")} review of ${issue.rule} in ${issue.file}`;
        await must("git", ["commit", "-q", "-m", subject, "-m", `SonarQube issue ${issue.key}. Evidence in ${evidenceDir(issue)}/.`], { cwd: dir });
      }
      const commit = await must("git", ["rev-parse", "HEAD"], { cwd: dir });
      await assertPublishable(dir, `origin/${config.baseBranch}`);
      await must("git", ["push", "-q", "--force-with-lease", "origin", `${branch}:${branch}`], { cwd: dir });
      const existing = await findPr(issue); // also covers a push that landed before a crash
      if (existing) return existing;
      const title =
        check.finalVerdict === "fix"
          ? `Voir: fix ${issue.rule} in ${issue.file}`
          : `Voir: ${check.finalVerdict.replace("_", " ")} — ${issue.rule} in ${issue.file}`;
      assertTargetRepo(config.targetRepo);
      const url = await must("gh", [
        "pr", "create", "--repo", config.targetRepo, "--base", config.baseBranch, "--head", branch, "--draft",
        "--title", title, "--body", body(issue, verdict, check)
      ], { cwd: dir });
      const pr = Number(url.trim().split("/").pop());
      return { branch, commit, pr, url: url.trim() };
    },
    () => findPr(issue),
    log
  );
}
