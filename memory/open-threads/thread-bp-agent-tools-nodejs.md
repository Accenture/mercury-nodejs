- [x] **(blueprint) The essential built-in tools for agent loops in this pack (RFC-0013, now ADR-0036) - CLOSED
  2026-12-07 on the maintainer's word: "you can close bp-agent-tools-python and bp-agent-tools-nodejs".**
  Built and merged as #130 (the twelve tools, the twin of the Python pack's), #131 (a relative `include`), and
  the MCP recipes with their digests as #132 and #133; accepted as ADR-0036 on 2026-11-18
  (mercury-composable #650) and shipped in 4.12.31; extended by #150 (the `_Ingested` label) and #153 (no
  text that a model or a site writes decides how long a tool runs).
  Lesson: a thread that waits for a ruling made in another repository is re-read when that ruling lands - this
  one stood open nineteen days after RFC-0013 became ADR-0036, until a memory review read it. The narrative:
  the logs 2026-11-17-111036 to 2026-11-18-090849, and this file's history holds the plan as it was settled.
  → serves: vision-mercury-nodejs
  <!-- id: bp-agent-tools-nodejs | created: 2026-11-17 | last_used: 2026-12-07 | uses: 5 | tier: archive-candidate | origin: 2026-11-17-111036 -->
