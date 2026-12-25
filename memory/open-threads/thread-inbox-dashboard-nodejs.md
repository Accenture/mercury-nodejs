- [ ] **(blueprint) The Inbox dashboard's backend (RFC-0022 in mercury-composable, step 5 of its build): the
  Node.js twin is on `main` (#178, merge `4b97c88`, MERGED 2026-12-25), run on a live PostgreSQL and as a
  process beside the Python twin; what is left.**
  The record of the maintainer's direction: "Please proceed with the build of RFC-0022" and "PR 123 merged.
  Please start the twin.", both in the Java repository's session. The contract is
  [[inbox-dashboard-backend-nodejs]]; the Python half is on its `main` (mercury-python #123).
  (1) Done: the pull request for this half, mercury-nodejs #178, opened on the maintainer's word "Open both
  PRs" and merged the same day; its tests passed on Linux in CI.
  (2) Done: **the two packs' pins moved together.** This pack's test pins the vector file as mercury-python
  #124 writes it. #124 is the Python fix - the start-up order, the settings cases by the names of the
  configuration, the feed's read on one snapshot - opened and merged in the same minutes as #178 (merge
  `268dc5c`, MERGED 2026-12-25), so the two packs' `main` hold the same vector file.
  (3) In the Java repository: the published pages of the store contract and of the API, and the build notes of
  the design spec. The store contract says that the rows and the comments after a cursor are read as of one
  instant.
  (4) The maintainer's ruling, asked in the Python half: a message that arrives while the store does not answer
  for longer than the adapter's retries is a dead letter. Declared in the README, with the safe replay. Here a
  waiting write is given up after `inbox.postgres.timeout.ms`, so the question is not in the inbox afterwards.
  (5) Not run: the `oauth2` mode against an identity provider; TLS to the database; a call relayed by an
  engine; the application beside a running engine, which is the live drive of RFC-0022's build.
  (6) The page that calls this backend (RFC-0024) and the retirement of `extensions/agent-question` are later
  steps of the build.
  (7) Seen in passing, not changed: `extensions/agent-question/README.md` names
  `extensions/llm-helper/dev/schema-apply.sh`, which is not in that folder.
  (8) Done: step 8 of the build, the dashboard's half of the protocol's `comment` type (ADR-0043 in
  mercury-composable since 2026-12-25), on the maintainer's word "Start the packs": ported on the branch
  `feat/inbox-dashboard-comments` from the Python pack's half, with schema version 2 - the dashboard publishes
  the comments that are written in it and keeps those of every gateway - run on a live PostgreSQL and beside
  the Java engine's Simple inbox. Raised on the maintainer's word ("Please open the 4 PR") as #179; the
  Python half is mercury-python #125, the Java repository's pages are mercury-composable #775 and the Rust
  repository's texts are mercury #477. All four were merged on 2026-12-25 (#179, merge `0dc234d`;
  mercury-python #125, merge `b0a6a17`), the tests passed in CI, and the two packs' `main` hold the same two
  vector files and the same two SQL files. Its record is 2026-12-25-220150.
  → serves: vision-mercury-nodejs
  <!-- id: inbox-dashboard-nodejs | created: 2026-12-25 | last_used: 2026-12-25 | uses: 2 | tier: working | origin: 2026-12-25-001645 -->
