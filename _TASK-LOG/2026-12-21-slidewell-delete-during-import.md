---
entity_type: task
id: 2026-12-21-slidewell-delete-during-import
title: Keep shortlisted decks during a partial import
revision: 1
updated: 2026-12-21
owner: SlideWell implementation agent
status: ready-for-review
scope: [others-library, delete-matching]
---

## Request and scope

- 21 Dec 2026 (Mon), coordinator's ready queue, item 2 (no timestamp), “an import part way through a listed deck”. The assignment says “if the library changed after the question was asked, delete nothing and say so”. These are the coordinator's words.
- For SlideWell users confirming Delete matching and maintainers reviewing #225. Preserve the entire shortlist and derived stores on a partial re-import. Keep scope, cancellation, Clear and Convert unchanged. One fix PR for independent review. No merge, release or real data.
- Evidence required in the existing IPC tests. Reproduce on main with synthetic files, then check the fix and build.
- Revision 1 added 21 Dec from the assignment. No open product decisions.

## Evidence

[PR #225](https://github.com/techczech/slidewell/pull/225) describes detecting a rewritten presentation.json. Its body does not name a partial import. No reviews, inline or general comments returned. No corresponding entry in the task log at bb23ca9.
Core A's unified_extractor/extractors/pptx_extractor.py writes `media/<stem>/slide_<order>_<shape>.<ext>` in place and may generate screenshots. Only after extract returns does unified_extractor/cli.py write presentation.json.

## Final check against revision 1

- Delete matching now compares the names, identities, sizes and timestamps of all files and folders in the shortlist, rejecting links and unreadable trees. A running or intervening SlideWell import into the separate library also invalidates the request. SearchView explains the refusal. Clear, Convert, the shortlist filter and the removal loop are unchanged.
- Studio on bb23ca9 with only the new case in test/others-library-ipc.test.ts, 1 failure. Overwriting a nested image before either manifest changed returned success with two deletions.
- Same base with the worktree diff, 15/15 IPC tests passed. The new case checked zero deletions, the changed flag, both manifests, the replacement image, registry and media-store. Both TypeScript projects and the production build passed.
- The fixture reproduces the write on disk. It does not launch Python or exercise a live paused importer. No full suite or Electron end-to-end run. The metadata comparison cannot lock out an independent writer after the final check.
