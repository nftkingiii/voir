# Voir morning report · night-20261217-0021

The crew worked for **0.3 hours** on `nftkingiii_wazo-plugind` and reviewed **1** security issues SonarQube flagged.
0 fixed, 1 safe as written, 0 not reachable, 0 left for you.
Nothing was merged and nothing was changed in SonarQube: every line below is waiting for your yes.

## Waiting for you

| Verdict | Issue | Pull request | SonarQube on the PR | To approve |
|---|---|---|---|---|
| Safe as written (needs your sign-off) | `python:S4502` wazo_plugind/http.py:274 | [#1](https://github.com/nftkingiii/wazo-plugind/pull/1) | not analysed yet | `omega permissions approve voir-AaKAuL-IIv-L07KNXnBJ --permission-store .voir/morning-queue.json` |

Reject any of them with `omega permissions reject <id> --permission-store .voir/morning-queue.json --reason "..."`, then run `npm run morning` to land what you approved.

## What went wrong overnight

- Nothing. Which is suspicious, so the full log is in `runs/night-20261217-0021.jsonl`.

## The night in numbers

- First event 2026-12-17T00:21:38.172Z, last event 2026-12-17T00:37:45.538Z, 12 log lines.
- Restarts survived: 0. Steps replayed from the journal: 0. Duplicate actions avoided: 0.
- Every verdict here was re-checked by running its attack test again, outside Tirion.
