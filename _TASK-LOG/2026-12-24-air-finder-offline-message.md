---
title: Show the Air finder offline warning once
updated: 2026-12-24
source: "SlideWell follow-ups, revision 1, Part A, PR #226 run 50859833865"
---

- On a1d521e with only the test changes, the browser recorded the warning in the results status between “Searching…” and three cached results. With IndexedDB missing, Playwright reported two matching elements, `#connection` and `#status`.
- The connection banner now owns the warning. The search status stays at “Searching…” until it can report cached results or ask the user to connect. The test observes intermediate changes and keeps the strict page-wide check.
- Mac Studio, a1d521e plus the worktree patch. All 14 Air finder browser file tests and 9 service tests passed. `npm run build` passed both typechecks and the production build. No full suite or release.
