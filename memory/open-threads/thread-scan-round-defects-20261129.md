- [x] **Behaviours the code-quality round of 2026-11-29 found and did not change - FIXED (PR #152, merge `c7ded7a`,
  2026-11-30; the Python twin mercury-python #91).** Each was a place where the packs answered differently, where
  this one answered a 500, or where a wrong value was accepted without a word: the agent tools' globs, HTML names,
  crawl site and allowlist classes, and their address check, which read an IPv4-mapped IPv6 address written in hex
  as public; the keep-alive in a stream that is not Server-Sent Events; the trace record of a reply that cannot be
  rendered; the upload bound; the audit grace; the ticket rule. Lesson: a round that may not change behaviour still
  writes down what it reads as wrong - the list became the next round's brief, one rule per behaviour, fixed in
  both packs at once. Full record: the session log 2026-11-30-060849.
  <!-- id: scan-round-defects-20261129 | created: 2026-11-30 | last_used: 2026-11-30 | uses: 2 | tier: archive-candidate | origin: 2026-11-30-025548 -->
