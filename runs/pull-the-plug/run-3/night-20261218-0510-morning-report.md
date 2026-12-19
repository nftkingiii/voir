# Voir morning report · night-20261218-0510

## The night in brief

The crew reviewed 4 items tonight. There were no errors, no fallbacks, and no gave-ups, but there was 1 resume and 1 replay during the run. All 4 verdicts were confirmed with 0 unconfirmed: 1 safe and 3 false positives, and 0 fix verdicts. No PRs were opened, and SonarQube analysis did not run: 0 projects analysed, 0 passed, 0 failed, 0 new security issues.

Written by the reporter agent from tonight's log.

The crew worked for **0.0 hours** on `nftkingiii_wazo-plugind` and reviewed **4** security issues SonarQube flagged.
0 fixed, 1 safe as written, 3 not reachable, 0 left for you.
Nothing was merged and nothing was changed in SonarQube: every line below is waiting for your yes.

## Waiting for you

| Verdict | Issue | Pull request | SonarQube on the PR | To approve |
|---|---|---|---|---|
| Not reachable (needs your sign-off) | `python:S5443` integration_tests/suite/helpers/base.py:133 | – | – | `omega permissions approve voir-AaKAuL78Iv-L07KNXnBE --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `docker:S6470` integration_tests/Dockerfile:3 | – | – | `omega permissions approve voir-AaKAuL9YIv-L07KNXnBF --permission-store .voir/morning-queue.json` |
| Safe as written (needs your sign-off) | `python:S4502` wazo_plugind/http.py:274 | – | – | `omega permissions approve voir-AaKAuL-IIv-L07KNXnBJ --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `docker:S8541` integration_tests/Dockerfile:11 | – | – | `omega permissions approve voir-AaKAuL9YIv-L07KNXnBH --permission-store .voir/morning-queue.json` |

Reject any of them with `omega permissions reject <id> --permission-store .voir/morning-queue.json --reason "..."`, then run `npm run morning` to land what you approved.

## What went wrong overnight

- 05:11 UTC: the crew was killed (pid 3708175) and came back. It picked up where it stopped; 1 finished steps were replayed from Omega's journal instead of being redone.

## The night in numbers

- First event 2026-12-18T05:10:52.634Z, last event 2026-12-18T05:13:43.563Z, 59 log lines.
- Restarts survived: 1. Steps replayed from the journal: 1. Duplicate actions avoided: 0.
- Every verdict here was re-checked by running its attack test again, outside Tirion.
