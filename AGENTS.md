# transact-online-export

TypeScript command-line tools that download Transact Online reports with a user's own browser session and reconcile
the exported transactions. See the [README](README.md).

- Never read, print, copy, log or commit the cURL file or any cookie, `CIDT` or session token. Keep them in the
  gitignored `private/` folder.
- `npm run export` calls the live Transact Online site with someone's real login. Run it only when the task needs it,
  never just to check something works, and report it. `npm run reconcile` and the self-tests are offline.
- Exported reports are real financial records. Keep them out of this repository, including fixtures: tests use
  made-up data only.
- Checks: `npm run typecheck`, `npm run lint`, `npm run selftest`. Format only touched files.
