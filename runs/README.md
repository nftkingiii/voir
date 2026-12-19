# Run logs

Every file here was written by Voir itself while it ran on a GCP VM (`testbench`). Each run has a JSONL event log (`<run>.jsonl`), a readable log (`<run>.log`) and the morning report it produced (`<run>-morning-report.md`).

| Run | What it was | Mode |
|---|---|---|
| `night-20261218-0527` | The unattended run: 05:27:38 to 11:45:40 UTC on 2026-12-18 (6 h 18 min), no input. 15 issues reviewed, 14 draft PRs opened on the fork, each checked by SonarQube. | Live |
| `night-20261217-0021` | First live run on one issue (CSRF, `wazo_plugind/http.py:274`); opened draft PR #1. | Live |
| `pull-the-plug/run-1` | First pull-the-plug attempt. The test script read the pidfile wrongly, so the driver was never killed; the restart was refused because the first driver was still running. Kept as is. | Dry run (no push) |
| `pull-the-plug/run-2` | Driver killed with SIGKILL mid-investigation, restarted: resumed, reclaimed the issue from the mailbox, replayed finished steps. The orphaned Tirion had already finished on its own. | Dry run (no push) |
| `pull-the-plug/run-3` | Driver killed 6 s into an investigation with Tirion still running; on restart Voir stopped the orphan (`subagent.killed`), swept the session and resumed. | Dry run (no push) |

`console.out` in each pull-the-plug folder is the test script's console, including the `CHAOS` lines that show when the driver was killed and restarted.
