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
