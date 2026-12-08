---
title: SlideWell test round-up proposal
date: 2026-12-08
register: FOR AGENTS
base: 40e6adb (origin/main)
method: read-only trace of test files, e2e specs, CI workflows, CI logs and selected sources; no suites run, no tests changed
model: readflex docs/plans/2026-11-24-test-roundup/2026-12-08-test-roundup-proposal.md
---

# SlideWell test round-up proposal

**156 test files today (130 Vitest, 26 end-to-end specs). This proposal drops 1 file, folds 24 files into 8 merged files and 2 existing ones (16 fewer), and adds 1, giving 140. One data-loss path has no test: converting a PowerPoint into an existing talk folder replaces that folder's `<folder>-outline.md` and same-named assets after a generic "not empty" warning, and keeps no copy.**

Rule applied (development.md § Usage Discipline): keep or add a test only where failure would lose data, crash, leak or misbehave silently. Keep unit tests only for pure logic that a real-path test cannot reach cheaply. Copy pins go when a journey already shows the same state.

SlideWell's suite is in better shape than ReadFlex's was. Most Vitest files already drive real SQLite files, scratch folders, child processes or registered IPC handlers, and the 5–6 December run of test-only PRs (about 30) added real-path cases for write and recovery paths. So this pass cuts little. The larger problems are wiring: real-path tests that exist but never run. Five Air finder browser files and the Triage list DOM file skip in CI behind environment flags, four of those five have no script that sets the flag, and no hidden-Electron spec runs in CI or on a recorded schedule.

## Inventory

Vitest files are classed one per file: **integration** touches a real filesystem, SQLite file, child process, socket or registered IPC handler; **browser** drives the real renderer or HTTP service in Playwright's headless shell from inside Vitest; **unit** is in-memory logic. Case counts are `it(`/`test(` call sites; CI counts 1,379 cases after `.each` expansion.

| Kind | Files | Cases | Runner | In CI | Run time on record |
| --- | ---: | ---: | --- | --- | --- |
| Integration (Vitest) | 86 | ~940 | `npm test` | yes, hosted macOS, every PR and main push | whole Vitest run 65 s wall, 6 Dec (Sun), CI run 47697172596 on `40e6adb`; 128 files passed, 2 skipped, 1,364 cases passed, 15 skipped |
| Unit (Vitest) | 38 | ~350 | `npm test` | yes | included above; most files under 0.1 s |
| Browser (Vitest) | 6 | 18 | `npm test`, gated by `SLIDEWELL_FINDER_DOM` / `SLIDEWELL_TRIAGE_DOM` | collected but 14 of 18 cases skip | none recorded with the flags set |
| Renderer journey (Playwright, mock bridge) | 3 | — | `node e2e/<name>.mjs` | `auto-sorting-ui` and `search-read-retry` on PRs only; `review-ui` no | 22 Nov laptop: `review-ui` 46 s, `auto-sorting-ui` 4 s |
| Electron e2e, source (hidden) | 21 | — | `npm run test:<name>` (15 have a script) | no | 22 Nov laptop, 12 specs: 5–46 s each, 198 s in all, excluding build (PR 7) |
| Electron e2e, packaged | 1 | — | `e2e/air-finder-packaged.mjs`, no script | no | none recorded |
| Runner | 1 | — | `test:four-walks` runs match-switch, more-like-this, picture-search, sorter | no | none recorded |
| Other languages | 0 | — | — | — | — |
| **Total** | **156** | | | | |

Slowest Vitest files on 6 Dec: `sorter-service` 7.4 s, `sorter-rescore` 7.2 s, `related-recovery` 5.6 s (one case), `capture-scan` 5.3 s, `review-actions` 5.2 s, `sorter-period` 5.1 s, `air-finder` 4.2 s, `sorter-teach-service` 4.2 s. Together they are 47 s of the 92 s summed test time; they are integration files over real stores and stay.

Six specs in `e2e/` have no `npm run` script: `air-finder-cold`, `air-finder-packaged`, `archive-choice`, `deck-inspector`, `slide-inspector`, `triage-scan-outcomes`. All six were added after ticket 05 (21 Nov) gave every spec then present a script.

## Drop: 1 file, plus copy cases inside kept files

| File | Reason |
| --- | --- |
| `test/capture-notice.test.ts` | One case pinning the notice sentence; `e2e/capture-folders.mjs:81` finds the same notice in the app by its text. |

Copy and constant cases to cut inside files that stay:

| File | Cases to cut | Reason |
| --- | --- | --- |
| `test/teach-format.test.ts` | the six strip-line cases ("counts to the next retrain" … "never counts below zero to go") | `e2e/review-ui.mjs:153-173` checks each strip state's words in the renderer. Keep the learning-curve chart, verdict and "never says" cases: they guard figures shown to him and chart geometry no journey measures. Cut only once `review-ui` runs in CI (see Wiring). |
| `test/review-notice-and-about.test.ts` | "is one slot per piece", "says so through its own slot when nothing moved" | `review-ui.mjs` checks the retrain notice slots, the moved and could-not-check variants. Keep "the still-need-a-look count is the one Review shows" and the About live-number cases. Same CI condition. |
| `test/sorter-choices.test.ts` | "the retrain threshold is ten and the minimum just under a hundred" | Restates two constants; `moreChoicesNeeded` cases in the same file fail if either changes. |

## Fold: 24 files into 8 merged files and 2 existing ones

| # | Files | Into | Reason |
| --- | --- | --- | --- |
| F1 | `air-finder-dom`, `air-finder-offline-packs`, `air-finder-offline-previews`, `air-finder-offline-resume`, `air-finder-offline-words` | one `test/air-finder-browser.test.ts`, run by `test:air-finder-dom` | Same browser and HTTP service set-up five times. Today `test:air-finder-dom` runs only the first file, so the four offline files run only when someone sets the flag by hand. Keep the non-browser cases that pass ungated today (one each in packs, previews, resume, words). |
| F2 | `sorter-cloud-safety`, `sorter-cloud-consent-revocation`, `sorter-cloud-provider-consent` | one `test/sorter-cloud-consent.test.ts` | Split by review round ("fix round 1", "fix round 2", "ticket 16"), not by subject. All three check consent, revocation before each request, and the nightly allowance through the same fixture. Keep every case: these guard what leaves the Mac. |
| F3 | `sorter-cloud-period`, `sorter-cloud-period-admission` | one `test/sorter-cloud-period.test.ts` | Same "Sort now under a period" path, checked at the dialog and again at admission. |
| F4 | `sorter-cloud-luna`, `sorter-cloud-haiku` | one `test/sorter-cloud-requests.test.ts`, table-driven by provider | Both check one request body and one strict answer read per provider; Haiku's cases already say "the same as Luna". `sorter-cloud-client` (transport retry) stays apart. |
| F5 | `triage-look-alike-groups`, `triage-look-alike-keeper`, `triage-look-alike-refresh` | one `test/triage-look-alike.test.ts` | Same fixture (`triage-look-alike-fixture.ts`), five cases in all; the groups file builds a fixture for one case. |
| F6 | `look-alike-groups`, `look-alike-merge` | one `test/look-alike.test.ts` | Pure tier and merge logic for the same module; keep every case (hard to reach from a journey). |
| F7 | `well-index-transaction`, `well-source-link-transaction`, `well-sources-reopen` | one `test/well-index.test.ts` | Six cases over the same well SQLite index and `well.ts`; all are write-path cases and stay. |
| F8 | `deck-cache-root`, `deck-metadata-shape` | one `test/deck-cache.test.ts` | Five cases on the same deck metadata cache rebuild. |
| F9 | `r2.test.ts` | `test/storage.test.ts` | Both build R2 keys; `storage` holds the sibling-prefix guard. |
| F10 | `published-feed.test.ts` | `test/update-channels.test.ts` | The feed GitHub Pages serves checked by the parser tested next to it. Keep the case: alpha.23 shipped a feed the app refused. |

Optional, launch time only: merge `e2e/match-switch.mjs` and `e2e/more-like-this.mjs` into `e2e/picture-search.mjs` (same `search-fixture`, same cached picture model, 17 + 19 + 28 s on 22 Nov), and `deck-inspector` with `slide-inspector` (same smoke archive). Each saves an app launch and fixture build; unmeasured and not counted below.

## Wiring: tests that exist but do not run

No new test files; these make existing real-path tests count.

| Change | Why |
| --- | --- |
| Add `review-ui` and the merged `air-finder-browser` file (with `SLIDEWELL_FINDER_DOM=1`) to the PR browser step of `macos-checks.yml` | The job already installs the headless shell for the two renderer journeys it runs. `review-ui` is the journey that makes the copy cuts above safe. |
| Give `triage-list-dom.test.ts` a script and run it in the same step, or drop it | Four cases behind `SLIDEWELL_TRIAGE_DOM`, no script sets it, and no run is recorded. If it fails when wired, fix it in that PR or delete it there. |
| Add scripts for the six unnamed specs | Same rule as ticket 05; unnamed specs drift unrun. |
| Run the write-path Electron specs before each alpha and record the table in the release PR: `capture-folders`, `triage`, `triage-scan-outcomes`, `backlog-import`, `settings`, `archive-choice`, `review`, `in-place-update` | The last whole-set run on record is 22 Nov (PR 7, 14 specs then). Since then about 30 PRs changed capture, Triage, well and Review write paths, verified by Vitest only. Electron specs run on the laptop slot through `agent-run` (Studio runs non-Electron tiers only). |

## Keep: real-path coverage that already guards loss, crash or leak

- Well and inbox: `well-inbox` (original removed only after the stored copy is checked), `well-stage-ownership`, `storage-fetch-write`, `review-confirmation-well`, `review-rescue`.
- Config and settings: `config-file` (unreadable file refused, one recovery copy, staged rename), `settings-migration`, `settings-staging`, `commands-settings`, `e2e/settings.mjs`.
- Capture and Triage: `capture-scan`, `capture-rescan`, `capture-watcher`, `triage-row-recovery`, `triage-import-progress`, `triage-apps`, `e2e/capture-folders.mjs`, `e2e/triage.mjs`.
- Moving and deleting his files: `backlog-import` (moves originals, unlinks only the same inode), `others-library-ipc` (deletion refused on overlapping or repointed roots), `swarchive-guard`, `online-only`, `scan-walk`.
- Cloud sorter leak and consent: `sorter-cloud-key` (key never in `config.json` or logs), the F2 file, `sorter-cloud-switches`, `sorter-cloud-app-rules-gate`, `sorter-cloud-anchors-admission-cleanup`, `sorter-cloud-second-opinion`, `sorter-cloud-service`, `e2e/sorter-cloud.mjs`.
- Updates: `update-engine`, `update-app-signature`, `update-channels`, `update-feed-entry`, `update-notices`, `fetch-app-patterns`, `e2e/in-place-update.mjs`.
- Crash and hang: `webgpu-embedder`, `related-recovery`, `air-finder-recovery`, `picture-query-socket`, `model-store` (hash-checked download, no ready marker on cancel).
- Pure logic hard to reach otherwise: `outline`, `talk-refs`, `screenshot-name`, `cleanshot-folder`, `render-path`, `match-bands`, `more-like-this`, `searchfilters`, `sorter-decide`, `sorter-rules`, `sorter-accuracy`, `sorter-calibration`, `sorter-groups`, `review-piles`, `review-history`, `backlog-plan`, `triage-logic`.

## Missing: data-loss paths without a real-path test

| Path | Gap | Proposed test |
| --- | --- | --- |
| PowerPoint convert, `src/main/convert.ts:139-152` with `src/main/archive-streams-ipc.ts:130-138` | Writes `<slug>-outline.md`, `<slug>-abstract.md` and `assets/<name>` into the chosen folder with plain `writeFileSync` and `copyFileSync`; the slug comes from the folder name, which is the TalkWeaver outline name. Converting into an existing talk folder shows "already exists and isn't empty. Write the converted Outline into it anyway?" without naming the file; on "Write here anyway" his edited outline and any same-named images are replaced and no copy is kept. No test touches `convertPptxToOutline` or `convert:run`. | One integration test: a folder holding `garden-talk-outline.md` and `assets/a.png`, a stub extractor as `opts.python` that writes a fixed `presentation.json`; assert the earlier outline and image survive (kept aside or written under a new name). The fix goes in the same later PR. **+1 file.** |

No other unguarded write path found. The other direct writes and removals in `src/main` either go through a staged rename (`config-file`, `settings-migration`, `update-notices`, `storage`, `well`) or are covered above (`others-library-ipc`, `backlog-import`, `update-installer` via `update-engine` and `in-place-update`); `deckmeta` writes a rebuildable cache.

## Skipped or long-failing

| Test | State |
| --- | --- |
| `test/air-finder-dom.test.ts` and four `air-finder-offline-*` files, 10 cases | Skip unless `SLIDEWELL_FINDER_DOM=1`; skipped in every CI run. Only `air-finder-dom` has a script. See F1 and Wiring. |
| `test/triage-list-dom.test.ts`, 4 cases | Skip unless `SLIDEWELL_TRIAGE_DOM=1`; no script, no recorded run. |
| `test/gemma-prep.test.ts`, tokenizer parity group | Skips without a local Gemma model folder; skipped in CI. Keep as a manual check when the model changes. |
| `test/update-app-signature.test.ts:13` | macOS only by design; CI is macOS, so it runs. |
| `e2e/smoke.mjs` archive half | Search, filters, clusters and lightbox run only with `SLIDEWELL_SMOKE_ARCHIVE` set; `test:smoke` does not set it, so the scripted run covers the shell only. Set it from `make-smoke-archive.mjs` in the script. |
| `e2e/air-finder-packaged.mjs`, `e2e/in-place-update.mjs` | Need a packaged or update-test build; release-only by design. No run recorded in the repo. |
| `test/source-watcher.test.ts` | Failed four times on the Studio on 21 Nov; ticket 11 replaced the sleeps with injected events and it passes in CI now. Real filesystem events are covered only by `e2e/triage.mjs`. |

## Expected count after the change

| Kind | Now | After | Change |
| --- | ---: | ---: | --- |
| Integration (Vitest) | 86 | 78 | F2 −2, F3 −1, F5 −2, F7 −2, F8 −1, F10 −1; +1 convert test |
| Unit (Vitest) | 38 | 34 | −1 dropped, F4 −1, F6 −1, F9 −1 |
| Browser (Vitest) | 6 | 2 | F1 −4 |
| Renderer journeys, Electron e2e, runner | 26 | 26 | wiring only; optional e2e folds not counted |
| **Total** | **156** | **140** | −1 dropped, −16 by folding, +1 added |

Vitest cases fall by about 10, all copy or constant pins. The run-time saving in CI is near zero; the gains are fewer files to touch when cloud-sorter or finder code moves, and real-path browser and Electron tests that actually run. No suite was run for this proposal.
