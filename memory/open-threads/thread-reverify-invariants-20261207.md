- [ ] **Re-verify invariants (due 2026-12-07 - 49 sessions since the first re-verify of 2026-11-03):** confirm
  `scope-wrapper-no-orchestration`, `wire-standard-golden-vectors-bigint`, `engine-consistent-conventions`,
  `stateless-functions-contract` and the Vision (`vision-mercury-nodejs`, amended by Eric on 2026-11-24 with REST
  automation) still hold, or supersede any that don't (DECAY.md §9). Walk them with what the pack gained since
  2026-11-03 in mind: the REST automation edge (ingress, never orchestration - a flow binding is refused by
  name); the extensions that keep a store, the transcript audit store and the question record (applications on
  the package, which stays free of persistence); the readers of YAML 1.2.2 and of a value by one rule; and the
  log lines by the engines' rules. Seen by the review and left for the walk: the Vision's current-state line
  names 4.12.30 as the published version, and 4.12.31 was published on 2026-12-01. The review never
  auto-invalidates an invariant; the human confirms (checks this thread off) or supersedes.
  <!-- id: reverify-invariants-20261207 | created: 2026-12-07 | last_used: 2026-12-07 | uses: 1 | tier: working | origin: 2026-12-07-185652 -->
