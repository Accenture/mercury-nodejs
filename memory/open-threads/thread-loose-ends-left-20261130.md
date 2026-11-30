- [ ] **What the loose-ends round of 2026-11-30 found and left (PR #153, merge `6c4c5a6`; the Python twin
  mercury-python #92). No further round is decided: the maintainer rules whether any of these is worth one.** The
  same in both packs unless said. (1) YAML at the parser's level: the library refuses an anchor name that ends in
  a colon - the 6 of 126,316 generated scalars on which this pack and a reference of the core schema differ - and
  a document with more than 100 alias uses. (2) A number above 2^53-1 read from JSON text is rounded here and
  exact in the Python pack: the engine's answer, a row read back, a request body. (3) The wire codec refuses a
  map key named `__proto__` on `POST /api/event`; the Python pack takes it. (4) Agent tools: a "character" is a
  UTF-16 unit here and a code point there (a line cut to 500); charset labels differ (`iso-8859-1`, `utf-16`
  with a mark); two `href` on one link; the order of two refusals in one request (10 of 351 probes);
  `file.search` reads each file whole; the link de-duplication grows with the square of the links; how deep a
  regular expression may nest is the size of the worker's stack here, so an expression of 30,000 nested groups
  is a 400 on one platform and runs on another, inside the search's bound either way, while the Python pack
  refuses more than about 490 by the interpreter's recursion limit. (5) The MCP binding's `timeout_ms` and
  `mcp.call.timeout.ms` still go through each runtime's own number reader. (6) `otel.exporter.otlp.timeout` and
  its connect timeout are read with a silent fallback. (7) `.properties` files take `key=value` lines only,
  without Java's escapes. (8) The ask-person and agent-question test files each hold one test name twice. The
  rule for a fix, if one is asked for: [[conv-one-rule-and-a-bound]].
  <!-- id: loose-ends-left-20261130 | created: 2026-11-30 | last_used: 2026-11-30 | uses: 1 | tier: working | origin: 2026-11-30-083717 -->
