# Voir morning report · night-20261218-0527

## The night in brief

Across 6.1 hours we reviewed 15 findings and opened 14 PRs. Two items need human attention: one verdict is undecided and one finding is unconfirmed. The remaining verdicts split 6 fix, 2 safe, and 6 false positive. All 14 PRs that reached SonarQube passed the gate with 0 new security issues. There were 0 errors, 0 gave-ups, 0 fallbacks, 0 resumes, and 0 replays.

Written by the reporter agent from tonight's log.

The crew worked for **6.1 hours** on `nftkingiii_wazo-plugind` and reviewed **15** security issues SonarQube flagged.
6 fixed, 2 safe as written, 6 not reachable, 1 left for you.
Nothing was merged and nothing was changed in SonarQube: every line below is waiting for your yes.

## Waiting for you

| Verdict | Issue | Pull request | SonarQube on the PR | To approve |
|---|---|---|---|---|
| Safe as written (needs your sign-off) | `python:S5247` wazo_plugind/debian.py:135 | [#2](https://github.com/nftkingiii/wazo-plugind/pull/2) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-oIv-L07KNXnBL --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `docker:S8541` Dockerfile:13 | [#3](https://github.com/nftkingiii/wazo-plugind/pull/3) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBO --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `docker:S8544` Dockerfile:13 | [#4](https://github.com/nftkingiii/wazo-plugind/pull/4) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBP --permission-store .voir/morning-queue.json` |
| Fixed (needs your merge) | `docker:S8541` Dockerfile:16 | [#5](https://github.com/nftkingiii/wazo-plugind/pull/5) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBQ --permission-store .voir/morning-queue.json` |
| Fixed (needs your merge) | `docker:S8544` Dockerfile:16 | [#6](https://github.com/nftkingiii/wazo-plugind/pull/6) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBR --permission-store .voir/morning-queue.json` |
| Undecided (yours to look at) | `docker:S8541` Dockerfile:17 | – | – | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBS --permission-store .voir/morning-queue.json` |
| Fixed (needs your merge) | `docker:S8544` Dockerfile:17 | [#7](https://github.com/nftkingiii/wazo-plugind/pull/7) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBT --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `docker:S6500` Dockerfile:9 | [#8](https://github.com/nftkingiii/wazo-plugind/pull/8) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBN --permission-store .voir/morning-queue.json` |
| Fixed (needs your merge) | `docker:S6500` Dockerfile:27 | [#9](https://github.com/nftkingiii/wazo-plugind/pull/9) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-rIv-L07KNXnBU --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `python:S5332` setup.py:12 | [#10](https://github.com/nftkingiii/wazo-plugind/pull/10) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL-qIv-L07KNXnBM --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `python:S5443` integration_tests/suite/helpers/base.py:133 | [#11](https://github.com/nftkingiii/wazo-plugind/pull/11) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL78Iv-L07KNXnBE --permission-store .voir/morning-queue.json` |
| Fixed (needs your merge) | `docker:S6470` integration_tests/Dockerfile:3 | [#12](https://github.com/nftkingiii/wazo-plugind/pull/12) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL9YIv-L07KNXnBF --permission-store .voir/morning-queue.json` |
| Fixed (needs your merge) | `docker:S8541` integration_tests/Dockerfile:11 | [#13](https://github.com/nftkingiii/wazo-plugind/pull/13) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL9YIv-L07KNXnBH --permission-store .voir/morning-queue.json` |
| Safe as written (needs your sign-off) | `docker:S8544` integration_tests/Dockerfile:11 | [#14](https://github.com/nftkingiii/wazo-plugind/pull/14) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL9YIv-L07KNXnBI --permission-store .voir/morning-queue.json` |
| Not reachable (needs your sign-off) | `docker:S6471` integration_tests/Dockerfile:1 | [#15](https://github.com/nftkingiii/wazo-plugind/pull/15) | gate OK, 0 new security issues | `omega permissions approve voir-AaKAuL9YIv-L07KNXnBG --permission-store .voir/morning-queue.json` |

Reject any of them with `omega permissions reject <id> --permission-store .voir/morning-queue.json --reason "..."`, then run `npm run morning` to land what you approved.

## What went wrong overnight

- `AaKAuL-rIv-L07KNXnBS`: Tirion's verdict did not survive Voir's re-run (Tirion left no readable verdict.json). Filed as undecided.

## The night in numbers

- First event 2026-12-18T05:27:38.845Z, last event 2026-12-18T11:35:36.205Z, 282 log lines.
- Restarts survived: 0. Steps replayed from the journal: 0. Duplicate actions avoided: 0.
- Every verdict here was re-checked by running its attack test again, outside Tirion.
