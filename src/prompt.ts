import type { SecurityIssue } from "./sonar.js";
import { config } from "./config.js";

export const evidenceDir = (issue: Pick<SecurityIssue, "key">) => `security-review/${issue.key}`;

/** The instructions Tirion gets for one issue. Tirion works alone, unattended, inside a fresh worktree. */
export function investigationPrompt(issue: SecurityIssue): string {
  const dir = evidenceDir(issue);
  return `You are the investigator on Voir, an overnight security review crew. Nobody is awake to answer questions:
decide on your own, and when you cannot decide honestly, say so.

SonarQube flagged security-sensitive code that a human must review. Your job is to prepare that review.

Issue ${issue.key} in SonarQube project ${config.projectKey}
- rule: ${issue.rule}
- location: ${issue.file}${issue.line ? `:${issue.line}` : ""}
- message: ${issue.message}
- severity: ${issue.severity}

Steps:
1. Use the sonarqube-cloud MCP server: call show_rule for ${issue.rule} to read what the rule protects against.
2. Read the flagged code and whatever it depends on. Work out how an attacker would actually exploit it here,
   in this project's real context (who calls it, how requests are authenticated, what data reaches it).
3. Write an attack test: ${dir}/test_attack.py, a pytest file that tries that attack for real against the code.
   The test PASSES when the attack is blocked and FAILS when the attack succeeds. Import the project's own code;
   no network access, no live services; use stubs or fakes only for things outside this repository.
4. Run it: ${config.python} -m pytest ${dir}/test_attack.py -q
5. Pick exactly one verdict:
   - "fix": the attack succeeds. Make the smallest change to the project's code that blocks it, without
     breaking existing behaviour, and run the attack test again until it passes. Run the existing unit tests
     that cover the file you changed.
   - "safe": the attack fails against the unchanged code, and you can say exactly which mechanism stops it.
   - "false_positive": the flagged pattern cannot be reached by an attacker at all (test-only code, dead code,
     build-time only), with the reason.
   - "undecided": you could not build a meaningful attack or could not tell. This is an acceptable answer.
     Never guess.
6. Write ${dir}/verdict.json with exactly these fields:
   {"verdict": "...", "summary": "one sentence", "attack": "what the test tries",
    "reasoning": "why this verdict, citing files and lines", "changedFiles": ["..."],
    "testCommand": "${config.python} -m pytest ${dir}/test_attack.py -q", "testResult": "passed|failed|not run",
    "openQuestions": ["anything a human reviewer should check"]}

Rules:
- Unattended runs only allow these shell commands: "${config.python} -m pytest ..." / "python -m pytest ...",
  and read-only git (status, diff, log, show). Anything else (python -c, pipes, scripts, installs) is refused
  and ends your run. To explore code, use your file read and search tools; to try code, put it in the test.
- Search and list (glob, grep) only inside this repository: outside it they end your run. Installed libraries
  can be read, by exact path only, under ${config.sitePackages}/ (for example
  ${config.sitePackages}/xivo/auth_verifier.py or .../flask/app.py). Guess the path from the import, then read it.
- Edit only ${dir}/ and, for a "fix", the project files the fix needs. Never weaken, skip or delete existing tests.
- Do not commit, push, or change any SonarQube issue. Voir does that after a human approves.
- Do not mark anything safe because the rule's description sounds harmless: the verdict must rest on the test.
- Finish by replying with the contents of verdict.json only.`;
}
