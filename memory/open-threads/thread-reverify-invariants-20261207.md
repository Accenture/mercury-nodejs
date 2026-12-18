- [x] **Re-verify invariants - the second, COMPLETE 2026-12-07 (the maintainer: "Confirmed").**
  `scope-wrapper-no-orchestration`, `wire-standard-golden-vectors-bigint`, `engine-consistent-conventions`,
  `stateless-functions-contract` and `vision-mercury-nodejs` all hold as written, walked against `main` at
  `665e9bc` with the suite green: `src/` imports nothing beyond the two runtime dependencies, the golden vectors
  are the engines' byte for byte, and every store is an extension's. No wording changed; core stays 4; the
  Vision's current-state line was refreshed to 4.12.31. Lesson: a walk reads the README too - its Scope passage
  had drifted where the invariants had not. origin: 2026-12-07-185652 (raised); closed 2026-12-07-190918.
  <!-- id: reverify-invariants-20261207 | created: 2026-12-07 | last_used: 2026-12-07 | uses: 2 | tier: archive-candidate | origin: 2026-12-07-185652 -->
