- [x] **Release 4.12.31 - SHIPPED 2026-12-01 (UTC), in lockstep with the Python pack and with the engines' 4.12.31.**
  PR #155, merge `9e6dfdc` = tag `v4.12.31`; the GitHub release 03:13:44Z; on npm at 03:53:14Z as `latest`, the
  published files identical to the tag and to a build of it. `main` is one merge ahead: Dependabot's #156
  (`cross-spawn`, a development dependency of the lock file, not in the package; no CHANGELOG entry yet). Driven live
  from both engines the same day, after the publication (mercury's `docs/test-reports/release-4-12-31-live-drive.md`):
  every scenario passed, and the readings wait in [[live-drive-readings-20261201]]. **Lesson:** the convention asks
  for the drive before the publication, and this release had it after: a drive that is wanted before a release is
  asked for before the tag, and the registry is read before a record says "not published yet".
  - origin: 2026-12-01-023853
  → serves: vision-mercury-nodejs
  <!-- id: release-4-12-31 | created: 2026-12-01 | last_used: 2026-12-01 | uses: 1 | tier: archive-candidate | origin: 2026-12-01-023853 -->
