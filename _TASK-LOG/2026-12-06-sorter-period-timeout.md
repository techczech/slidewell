---
entity_type: task
id: 2026-12-06-sorter-period-timeout
title: Invalid-period sorter test timeout
status: done
scope: [test-fixture, macos]
---

# Invalid-period sorter test timeout

The service-level case “a stored period that is not a period sorts nothing (it is not everything)” at `test/sorter-period.test.ts:248` originally built and trained six generated wells in one test. The service checks the stored period in `SorterService.sortManual` before it calls the sorting path.

## Hosted comparison

The macOS workflow ran `npm test` (`vitest run`) at the default 5 s per-test limit on Node 24.22.3, Vitest 3.2.6, and runner image `macos-15-arm64` version `20261130.0572.1`. The test, service and Vitest configuration blobs are identical at the two failures, the passing run and the local baseline.

| Hosted run | Revision | Target case | Sorter-period file | Suite wall time |
| --- | --- | ---: | ---: | ---: |
| [Main after #159](https://github.com/techczech/slidewell/actions/runs/47600158331) | `bc4917d` | 6,852 ms, timed out | 12,114 ms | 67.05 s |
| [Draft #198](https://github.com/techczech/slidewell/actions/runs/47607639497) | `b1e70ec` | 5,305 ms, timed out | 12,105 ms | 89.28 s |
| [Healthy main](https://github.com/techczech/slidewell/actions/runs/47607649915) | `fe11ee7` | 1,970 ms, passed | 5,228 ms | 50.48 s |

Each hosted failure was the only failed unit case. The passing log recorded 1,334 passing tests and 15 skipped.

## Unmodified local baseline

Fetched `origin/main` at `c5e921a04920a31156833ed7f6912dd349b0fafe`. Verified the vendored App Patterns packages and installed this worktree's own dependencies with `npm ci`. Tests ran on arm64 macOS 27.2.1, Node 24.22.1 and Vitest 3.2.6 through the laptop's `agent-run` slot. Each invocation had a fresh, short `TMPDIR`.

Focused command `npm test -- test/sorter-period.test.ts`. Normal-suite command `npm test -- --exclude test/source-watcher.test.ts`, as requested for the laptop. Both used the default 5 s limit and a JSON reporter for per-case duration.

| Run | Target case | Run outcome |
| --- | ---: | --- |
| Focused 1 | 1,748 ms, passed | 19 passed |
| Focused 2 | 2,073 ms, passed | 19 passed |
| Focused 3 | 1,868 ms, passed | 19 passed |
| Normal 1 | 5,424 ms, failed | 1,323 passed, 8 failed, 15 skipped |
| Normal 2 | 11,173 ms, failed | 1,320 passed, 11 failed, 15 skipped |

Both normal runs also failed controls in the sorter or review suites. The larger suite changes the timing conditions. Its aggregate results and the focused timings provide separate evidence.

## Phase measurements

Temporary monotonic timers captured the six generated wells, six `trainAndTest()` calls, and all six checks in each run. The last column combines the status query, exact manual refusal assertion, proposal query and embedding assertion. The traces add no sleeps or new fixture work.

| Run | Limit | Target case | Build wells | Train | Refusal and side-effect checks | Suite outcome |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Focused trace 1 | 30 s | 1,695.9 ms | 873.2 ms | 789.3 ms | 2.29 ms | 19 passed |
| Focused trace 2 | 30 s | 1,591.2 ms | 664.8 ms | 882.5 ms | 2.72 ms | 19 passed |
| Normal trace 1 | 30 s | 3,651.4 ms | 2,098.2 ms | 1,489.6 ms | 2.97 ms | 1,331 passed, 15 skipped |
| Normal trace 2 | 5 s | 8,868.1 ms, timed out | 7,033.6 ms | 1,779.6 ms | 5.31 ms | 1,323 passed, 8 failed, 15 skipped |

Across the traces, fixture creation and training account for 97–99% of the target duration. The combined time inside the manual refusal call and its assertion was under 0.27 ms in each trace. In the local trace that exceeded 5 s, well creation alone took 7.03 s. Normal-suite runs amplify the cost of building fixtures, with the exact sources of machine and I/O contention unmeasured. The repeated preparation is avoidable because every assertion can run against a single fresh, sortable well. The temporary timers were removed after measurement.

## Verification of the one-well fixture

The invalid-period case now trains a fresh well inside that test and verifies `canSort()` before setting each of the six invalid values. Every iteration still asserts null status, the exact unreadable-period refusal, no persisted proposals and zero requested embeddings. Each explicit period and absent-period control still trains its own fixture. The shuffled file run used `--sequence.shuffle --sequence.seed=421`.

The repeated laptop runs used the same focused and normal commands as the baseline. The 30 s qualification runs passed `--testTimeout=30000` on the command line. The final full-suite rerun added `--maxWorkers=4` to reduce contention.

| Run | Limit | Target case | Run outcome |
| --- | ---: | ---: | --- |
| Focused 1 | 5 s | 377 ms, passed | 19 passed |
| Focused 2 | 5 s | 658 ms, passed | 19 passed |
| Focused 3 | 5 s | 376 ms, passed | 19 passed |
| Focused, shuffled | 5 s | 204 ms, passed | 19 passed |
| Normal 1 | 5 s | 220 ms, passed | 1,328 passed, 3 failed, 15 skipped |
| Normal 2 | 5 s | 528 ms, passed | 1,318 passed, 13 failed, 15 skipped |
| Normal, extended | 30 s | 3,134 ms, passed | 1,328 passed, 3 failed, 15 skipped |
| Normal, extended, four workers | 30 s | 337 ms, passed | 1,331 passed, 15 skipped |

The default-limit normal runs still recorded timeouts elsewhere, including the trained 7d, 30d and 90d controls in the second run. Those controls passed in all four focused runs and both 30 s runs. The second default-limit run also recorded the known `online-only` swap failure. The first 30 s run failed in Related-worker recovery, Triage decisions during import and staged screenshot hydration. All three passed in the four-worker rerun. `npm run build` passed, including typechecking.

### Reversal

Temporarily removed the unreadable-window return from `SorterService.sortManual`. Ran `npm test -- test/sorter-period.test.ts -t 'a stored period that is not a period sorts nothing'` at the default 5 s limit. The selected case failed at the exact response assertion on `"everything"` with `{ ok: true, sorted: 9, period: "all", … }`. The other 18 cases were skipped by the filter. Restored the original service file before all passing measurements. The fixture patch changes only the invalid-period test.
