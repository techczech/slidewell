---
entity_type: task
id: 2026-12-24-slidewell-clear-and-search-index
title: Protect Others’ Library during imports and keep remaining decks searchable
updated: 2026-12-24
status: awaiting-review
---

Checked against the SlideWell follow-ups brief, revision 1, Part B (24 Dec 2026, Thu), and [#226](https://github.com/techczech/slidewell/pull/226).

- Clear and Delete matching share the activity check and refusal messages. A pipeline starting during confirmation invalidates it even if the pipeline finishes first.
- Delete matching used to remove the registry and silently skip rebuilding when the archive was unavailable. It now refuses a partial delete before touching files and explains how to retry. Emptying the library needs no rebuild. Both paths invalidate cached deck metadata. If a rebuild fails after deletion, a warning explains how the next successful import restores search.
- Mac Studio, `a1d521e` plus tests only, 10 of 26 failed. Clear succeeded during imports and rebuilds, the offline partial delete removed a deck, Clear missed cache invalidation and a thrown rebuild error escaped. With the fix, 26/26 passed in `test/others-library-ipc.test.ts`. Both typechecks and `npm run build` passed. Both runs removed their scratch directories.
- Synthetic files and a stand-in for Python only. No live import or Electron UI run. Independent review pending.

## Review of f24587c

24 Dec 2026 (Thu), 00:56 GMT, coordinator’s accepted review of [#228](https://github.com/techczech/slidewell/pull/228), Part B, brief revision 1. “attempt every deletion, remember any failure, still wipe the derived stores and rebuild, then return `incomplete`.”

- Studio on `f24587c` with tests only, 5/33 failed. Neither removal failure started a rebuild. Retrying after a lost manifest deleted a skipped deck. Retrying after media-store removal failed returned `unchecked`. An offline partial delete still prompted. A stray file blocked deletion offline and triggered a needless rebuild online.
- Delete matching now attempts every approved removal and rebuilds for surviving folders before reporting incomplete deletion. In both tests a repeat of the same filter finds no matches. A folder without a manifest or leftover media can remain. Clear retries all three folders independently of the registry and recovered after each simulated failure.
- Both offline checks and the rebuild decision count directories only. Studio with the fix, 33/33 IPC tests, both typechecks and production build passed. Both runs removed scratch. Tests used synthetic manifests, a mocked list and the stand-in Python executable. Independent recheck pending.
