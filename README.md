# Voir

Voir is an overnight agent crew for security review. It takes the security issues SonarQube Cloud flags on a repository, tests each one with a real attack, and has a verdict waiting for a human by morning: fix, safe, false positive or undecided. Nothing is merged and nothing is changed in SonarQube until a person approves it.

Built for the Night Shift hackathon (WeMakeDevs) with **Tirion**, **Omega** and **SonarQube Cloud**.

- Demo video: https://youtu.be/ArEysHT1Ll8
- SonarQube Cloud project: https://sonarcloud.io/project/overview?id=nftkingiii_wazo-plugind
- Target repository (the fork Voir works on): https://github.com/nftkingiii/wazo-plugind, a fork of the open-source [wazo-platform/wazo-plugind](https://github.com/wazo-platform/wazo-plugind)
- Run logs and morning reports: [`runs/`](runs/)

## The six-hour unattended run

Run `night-20261218-0527`, on a GCP VM, with no input from 05:27:38 to 11:45:40 UTC on 2026-12-18 (6 h 18 min).

| | |
|---|---|
| Security issues reviewed | 15 |
| Draft PRs opened on the fork | 14 |
| PRs that passed the SonarQube quality gate | 14 of 14, with 0 new security issues |
| Verdicts | 6 fix, 2 safe, 6 false positive, 1 undecided |
| Errors, give-ups, fallbacks | 0 |

The crew cleared the queue in its first 18 minutes, then rescanned SonarQube every 10 minutes for new issues until the six hours were up. Every verdict was re-checked by Voir running the attack test again, outside Tirion. The one undecided item is there because Voir could not confirm Tirion's result, so it went to a human instead of being guessed.

- Readable log: [`runs/night-20261218-0527.log`](runs/night-20261218-0527.log)
- Event log (JSONL): [`runs/night-20261218-0527.jsonl`](runs/night-20261218-0527.jsonl)
- Morning report: [`runs/night-20261218-0527-morning-report.md`](runs/night-20261218-0527-morning-report.md)

The next morning the approved verdicts were landed with `npm run morning -- --apply`: PR [#12](https://github.com/nftkingiii/wazo-plugind/pull/12) (a fix) was merged after its SonarQube gate passed, and the false positive in PR [#11](https://github.com/nftkingiii/wazo-plugind/pull/11) was recorded in SonarQube as `falsepositive`.

## How the three tools work together

```
SonarQube Cloud ──► Omega triage agent ──► mailbox ──► Tirion investigator (Omega subagent)
 open security        orders the queue                  reads the rule via SonarQube MCP,
 issues                                                 writes and runs a pytest attack test,
                                                        returns a verdict
                                                             │
                                                Voir re-runs the attack test
                                                             │
                                       draft PR on the fork + SonarQube PR gate
                                                             │
                     morning report (Omega reporter agent) + queue (Omega permission store)
                                                             │
                     human approves or rejects ──► morning pass merges only when the PR's gate is green
```

1. **SonarQube Cloud** finds the work. Voir reads the open security issues on the project through the SonarQube Web API.
2. **Omega triage agent** puts the issues in order and hands each one to the investigator through a durable mailbox, so a handoff survives a crash.
3. **Tirion** is the investigator. Each issue gets its own git worktree. Tirion runs unattended, reads the rule through the SonarQube Cloud MCP server (`show_rule`), works out how an attacker would exploit the code in this project, writes `security-review/<issue>/test_attack.py`, runs it, and writes a `verdict.json`. A fix verdict comes with the smallest code change that blocks the attack.
4. **Voir re-verifies** the verdict itself. A fix must fail on the original code and pass on the fixed code without breaking the existing tests. A safe verdict must pass on the original code. Anything that doesn't hold becomes undecided.
5. **Draft PR and SonarQube gate.** Each verdict goes up as a draft PR on the fork with the attack test and Voir's checks in the body. SonarQube analyses the PR, and Voir records the gate result.
6. **Omega reporter agent** writes the brief at the top of the morning report from the night's facts. Every verdict waits in an Omega permission store for a human.
7. **Morning pass.** After you approve or reject each item, `npm run morning -- --apply` lands them. A fix is merged only when the PR is open, mergeable and its fresh SonarQube quality gate is OK. Safe and false positive verdicts are recorded on the SonarQube issue with a comment pointing to the evidence PR. Rejected items get a comment and their PR is closed.

Tirion runs under Omega's `SubagentSupervisor`, so the night knows which investigation is in flight. The whole night runs as Omega durable task epochs with a file journal, so it can be killed and resumed.

## Built to run unattended

- **Pull-the-plug tested.** The driver was killed with SIGKILL in the middle of an investigation and restarted. On restart Voir stopped the orphaned Tirion, swept the stale session, reclaimed the issue from the mailbox and replayed finished steps from the journal. Evidence: [`runs/pull-the-plug/`](runs/pull-the-plug/) (the `CHAOS` lines in each `console.out` show when the driver was killed and restarted).
- **No duplicate actions.** A ledger records each outside action (publish, queue, merge, SonarQube transition) once, and every PR body carries a marker, so a re-run finds the existing PR instead of opening a second one.
- **Human in the loop.** The night never merges, never changes a SonarQube issue and never pushes to the upstream project. Tirion's MCP config blocks `change_sonar_issue_status`, and `src/guard.ts` refuses any repository that isn't the configured fork.
- **Narrow tool access for Tirion.** Unattended Tirion may only run pytest and read-only git. A Tirion hook (`scripts/hooks/inside-worktree.py`) refuses searches outside the worktree, so the run carries on instead of stopping to ask a question.
- **Secrets stay out.** API keys and tokens are removed from every child process environment, and diffs are checked for secrets before they are published.

## Repository layout

| Path | What it does |
|---|---|
| `src/night.ts` | The night driver: triage, investigate, verify, publish, queue, report, rescan |
| `src/crew/triage.ts` | Omega triage agent |
| `src/crew/mailbox.ts` | Durable handoff from triage to the investigator |
| `src/investigate.ts` | Runs Tirion as a supervised Omega subagent in a per-issue worktree |
| `src/prompt.ts` | The instructions Tirion gets for each issue |
| `src/verify.ts` | Voir's own re-run of the attack test |
| `src/publish.ts` | Draft PR on the fork and the SonarQube PR gate |
| `src/queue.ts` | Morning queue in the Omega permission store |
| `src/crew/reporter.ts`, `src/report.ts` | Reporter agent and the morning report |
| `src/morning.ts` | Morning pass that lands approved verdicts |
| `src/guard.ts`, `src/ledger.ts`, `src/log.ts` | Safety checks, the once-only ledger, the run log |
| `tirion-settings.toml` | Tirion model role and the SonarQube Cloud MCP server |
| `omega.*.json` | Omega agent spec, workflow, capabilities, evals and simulation |
| `runs/` | Every run log and morning report Voir wrote |
| `test/` | 31 tests (`npm test`) |

## Run it

You need Node 22.18 or later, Tirion with the SonarQube Cloud MCP server set up, the GitHub CLI signed in, Python with the target project's dependencies, a local clone of the target repository, and a SonarQube Cloud user token.

```bash
npm install
npm test
npm run typecheck
```

Keys go in `~/.voir.env` on the machine that runs Voir, never in the repo: `SONARQUBE_TOKEN`, plus `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL` and `OMEGA_MODEL_API_KEY` for the triage and reporter agents. The target is set with `VOIR_PROJECT_KEY`, `VOIR_TARGET_REPO`, `VOIR_TARGET_DIR` and `VOIR_PYTHON` (see `src/config.ts` for the defaults).

```bash
scripts/night.sh --hours 6          # one night; safe to run again after a crash, it resumes
scripts/night.sh --issue <key>      # a single issue
VOIR_NO_PUSH=1 scripts/night.sh     # dry run with no pushes
```

In the morning, approve or reject each item with the commands in the morning report, then land them:

```bash
omega permissions approve <id> --permission-store .voir/morning-queue.json
omega permissions reject <id> --permission-store .voir/morning-queue.json --reason "..."
npm run morning                     # dry run: shows what would happen
npm run morning -- --apply          # merges approved fixes when the gate is green, records the rest in SonarQube
```

## License

Apache-2.0. See [LICENSE](LICENSE).
