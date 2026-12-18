# Continuity — mercury-nodejs

> Shared ground truth for project state across all agents and sessions.
> Update at the end of every session. Never delete — only archive (see `REVIEW.md`).
>
> Each fact carries a metadata footer in an HTML comment, maintained by the review
> ritual — invisible when rendered, read/written by agents:
> `<!-- id: kebab-id | created: YYYY-MM-DD | last_used: YYYY-MM-DD | uses: N | tier: active -->`
> See `.agent/schema.md` for the fields and `memory/decay-policy.md` for the windows.

---

## Project State

- **project:** mercury-nodejs (npm: `mercury-composable`)
- **status:** **4.12.33 PUBLISHED to npm 2026-12-11 and VERIFIED** (PR #167 merge `64f924c`, the tag `v4.12.33` on the merge
  commit, the GitHub release 04:52:34Z, every check green on the pull request; published 05:11:50Z as `latest`, the
  registry's sha1 and sha512 equal the packed tarball's; all 52 published files identical to the tag - `package.json`,
  README, LICENSE - and to a build of the tag from `git archive` - the 49 compiled files; `engines.node >=22`). The
  4.12.33 line carries the pack's half of the engines' 4.12.33, the pack having stayed at 4.12.31 while the engines
  released 4.12.32: the log rules of ADR-0040 with the elective `extensions/log-masking`, the trace of a function that
  answers for itself, `headers` for an entry of `ask.graphs`, and a health check for each of the LLM helper's two
  stores - in lockstep with the Python pack. The log rules and the filter were driven live from both engines on
  2026-12-06 (mercury-composable's `docs/test-reports/log-content-live-drive.md`); what was merged after that drive
  was not driven from an engine ([[release-4-12-33]]) — the
  Node.js member of the Mercury Composable polyglot initiative: a lightweight
  Event-over-HTTP function host + thin client, repurposed August 2026.
- **last_enabled:** 2026-08-22
- **last_review:** 2026-12-07 | through 2026-12-07-181612.md (on the maintainer's word, with the cadence counter at
  11 of 10 and continuity at 604 lines of 600. Archived 1 faded fact, `mcp-binding-function-per-tool` (29; the
  window's one commit on its paths read the server file by YAML 1.2.2 and relied on nothing the fact states; the
  Python pack archived its twin on 2026-11-25). Swept 1 completed thread (agent-question-react-ui 22) → 2026-Q4.
  One stale statement corrected: [[stack-typescript-esm-node22]] named 4.12.30 as the published version. Two open
  threads brought up to date, and [[bp-agent-tools-nodejs]] has every step shipped and waits for the maintainer's
  word to close. Invariants DUE (49 of 40) → [[reverify-invariants-20261207]]; stalled none (the longest open
  thread without a reference was bp-agent-tools-nodejs at 30 of 40); contradictions none. Live facts
  36 → 35; continuity 604 → 577 lines. Smoke test not run.)
  Prior: 2026-11-25 | through 2026-11-25-041747.md (on Eric's word: 2 superseded facts archived, 1 declaration
  gap re-affirmed, 4 threads swept).
  Earlier reviews, each through the named log and summarized in the session log that follows it:
  2026-11-25-001646, 2026-11-19-075437 (1 faded fact archived), 2026-11-13-030139, 2026-11-03-005949 (the first
  invariant gate raised), 2026-09-23-004556, 2026-09-05-210103.
- **last_invariant_check:** 2026-12-07 | 2026-12-07-190918.md (COMPLETE - the second re-verify, raised by the review
  2026-12-07-185652 after 49 sessions; the maintainer confirmed all four invariants and the Vision as written,
  walked against `main` at `665e9bc`; no wording changed, core stays 4; the Vision's current-state line
  refreshed to 4.12.31; the next is due 40 sessions after this one)
  Prior: 2026-11-03 | 2026-11-03-012600.md (COMPLETE - the first re-verify; Eric confirmed all four invariants
  and the Vision as walked in 2026-11-03-012056, two wordings refreshed, core stays 4)
- **repo:** ~/sandbox/mercury-nodejs (origin: github.com/Accenture/mercury-nodejs)

## Stack & Tools

> Canonical live home for the current stack — language version, dependencies, tool
> versions. `instructions.md` keeps only a high-level descriptor and points here.

- TypeScript ^5.6 (devDeps `typescript` + `@types/node` ^22), Node.js ≥ 22 (`engines` - the floor rose from 20 on
  2026-11-17, Node 20 being end of life, commit `3c9bc20`; CI runs on the current LTS, Node 26), compiled to `dist/` (ESM);
  npm package `mercury-composable` v4.12.31 (2026-12-01; the first publication v4.12.1 was 2026-09-01; the Java release
  number it caught up to; the build copies default-log-context.yaml into dist/src); scripts: `build`, `test`, `prepack`
  <!-- id: stack-typescript-esm-node22 | created: 2026-11-25 | last_used: 2026-12-11 | uses: 6 | tier: active | origin: 2026-11-25-042047 | supersedes: stack-typescript-esm -->
- Runtime deps: `@msgpack/msgpack` (envelope codec), `yaml` (config) — deliberately minimal; dev dependency
  `@anthropic-ai/sdk` (the LLM helper app's SDK and the tests' error classes; the published package stays free of any
  LLM SDK — 2026-10-01, PR #106) `pg` >=8 is a dev dependency since 2026-11-17 (the transcript audit store, like `redis` for the
  transcript store), and so are `neo4j-driver` >=6, `mammoth` and `pdfjs-dist` (the agent tools' knowledge-graph tools and
  `file.extract`, 2026-11-17), and `jose` >=6 (the ask-person reply page's and the agent-question app's `oauth2` mode,
  2026-11-19); the published package stays free of any database client and document library.
  <!-- id: stack-deps-msgpack-yaml | created: 2026-08-22 | last_used: 2026-12-16 | uses: 8 | tier: active | origin: 2026-08-22-171916 -->
## Architectural Invariants

> Hard constraints that must never change. These never decay (treated as `core`).

- **Wrapper only — no orchestration.** This package intentionally contains no flows, no
  graphs, no persistence and no pub/sub broadcast; orchestration lives in the Mercury
  engines. It provides functions, the primitive in-process event bus (route mailboxes +
  workers — dispatch, not orchestration; ratified 2026-08-23), and minimalist foundation
  utilities (README "Scope", amended with the bus). The LLM helper (`extensions/llm-helper/`) is an
  application on the package, not part of it, so its configurable transcript store leaves the
  package persistence-free (re-verified 2026-11-03).
  <!-- id: scope-wrapper-no-orchestration | created: 2026-08-22 | last_used: 2026-08-22 | uses: 1 | tier: core | origin: 2026-08-22-171916 -->
- **Standard wire format, proven by shared vectors.** The codec implements the standard
  event-envelope wire format, verified against the golden conformance vectors shared with
  the Java and Rust engines; the classic compact format is detected and rejected with a
  teaching error. **Int64 values beyond 2^53 are kept exact as BigInt** — never silently
  rounded to a JS number (CHANGELOG 0.1.0).
  <!-- id: wire-standard-golden-vectors-bigint | created: 2026-08-22 | last_used: 2026-08-22 | uses: 1 | tier: core | origin: 2026-08-22-171916 -->
- **Engine-consistent conventions.** Config keys, `${ENV_VAR:default}` substitution, `-D`
  runtime overrides, `resources/` layout, and the reference log presentation mirror the
  engines so a polyglot installation stays uniform — divergence here is a bug, not a style
  choice. Event API semantics mirror EventApiService (x-ttl bound, x-async 202
  drop-n-forget, reserved-header hygiene, engine-identical error messages).
  <!-- id: engine-consistent-conventions | created: 2026-08-22 | last_used: 2026-08-22 | uses: 1 | tier: core | origin: 2026-08-22-171916 -->
- **Functions are stateless.** Anything a handler must keep belongs to the caller's flow
  model or state machine; intentional errors travel as `AppException(status, message)` —
  the portable error contract. **The LLM helper's `llm.chat` is configurable by design (Eric,
  2026-11-03):** a stateless chat, or, with `tools`, one turn of a multi-turn tool-use loop whose
  transcript lives in the configured transcript store (`llm.transcript.store`: `memory` for one
  process, `redis` shared by replicas; RFC-0011). That store is part of the function's configured
  contract, not an exception to this rule.
  <!-- id: stateless-functions-contract | created: 2026-08-22 | last_used: 2026-08-22 | uses: 1 | tier: core | origin: 2026-08-22-171916 -->

## Key Decisions

- **The LLM helper is a dedicated function host on the Anthropic SDK: the engines stay LLM-free, the AI node is a bounded
  function, and one contract is proven by a vector file shared with the Python pack (Eric's rulings, 2026-10-01; PR #106, merge
  `d9adcae6`).** `examples/llm-helper/llm-helper.mjs` serves `llm.chat` (one answer, optional JSON-schema structured output
  returned as `data`), `llm.stream` (the model's token batches over the multi-shot reply contract) and `llm.health` (a credential
  check, no network traffic); it imports `mercury-composable` by name, so the same file runs from a copy outside the repository
  (verified against the packed package). Claude only: `examples/llm-nodes.mjs` (provider REST through `fetch`) and the Gemini
  provider are gone (the contract stays provider-neutral through `params.provider`, which accepts only `anthropic`). Default model
  `claude-opus-5-5` (`llm.model`), server-side refusal fallbacks on (`llm.fallbacks=off`), and a backend seam (`defaultBackend()`,
  `anthropicBackend()`) for the planned AWS Bedrock route (`llm-helper-bedrock-iam`). **The contract:** a `params` allowlist
  (`provider`, `model`, `max_tokens`, `timeout_ms`, `effort`, `stop_sequences`; anything else is a 400 and no sampling parameter is
  forwarded), a schema on `llm.stream` is a 400, **a reply that carries nothing usable is a 422 and never an empty success**, and
  every failure is an `AppException` whose message the Python twin repeats. **Progressive rendering is never buffered** (Eric's
  requirement): each batch leaves as its own segment the moment it arrives, a test pins it (the fake model refuses batch k until the
  caller holds batches 0..k-1), and the certified drives showed the helper and both engines add nothing (batches equal frames,
  4-10 ms offset). The cadence a viewer sees is the API's and depends on the model (Haiku 4.5 about 25 ms continuous, Sonnet 5.5
  about 350 ms bursts, Opus 5.5 about 600 ms bursts). **Opus 5.5 thinks first and thinking tokens count against `max_tokens`:** a
  few hundred can end with no text (the 422), so the engines' demos ask for 2000, the helper's default is 16000, and Haiku
  (`llm.model: claude-haiku-4-5`) is the documented choice for smooth rendering; the default STAYS Opus (Eric, 2026-10-01).
  **Proof:** `test/vectors/llm-helper-vectors.json` (byte-identical in mercury-python, 63 cases against SDK fakes) plus
  `test/llm-helper.test.mjs` (88 tests; the fake holds the event loop open, because `AbortSignal.timeout` timers are unref'd), and a
  live certification through the Java and Rust engines (`docs/test-reports/llm-helper-certification.md`: 124 model calls, every
  batch its own frame, every trace one tree). The Node SDK raises a plain `Error` (an `AnthropicError` on a stream) for a missing
  credential, before anything is sent; the helper maps it to a 503 by its text. No prompt or completion text reaches a log.
  **Extended 2026-10-14 (the AI SDLC epic's first sprint, Eric's direction; PR #111 merged `def1e3a`, the Python twin mercury-python #43 merged `c25ba35`, both 2026-10-14):**
  `llm.backend: 'bedrock'` reaches the same models through `AnthropicBedrockMantle` from `@anthropic-ai/bedrock-sdk` (imported only
  when selected; the backend builds asynchronously) - the AWS credential chain through IAM, or a Bedrock API key in
  `AWS_BEARER_TOKEN_BEDROCK`; the region from `llm.aws.region` or `AWS_REGION` (none: `503 AWS region missing`); a bare model id
  prefixed `anthropic.`, an id already spelled for Bedrock kept; no server-side fallbacks (Bedrock offers none); an empty credential
  chain `503 AWS credential missing` by name; `llm.health` reporting `region`. `backendFor(name, client)` holds a route's shape, and
  the vector harness installs its fake under the backend a case names (66 cases). The lock file is exempted from the secret guard
  (`.agent/secret-scan-ignore`: the package name `@aws-sdk/credential-providers` reads as a credential assignment). **Driven live 2026-10-14 (PR #112 merge `0ece23f`, the Python twin mercury-python #44 merge `03c5f57`, both MERGED 2026-10-14):** negative controls
  first, then chat, a structured verdict and a progressive stream on Haiku 4.5, and the Java engine's shipped triage graph and
  streaming relay in front of the helper - all through IAM, no vendor key. What the drive taught: Bedrock has TWO SURFACES an account
  may be enabled for separately, so `llm.aws.api` selects `mantle` (the default, the Anthropic-shaped endpoint, the `anthropic.`
  prefix) or `runtime` (the classic one, every model id sent as written - an inference profile id as the account lists it; its
  client's silent `us-east-1` fallback refused as the 503); model access is a one-time use case plus a per-model agreement, and a
  model generation can be gated at the account on top; the chain's `CredentialsProviderError` is the empty-credential signal;
  Bedrock sends no `request-id`. Closed [[llm-helper-bedrock-iam]].
  **2026-11-03 (Eric):** the helper graduates to `extensions/llm-helper/`, in lockstep with mercury-python #46; on branch
  `refactor/llm-helper-extension`, MERGED 2026-11-03 as #114 (merge `62958b5`). The Python twin also serves the agent loop's turns since
  mercury-python #47 (RFC-0011's loop contract, a transcript store, `llm-loop-vectors.json`); this pack's twin of it was built
  2026-11-03 on branch `feat/llm-chat-loop-contract` (`268dc7b`, PR #115): the same contract and messages, a `MemoryStore` and a
  `RedisStore` on the `redis` package with the Python twin's Lua script (a record one pack writes the other reads), the
  shared 66 cases green on memory, a Redis fake and a live Redis.
  <!-- id: llm-helper-app | created: 2026-10-01 | last_used: 2026-12-18 | uses: 13 | tier: active | origin: 2026-10-02-001255 -->

- **A traced call into the pack leaves the records a Java or Rust callee leaves, so a span lineage is continuous from an
  engine into the pack (2026-11-14, the twin of mercury-python #53; Eric's criterion: for OpenTelemetry to be certified,
  the span lineage ought to be continuous end to end).** The live drive of the engines' agent loop through both packs found
  the pack legs absent from the trace: the calling engine's `async.http.request` leg is in `skip.rpc.tracing` by default, and
  the host suppressed the worker-side record of every RPC-served execution with no callee-side record to replace it, so
  `llm.chat` and `diagram.render.mcp` showed only as time inside the engine's `llm.run` and `diagram.render`. Now `server.ts`
  records, for a traced call at `/api/event`, `http.request` (`POST /api/event`, the edge's round trip; parent the caller's
  span from the envelope, else the `traceparent` header; the backend's SERVER span), `event.api.service` (the ingress; parent
  the edge) and, for an RPC, the function's round-trip record (parent the service; the responder's span from the reply,
  `exec_time` and `round_trip`); the relayed envelope carries the service's span, so a drop-n-forget or streaming function
  parents onto it; a refusal or a timeout leaves the edge record with its status; an untraced call records nothing. `bus.ts`
  puts the execution's span on the reply (`WorkerHandler` parity) and `client.ts` records a local RPC round trip as
  `InboxBase` does; the worker-side record of an RPC-served execution stays suppressed. Re-driven the same day on the
  `diagram-assistant` graph: 20 records per run, every parent owned by a record (the engines'
  `docs/test-reports/agent-loop-trace-lineage.md`). PR #120 MERGED 2026-11-14 (merge `621bac6`). **How to apply:** the rule is who emits a record, never whether one
  exists - every traced execution leaves exactly one; before changing a host or client path, ask which side records it in
  the Java engine and mirror that side; a lineage check parses every record of the trace from every process and verifies
  each parent is a span some record owns.
  **Extended 2026-12-05 (the twin of the engines' fix for their HTTP client, mercury-composable #715 and #716):**
  a function that answers for itself is recorded by the same rule. `stampAnswer` in `bus.ts`, called by
  `registry.sendEvent`, gives an interceptor's answer - an unmarked envelope sent from inside the execution to the
  request's reply address - the execution's span, annotations and elapsed time, and the sender and the trace where it
  has none; the host writes the function's round trip for an interceptor called with the `rpc` tag. A new reply path
  goes through `sendEvent`, never around it. #158, merge `1dbb20a`, MERGED 2026-12-05; the Python twin is
  mercury-python #98.
  **An answer carries the annotations of its execution and no others (the maintainer, 2026-12-05: the packs follow
  the Java reference implementation):** the worker and `stampAnswer` set an answer's annotations from the
  execution, as the Java engine's `WorkerHandler` does; this pack had merged them with the envelope's own keys
  winning, and the Python pack the other way round. A returned envelope transports its body, its headers and its
  status. An execution without a trace answers with its annotations too, as the Java worker attaches them; a test
  pins it. #159, merge `5e67a06`, MERGED 2026-12-05; the Python twin is mercury-python #99.
  <!-- id: trace-records-engine-parity | created: 2026-11-14 | last_used: 2026-12-06 | uses: 6 | tier: archive-candidate | origin: 2026-11-14-115318 -->

- **The transcript audit store: every model turn recorded by a composable function behind a local event, off the
  turn's path, into PostgreSQL beside the working store - the Node twin of the Python pack's build (RFC-0012 in
  mercury-composable, Eric's rulings of 2026-11-17; built here as PR #126, MERGED 2026-11-17, merge `9d2d39778`, in lockstep with mercury-python #59).**
  `llm.transcript.audit: postgres` registers `transcript.audit` at boot - private, ONE instance, so its mailbox orders
  a conversation's writes and its check without a lock. The working record is version 2: beside the messages it
  carries each turn's facts (trace id and path, correlation id, UTC bounds, status, stop reason, request id, usage,
  `messages: [first request message, response]`), the first turn's system prompt, catalog, correlation id and the
  loop's `x-graph-id` and `x-node`, and the closing `retention`, all saved inside the compare-and-set; `transcript()`
  fills the defaults the Python dataclass has, so the JSON is the twin's field for field. After a compare-and-set
  accepted turn N, `llm.chat` sends `{conversation, turn: N}` through a local `PostOffice.send`; a closing turn adds
  `{conversation, check: true}` and the record waits with `llm.transcript.audit.grace` (`1d`) instead of `retention`.
  The function writes the rows the store lacks in one transaction (the conversation row upserted, the turn rows
  `ON CONFLICT DO NOTHING`, the totals recomputed from the turn rows), marks the record `audited` (a third hash field
  the compare-and-set never touches; a check releases a closed record to its `retention` first and marks it after, a
  closing write leaves both to its check, an open record is only filled); a sweep (`llm.transcript.audit.sweep.ms`,
  60 s, `SET NX PX` on `transcript:audit:sweep`, `scanIterator` pages) sends a check for every record whose mark lags.
  Failures are logged by type and SQLSTATE (pg's `code`), never by message, and never refuse a turn. `request` is the
  array of messages the turn sent, `response` the array of assistant blocks, `calls` the normalized tool calls; JSON
  travels as text cast to `jsonb`, stamps as text cast to `timestamptz`, with `$n` placeholders - the same statements
  as the Python pack. `pg` is a dev dependency; `ssl: true` is `{ rejectUnauthorized: false }`, libpq's `sslmode=require`
  twin. The schema files are byte-identical across the packs; retention and purge are the installation's. **How to
  apply:** a new audit fact is a field of the turn's facts in `turnFacts` and a column in both packs' schema and the
  published page, never a second key or a second write; anything the audit must know at the end of a run travels in
  the record; the shipped yml takes the database credential from `${ENV}` references (since #127 a `-D` value
  resolves them too). **Driven live 2026-11-17** (mercury-composable `docs/test-reports/transcript-audit-live-drive.md`): a
  full run and a resume of a Python-started conversation, the same rows from the same record; #129 added a server-side
  `statement_timeout` beside the client's `query_timeout`, because a paused database stalls a pooled statement where a
  stopped one fails it.
  <!-- id: transcript-audit-store-nodejs | created: 2026-11-17 | last_used: 2026-12-18 | uses: 11 | tier: active | origin: 2026-11-17-082942 -->

- **Ask a person, the main flow, is the Node twin of the Python pack's (RFC-0014 step 4; built here 2026-11-19 in lockstep
  with mercury-python #68).** `extensions/ask-person/ask-person.mjs` serves `person.ask`: the graph's hold path calls it before
  `graph.suspend` with the graph id, a description, the correlation id, the turn, the waiting calls and the suspension's ttl;
  the function issues the signed, stateless ticket (`v1.<payload>.<mac>`, canonical JSON, HMAC-SHA256, base64url - the same
  ticket from the same key as the Python pack, the shared file proves it), builds the resume link and sends one message event
  to every route in `ask.channels`, best effort; `kind: advice` has no ticket and no link. The reply page (`GET /ask/{ticket}`,
  the wait read by re-advice, never resuming) and endpoint (`POST /ask/reply`, the `ask.graphs` allowlist, `[who at time]` on
  each tool call's note) are mounted through the host's new `Platform.addRoutes` / `EventApiServer.createServer(routes)`;
  identity `none`, `proxy`, `oauth2` (`jose`), a channel app's bearer. Pinned by `test/vectors/ask-person-vectors.json` (72
  cases, byte-identical, SHA-pinned) and 97 tests. **How to apply:** the engine waits and the pack delivers and collects; a
  channel is a route in `ask.channels`; the vectors change in both packs or in neither.
  **Round 4 (Eric's sprint of 2026-11-20; PR #139 MERGED 2026-11-20, in lockstep with mercury-python #74):** the main flow keeps the
  question record - the main flow records and the channels deliver. `question.audit`, a private function of this process
  registered at boot with `ask.audit.instances` workers behind local requests, writes every wait and advice `person.ask`
  sends (before the channels are told) and every answer the reply endpoint brings back (the stamped decisions, who
  decided, when, the engine's outcome) to the `question` table of the audit database, order-independently: a wait
  upserts on its key unless an older message lands late, an advice appends with no state, the first accepted answer
  stands; a sweeper expires open waits. The contract is published - PostgreSQL out of the box (`ask.audit: postgres`,
  the pg driver, `schema/postgres.sql` version 2 byte-identical with the Python pack), memory for the tests (the
  default, with a boot warning), another database by the contract. Identity is `none` or `oauth2` - `proxy` removed,
  the field's installations use 3-legged SSO and OAuth 2.0 access tokens - and the reply page signs the person in by
  Authorization Code with PKCE (a shell, `GET /ask/config`, the wait read from `GET /ask/{ticket}/wait`). **How to
  apply (amended):** "keeping no store" means no state of the wait - the record is an audit log, never consulted to
  render a wait; the agent-question app reads it. **2026-11-25 (RFC-0018's first adopter, the same shape as the Python
  pack's #87):** the reply page and endpoint are REST automation entries of `resources/rest.yaml` - `ask.config`,
  `ask.page`, `ask.wait` and `ask.reply`, private functions reading the `AsyncHttpRequest` map and replying with the
  exact bytes as text with a content type; who is asking is the entries' authentication functions' finding
  (`ask.identity`, `ask.reply.identity`), read from the session map (`who`, `via`); `Platform.addRoutes` is no longer
  used here.
  **2026-12-07 (the maintainer's ruling):** an entry of `ask.graphs` takes `headers` for an access token, and a
  user id and a password in `ask.reply.url` or in an entry stop the start ([[log-lines-by-the-engines-rules]]);
  the vector file is version 6.
  <!-- id: ask-person-main-flow-node | created: 2026-11-19 | last_used: 2026-12-07 | uses: 8 | tier: archive-candidate | origin: 2026-11-19-074617 -->
- **The agent-question app is the Node twin of the Python pack's first channel of RFC-0014 (step 4; built here 2026-11-19 in
  lockstep with mercury-python #70).** `extensions/agent-question/agent-question.mjs`, a standalone application on the package:
  `agent.question.inbox` upserts a wait on `(graph_id, correlation_id, turn)` and appends an advice, in memory or PostgreSQL
  (`pg`, the audit store's connection keys, `schema/postgres.sql` and `purge.sql` byte-identical with the Python pack, the
  change sequence `question_inbox_seq` as the replay cursor); the page, the replay `GET /questions?since=<seq>`, the stream
  `GET /questions/events` with `Last-Event-ID`, the automated click `POST /questions/{id}/decide` to the link's own base under
  the app's bearer, `seen`; states open, answered, expired, seen; a sweeper for expiry; identity as the main flow's. Pinned by
  `test/vectors/agent-question-vectors.json` (30 cases, byte-identical, SHA-pinned - the reference inbox replayed on the scripted
  sequence lands on the same rows, ids and change sequence) and 48 tests. **Driven live 2026-11-19 (RFC-0014 step 5, in the
  engines' `docs/test-reports/ask-a-person-live-drive.md`):** the Node twins carried a question, a decision, the advices and
  two devices on one card end to end behind the Java Playground; the first-decision rule found by the drive is in both
  packs - a decision's write applies when the row is still open or when the engine accepted it, so `answered` always wins
  and the losing device gets the row as it stands (vectors version 2, 31 cases). **How to apply:** the app never talks to the engine,
  only to the reply endpoint the link names; a row is never deleted by the app; the runtime's differences - `$n` placeholders,
  int8 as text, `jose` - stay inside the module, never in the contract.
  **Round 4 (Eric's sprint of 2026-11-20; PR #140, in lockstep with mercury-python #75, both MERGED 2026-11-20):** the app reads the question
  record and writes nothing - the backend of the React UI. Its inbox is gone with its schema; the main flow's recorder
  writes the `question` table and this app reads it and the transcript audit tables under a reader's role
  (`question.store: postgres`; `memory` for the tests, where nothing writes it at run time). The intake wakes the feed,
  which polls the record's change sequence (`question.poll`, 1 s) and tells every connected device;
  `GET /questions?before=<seq>` pages the history newest first for the infinite scroll, `GET /transcripts` and
  `GET /transcripts/{conversation}` browse the audit store, `GET /questions/config` tells the UI how to sign in; the
  click answers with the row as the recorder left it; `seen` and the sweeper are gone; identity `none` or `oauth2`.
  Vectors version 3. **How to apply (amended):** this app never writes the record - a new fact of a row is the
  recorder's and the schema's; a new read for the UI is an endpoint here, in both packs and in the vectors.
  **2026-11-20 (PR #141, MERGED 2026-11-20):** the generated page is gone - `GET /questions/app` retired; the React UI's bundle
  ([[agent-question-ui]]) is served at `/` from `resources/public`, the engines' actuator endpoints beside it for
  Kubernetes probes (Eric).
  **The streams end when the application stops** (2026-11-20, [[platform-on-shutdown-hook-node]]).
  **2026-11-25 (RFC-0018's first adopter, the same shape as the Python pack's #87):** the person's side is REST
  automation entries of `resources/rest.yaml` - `question.config`, `question.list`, `question.events` (an interceptor
  behind `stream: true` that opens its head at once with a day's idle allowance and follows the feed off the worker;
  a device that left is noticed at the next keep-alive, when the edge closes the sink and the writer's `connected`
  turns false), `question.decide`, `transcript.list`, `transcript.show` - private functions replying with the exact
  bytes, who is at the UI the authentication function `question.identity`'s finding in the session map; the
  `question` events carry no `id:` line, the UI keeping its cursor from the row's `seq` ([[agent-question-ui]]).
  <!-- id: agent-question-app-node | created: 2026-11-19 | last_used: 2026-11-25 | uses: 9 | tier: archive-candidate | origin: 2026-11-19-074617 -->

- **The React UI is one subproject here, `extensions/agent-question-ui/`, and one bundle committed in both packs
  (RFC-0014 round 4, section 21.4; built and MERGED 2026-11-20, PR #141 merge `344b34f07` / mercury-python #76).** Vite + React 19 + TypeScript on
  the Playground web app's toolchain; four panels - *Waiting for you*, *History* (infinite scroll over `before` pages),
  *Transcripts* (the audit store) and *Actuator* (the host's `/info`, `/info/routes`, `/health`, `/env`,
  `/livenessprobe` as a menu, labels as the Playground's; Eric, 2026-11-20: the endpoints stay at their paths beside
  the bundle for Kubernetes, and the UI offers them). One rule for a row: held by id, the higher sequence wins whatever
  path brought it; the stream (fetch + `Last-Event-ID`, since `EventSource` carries no bearer) starts at the first
  page's highest sequence and reopens from the last seen. `seen` is the device's: `{upTo, ids}` in local storage,
  the baseline the newest sequence of the first page a device ever loaded, so an older page never floods the waiting
  panel; a case waits while it has an open card or an unseen advice. Sign-in from `GET /questions/config`: a name
  field under `none`; under `oauth2` a public client, Authorization Code with PKCE (`oidc-client-ts`), the bearer on
  every call. `npm run release` builds (no source maps) and deploys into both packs' agent-question
  `resources/public` (the Python checkout beside this one, or `MERCURY_PYTHON_REPO`); the bundle is committed, so a
  backend serves the UI at `/` out of the box and the published packages ship no extension. `dev/keycloak.sh` runs a
  Keycloak development issuer from `dev/realm.json` (public client `agent-question-ui`, audience `agent-question`; no
  credential in the file). The backends' generated page is retired. **How to apply:** a change to the UI is a build
  here and a commit of the bundle in both packs, never a second front-end; a new panel over a new backend read is a
  component here plus the endpoint in both backends and the shared vectors; the actuator paths are never shadowed by
  a file.
  **Driven live 2026-11-20** (mercury-composable `docs/test-reports/agent-question-ui-live-drive.md`): both backends in
  headless Chrome, PKCE against a Keycloak container, the decision recorded under the token's name; fixes from the
  drive - a case's cards ordered by the time recorded, *Mark all notices as seen*, the Keycloak script's stdin password;
  the graceful-stop finding became [[platform-on-shutdown-hook-node]].
  **The bundle carries its license notices (2026-11-30, the maintainer: "Please add"; #154, merge `7978554`; the
  Python twin is mercury-python #93, merge `9745acb`; both MERGED 2026-12-01):** `build.license` in the UI's
  `vite.config.ts` writes `assets/THIRD-PARTY-LICENSES.md`, one
  entry per npm package compiled into the chunk (six: React, `react-dom`, `scheduler`, `jwt-decode`, `oidc-client-ts`,
  `@mdi/js`), and the release deploys it into both packs. It is generated, never edited; a test in each pack fails
  when it is missing or lacks a dependency's entry. A new dependency of the UI changes the file with the bundle.
  <!-- id: agent-question-ui | created: 2026-11-20 | last_used: 2026-11-30 | uses: 4 | tier: archive-candidate | origin: 2026-11-20-094734 -->

- **`Platform.onShutdown` runs the moment the application starts to stop - before the cleanup callbacks and before
  `server.close()` - and an extension that holds a stream or a socket ends it there (2026-11-20, PR #141 MERGED 2026-11-20; the
  Python twin `Platform.on_shutdown`, mercury-python #76, merged the same minute).** Found by the React UI's live drive: `server.close()` waits for
  a connection a server-sent events response never ends, so a device holding the agent-question stream kept a
  stopping backend alive - in a container, the manager's grace period and a SIGKILL on every rollout; the Python host
  waits the same way in aiohttp's graceful shutdown (sampled 75 s, still alive). The agent-question app ends every
  device's stream in the hook (`closeStreams`: the wake-ups close, a stream opened while stopping ends at once) and
  the devices reconnect to the next instance from their last sequence; `Platform.shutdown()` runs the shutdown
  callbacks in order, then the cleanup callbacks last registered first. **How to apply:** a stream or a socket ends in
  `onShutdown`, a store closes in `onCleanup`; never a shorter grace period as the remedy - only the extension knows
  a response is a stream.
  <!-- id: platform-on-shutdown-hook-node | created: 2026-11-20 | last_used: 2026-11-25 | uses: 2 | tier: archive-candidate | origin: 2026-11-20-094734 -->

- **The host serves static web content from `resources/public` next to the application file - the engines' `public`
  folder (Eric, 2026-11-20; PR #138, in lockstep with mercury-python #73).** `static.html.folder` is honoured as the
  Java engine's key with the Rust engine's location as its default, under the resources rule
  ([[conv-resources-next-to-the-application-file]]): a GET or HEAD that no host path, extension route or function claims
  is answered with the file it names, `index.html` for a folder (so a folder's `index.html` replaces the embedded
  landing page at `/`), the content type from the engines' table by extension, an ETag with 304 on `If-None-Match`,
  `Cache-Control: no-cache` for HTML; a hidden segment, a link out of the folder or anything that is not a regular file
  is not found, in the engines' error shape; `file:` prefixes an absolute path, an empty value turns the service off;
  `AppConfig.appDir` names the application file's folder. Withdraws the 2026-08-24 note that the wrappers serve no
  static files: a pack application now ships a web front-end beside its functions as the engines' Playground does - the
  first is the agent-question app's React UI, built here and deployed into both packs' `resources/public`, served by
  each backend from its own origin, so no CORS ([[agent-question-react-ui]]). Not ported: the Java engine's
  static-content filter, its `no-cache-pages` list and its `mime.types` section. **How to apply:** a web bundle goes
  into `resources/public` next to the application file and nothing else is configured; a host path or an extension
  route always wins over a file of the same name; a relative folder is never the working directory's.
  <!-- id: static-content-resources-public-node | created: 2026-11-20 | last_used: 2026-11-25 | uses: 4 | tier: archive-candidate | origin: 2026-11-20-075630 -->

- **REST automation in the pack: `rest.yaml` is the router in front of the functions, the engines' grammar and never a
  dialect (RFC-0018 in mercury-composable; the Node twin built 2026-11-25 as build plan step 2, from the Python pack's
  implementation and the shared vector file - the twin of `rest-automation-python`).** `rest.automation: true` (off by
  default) reads one `yaml.rest.automation` location - `classpath:/rest.yaml` is `resources/rest.yaml` next to the
  application file - and the edge (`src/rest-automation.ts`, on `node:http` in front of the host's paths, an extension's
  routes and the static folder; no framework, no new dependency) serves the entries on the one server: `POST /api/event`
  and the actuators are the engines' default entries a user entry may override (`Actuator.byService` dispatches by the
  engines' service name); the function receives the engines' `AsyncHttpRequest` map (`src/async-http-request.ts`,
  exported with `UploadedFile`) and replies with a value or an envelope; the pure half (`src/rest-routing.ts`: the
  parser and its refusals, the matching with the engines' precedence, the header transforms with `keep` over `drop`,
  the body dispatch by content type, the `Accept` negotiation, the rendering, the response mapping) is pinned by
  `test/vectors/rest-automation-vectors.json`, byte for byte the Python pack's file (version 2, 129 cases, SHA-pinned).
  Version 1 is the Rust port's subset; refused by name at load: a flow binding, the HTTP relay, the A/B dual service;
  `upload: true` is the pack's bounded form - the files' bytes in the request map under `contents` beside the engines'
  keys, within `rest.upload.max.bytes`, parsed by the runtime's own `Response.formData()` with the raw body capped at
  the bound plus the parts' headroom; the LLM helper's `llm.upload` (`POST /api/llm/upload`, the files saved under
  `uploads/` inside the attachments root) is the first intake. The edge records `http.request` and the function's round
  trip as the engines do ([[trace-records-engine-parity]]); the `static-content` block brings the filter and the
  no-cache pages the static service had left out ([[static-content-resources-public-node]]). A response with no
  negotiated type carries no content-type header; an unclaimed path is the engines' bare `application/json` 404.
  **MERGED 2026-11-25 as PR #146 (merge `109c506`)**, so both packs serve the engines' REST automation from one vector
  file.
  **Extended 2026-11-30 (the loose-ends round, PR #153, merge `6c4c5a6`):** an upload is read by the pack's own
  reader, `parseUpload` in `src/rest-routing.ts`, in place of the runtime's form-data parser - the same function in
  both packs, pinned by 76 shared cases that run over the reader and over HTTP; the runtime's parser refused whole
  classes of bodies with one generic message. A file's bytes are the bytes that arrived: a part without a
  `Content-Transfer-Encoding`, or with `7bit`, `8bit` or `binary`, is taken as it is, and `base64` or
  `quoted-printable` is refused by name, as the Java engine's decoder refuses it. That is the design, confirmed
  by the maintainer after the merge ("I am good with the current design"): a binary file travels as its own
  bytes, checked with curl and a browser-style form against both packs. `filename*` and `name*` are taken as
  RFC 5987 writes them, in UTF-8 or ISO-8859-1. A request's maps stay ordinary objects in which a name
  is defined, never assigned, and read as an own key, so `constructor` and `__proto__` are names like any other.
  An entry's flags and `timeout` and the host's settings are read by [[conv-one-rule-and-a-bound]], the file
  itself by [[conv-yaml-1-2-2-nodejs]]. The client returns an edge's JSON error as an envelope from `request()`
  and `send()`, as `stream()` did.
  **How to apply:** a new endpoint is a `rest.yaml` entry and a `preload` function reading `new AsyncHttpRequest(body)`,
  never a mounted route; a behaviour of the edge is first a vector case, then code, in both packs; the grammar's
  messages are the engines' and a pack never grows a dialect; what the engines defer stays deferred until a field
  request; the vector file changes in both packs or in neither.
  <!-- id: rest-automation-nodejs | created: 2026-11-25 | last_used: 2026-12-06 | uses: 7 | tier: archive-candidate | origin: 2026-11-25-022427 -->

- **`graph.ingest` reaches a node through the label `_Ingested` and its uniqueness constraint; a match on `key`
  without a label is never written (2026-11-27, PR #150, merge `851896e`, MERGED; the twin of mercury-python #89,
  the engines' page mercury-composable #684).** A field report: a write slowed with the size of the graph. The ingest
  matched a relationship's ends, and checked them, by `key` alone; a database index belongs to a label, so the
  database read every node (the Python twin's measurement of the same statements on Neo4j 5: 180,000 nodes, 150
  relationships, 9.6 s, at the edge of the default 10 s deadline; 67 ms at 300 nodes). Now every ingested node
  carries `_Ingested` (`INGEST_LABEL`; a caller's label starts with a letter, so the name is reserved by the grammar)
  and `mercury_ingested_key` makes `(:_Ingested {key})` unique: 22 to 45 ms here whatever the size; a key names one
  node (a second label is a 400, where it was a silent second node); a concurrent `MERGE` of one key is safe. The
  first ingest of a process prepares the graph, each step its own transaction: is the constraint there, else label
  every node with a `key`, then create it - label first, since a merge through the label would not find an
  unlabelled node and would write it a second time. A 409 for a key on several nodes, a 503 without the privilege,
  a 408 for a labelling over the deadline, each naming its repair, each before anything is merged. `graph.schema`
  leaves the label out; two rows changed with their catalog files, byte-identical across the packs. A database that
  refuses Neo4j's constraint commands (Memgraph, inside a transaction) is labelled and matched, with one warning;
  its index is the installation's. **How to apply:** a statement that finds an ingested node names the label; a new
  graph tool that writes nodes with a `key` adds it; a schema change never shares a transaction with a write; a
  refusal names its repair; a change to the statements, the messages or the rows is made in both packs the same day.
  <!-- id: graph-ingest-label-and-constraint | created: 2026-11-27 | last_used: 2026-11-27 | uses: 1 | tier: archive-candidate | origin: 2026-11-27-205900 -->

- **The LLM helper's transcript store runs on a regular Redis with replicas and on a Redis Cluster, and follows a
  failover of either (the maintainer's rule for the family, 2026-12-18: "all redis client in the mercury repos
  (Java, Rust, Python and Node) should support both regular Redis with replicas for failover and Redis cluster for
  sharding").** The store is this pack's one Redis client. It takes the engines' three cluster keys under its
  prefix, the Python pack's names and messages: `cluster.detect: auto` asks the server at the first command
  (`INFO cluster`) and uses the `redis` package's cluster client for a cluster; any other value leaves the choice
  to `cluster.mode`; `cluster.nodes` names the seeds. A write that a read-only replica refuses - a role swap under
  an open connection - closes the client's connection and is sent once more, at most once a second. **How to
  apply:** every operation of the store stays one command or one script on one key, and never a command over two
  keys; a new write goes through `#write`, a read does not; the refusal has two forms for a script, `READONLY`
  from Redis 7 on and `-READONLY` inside `ERR Error running script` on an older server; a setting that is wrong
  still stops the start, so the client for one server is built at start and the question is asked at the first
  command; what every node's client needs - the sign-in, its one retry, the timeouts - goes into the cluster
  client's `defaults`; a cluster node's client never gives up and the topology is read again while it is tried,
  since a node's client that closed for good left a stopped master's shard unreachable after its replica was
  promoted; a scan over the keyspace runs on every primary; a change to the store's client is run on a cluster and
  on a primary with a replica in containers, with the client for one server forced onto a cluster node as the
  control, and across a failover in four forms - connections dropped, a role swap with the connection left open,
  a manual failover of a cluster shard, a cluster master stopped - and is made in both packs the same day; the
  `redis` package is at `^6.4.0` since 2026-12-18 (#174, merge `06502fe`) and version 6 is the one the helper is developed and run
  with, after versions 4 and 5 had not been run with the cluster client (the maintainer: update the
  dependencies and run the drives again). The
  engines' facts are `redis-clients-regular-and-cluster` (mercury-composable) and
  `redis-clients-regular-and-cluster-rust` (mercury), the Python pack's is `redis-store-both-topologies-python`;
  Shipped as #173 (merge `5214dd4`, MERGED 2026-12-18), the Python twin as mercury-python #119 (merge `4662bea`,
  the same minute). Relates [[llm-helper-app]], [[transcript-audit-store-nodejs]].
  <!-- id: redis-store-both-topologies-nodejs | created: 2026-12-18 | last_used: 2026-12-18 | uses: 2 | tier: active | origin: 2026-12-18-205141 -->

## Conventions

- Engine-mirrored configuration/logging/trace conventions (see the invariant above and
  `instructions.md`); GitHub flow with tests + a CHANGELOG entry per change
  (CONTRIBUTING.md).
  <!-- id: conv-github-flow-changelog | created: 2026-08-22 | last_used: 2026-12-18 | uses: 21 | tier: active | origin: 2026-08-22-171916 -->
- **Each example app lives in a folder of its own, with a README and its own `resources/` (Eric, 2026-10-01; PR #106).**
  `examples/demo-app/` (the minimal polyglot app: `hello.node`, `hello.declarative`, `hello.chain`, `hello.tokens`, the private
  `demo.suffix.helper` and `demo.health`) and `examples/llm-helper/`; run one as
  `node dist/src/cli.js examples/<app>/<file>.mjs` (the sample config is read from the `resources` folder next to the app file).
  The Python pack mirrors the layout (and keeps a `hello.sync.chain` that JavaScript has no need of). The demo and the helper
  share the default port 8087, so give one of them another with `-Drest.server.port` to run both. The demo stays provider-free and
  credential-free: no LLM code goes into it. **2026-11-03 (Eric):** the LLM helper graduates from an example to an extension,
  `extensions/llm-helper/` (the same folder shape), so `examples/` holds the demo app - lockstep with mercury-python #46.
  <!-- id: examples-one-folder-per-app | created: 2026-10-01 | last_used: 2026-11-25 | uses: 4 | tier: archive-candidate | origin: 2026-10-02-001255 -->

- **The `resources` folder is resolved next to the application file - the file `mercury-serve` is given, or the script Node ran
  - and the working directory is never searched (Eric's rule, 2026-10-14; PR #113 merge `f4132d4`).** The engines' classpath convention: the
  configuration travels with the application and does not depend on the launch directory. `AppConfig(path, argv, appDir)` resolves
  `resources/application.yml|yaml|properties` under `appDir`, defaulting to `mainScriptDir()` (`process.argv[1]`; `node -e` and a
  REPL have no script and load nothing); the CLI passes `path.dirname(appPath)`; `--config` names another file; the companion
  `app-log-context.yaml` lives in `resourcesDir`, the one folder beside an explicit file or next to the app; `source` is the
  absolute path found and the startup log reports `Configuration: <path>`. Found in the Python twin when a direct run started
  unconfigured during the Bedrock drive ([[llm-helper-app]]); pinned by subprocess tests that run from a decoy working directory.
  Lock-step with the Python pack (`__main__.__file__`, mercury-python #45 merge `a3c5a26`). Upgrade: a layout that kept `resources/` in the
  working directory with the app elsewhere passes `--config` or moves the folder.
  <!-- id: conv-resources-next-to-the-application-file | created: 2026-10-14 | last_used: 2026-12-06 | uses: 5 | tier: archive-candidate | origin: 2026-10-14-015422 -->

- **The previous Node.js port's releases v4.2.40 to v4.3.28 live here as tags and GitHub releases; their branches are gone
  (Eric, 2026-11-13).** Before the August 2026 repurposing this repository held the previous Node.js port, whose releases
  were cut as `release/*` branches; tags began at `v4.12.0`. Each branch tip now has an annotated tag `vX.Y.Z`, the tagger
  date the release commit's, and a GitHub release titled with the tag, its notes the version's CHANGELOG section after a
  line saying it was published retroactively, not marked latest: 12 tags and releases, 16 of each in all, `v4.12.21`
  still Latest. The 12 branches and `doc/2025-11-15` (unmerged generated docs, no longer required) were then deleted;
  GitHub keeps only `main` and `gh-pages`. Twins: mercury-composable `historical-releases-tags-and-pages`, mercury
  `historical-releases-tags-and-pages-rust`. **How to apply:** find a legacy release by its tag or release page, never a
  branch; a release published after the fact passes `--latest=false`.
  <!-- id: historical-releases-tags-and-pages-nodejs | created: 2026-11-13 | last_used: 2026-11-25 | uses: 2 | tier: archive-candidate | origin: 2026-11-13-025101 -->

- **The live interop gate is a release convention (Eric, 2026-11-25; the twin of the Python pack's
  `conv-release-interop-gate`, which closed its Blueprint thread `bp-publish-interop-gate` - this pack's closed at publication
  on 2026-09-01).** Every pack release is driven live against both engines before it is published - the Vision's success
  criterion met by practice, never tracked as a gap: 4.12.0 (progressive rendering across the wrappers), 4.12.15 (the
  four-runtime Dynatrace drive of 2026-09-22), 4.12.21 (the LLM helper certified through both engines), 4.12.30 (the agent
  loop's pack half driven live through both packs). **How to apply:** a release thread names the live drive and the report
  it left before the publication, and a release with no drive is not cut; the cadence and the supply-chain posture stay
  Eric's (design P5/D6).
  <!-- id: conv-release-interop-gate | created: 2026-11-25 | last_used: 2026-12-11 | uses: 3 | tier: active | origin: 2026-11-25-002457 -->

- **A finding kept on purpose says why on its line, and a code-quality round is re-scanned with the IDE's own analyzer
  (the maintainer's ruling in the round of 2026-11-29: "keep the NOSONAR comments with reasons").** The round of
  2026-11-16 left by-design findings unannotated, so they came back in the next scan beside what was new. Now a kept
  finding ends its line with `// NOSONAR - <reason>`: an `await` that is sequential by design
  (`// NOSONAR - sequential: one running total`), a JSON round trip that is the contract and not a clone, a binding a
  test hook replaces. **How to apply:**
  - Fix what can be fixed with the same behaviour first: a function over the complexity limit is split along its
    seams, every check in its order with its message; an expression whose time can grow with the square of its input
    becomes a scan, compared old against new on generated strings with a deliberately wrong variant as the control.
  - A marker goes only on the line the analyzer reports, and only where it does report: a marker without a finding
    under it is noise.
  - Re-scan with the analyzer bundled in SonarQube for IDE, run headless (the VS Code extension's
    `eslint-bridge/package/bin/server.cjs`, its project-analysis handler, the rules whose default profile is
    `Sonar way`). Register the rules for the language of the file: registered for JavaScript only, the run reports
    nothing on a `.ts` file. A clean result counts once the same run has reproduced the round's findings on the
    files as they were - that control found the JavaScript-only registration and a finding an extraction had
    introduced (S2301, a boolean selector parameter on an extracted writer).
  - A function moved to module level, or extracted from a closure, is checked for a name that meant the closure's
    binding where the code stood.
  The 12 `await` rows in files that round did not touch all carry their reason: the three of `src/server.ts` since
  #152; the nine of `src/actuator.ts`, `src/bus.ts`, the MCP binding and the demo app, and one more in
  `src/otel/export.ts`, since #153. No marker in the sources is without a reason. The Python pack holds the twin
  of this rule.
  <!-- id: conv-kept-finding-says-why-and-rescan | created: 2026-11-30 | last_used: 2026-12-16 | uses: 5 | tier: active | origin: 2026-11-30-025548 -->

- **A value is read by one rule in both packs and a wrong one is refused by name; a text someone else controls never
  decides how long a tool runs (the loose-ends round, 2026-11-30; PR #153, merge `6c4c5a6`; the Python twin is
  mercury-python #92).** Two principles, each with the Python pack as its other half.
  **One rule.** A whole number is a JSON number with a whole value, or the digits 0 to 9 as text, at most
  9007199254740991, the 24 white-space characters both runtimes' trim take ignored around it and none inside. A
  duration is a number and an optional unit (`ms`, `s`, `m`, `h`, `d` in the host and in ask-person; seconds with
  `s`, `m`, `h`, `d` in the LLM helper). A switch is the boolean, or the text `true` or `false` in any letter case;
  no value is the default, and any other value (`yes`, `on`, `1`) is refused by the key's name. A timer holds at
  most 2147483647 ms - a setting above it is refused, a caller's `x-ttl` above it is held to it - and a port is 1
  to 65535. A time needs `Z` or an offset and an upper-case `T`. A URL of the agent tools is read, written and
  resolved by the tools' own code, in one form, 8192 characters at most. A setting is read when the application
  starts and stops the start by its key's name - it is never read as a default or as off - and the keys of a
  feature that is off are not read. An argument of an agent tool is typed as its catalog row types it (`"5"` is
  a 400); a field of the LLM helper and of ask-person takes digits as text, as their documents say. A whole
  number above 2^53-1 that the pack must keep - in a YAML file, in a row of the question record - is a `BigInt`,
  written with `JSON.rawJSON`. The readers: `wholeNumber`, `durationMs`, `switchValue`, `timerMs` and
  `propertyText` in `src/config.ts`, and each extension's own.
  **A bound.** A model's regular expression, a site's `robots.txt` and a page's link are texts someone else
  writes. Each is matched in a time bounded by its length and the subject's - a glob and a host pattern
  (`matchRun`), a `robots.txt` rule (`inOrder`), a literal search (`holdsLong` above 64 units, since the
  runtime's `includes` took 11 seconds for a literal of 40,001 units on a line of 2,000,000) - or it runs
  outside the host and is ended at a bound: a search by regular expression runs in a worker thread and ends at
  `tools.file.search.timeout.ms` with a 408. A walk looks at 20,000 entries at most and says `truncated`.
  **How to apply:** a new setting or field goes through the module's reader, never `Number()`, `parseInt`,
  `Date.parse` or `new URL`; a new reading is first a case in the shared vectors, then code in both packs, with
  the same message; the pair is checked from the outside - generated inputs through both packs, and against a
  reference written without either pack's code where there is a standard. For a new tool input, ask who writes
  the text and what bounds the work, and time the worst case: the rule's length times the subject's is the shape
  to look for (a `robots.txt` reader written in this round took 3 seconds a question, on the event loop, before
  it was replaced). **A test of a refusal picks a case that a count decides, never a depth of nesting or a
  clock.** #153's first CI run failed on a test that expected 30,000 nested groups to be refused: the
  development machine's compiler overflows the worker's stack there, and CI's Linux runner, on the same Node
  version, compiles the expression. The case is now 40,000 lookaheads, more registers than the runtime has.
  Before trusting a case that is a size, run it with the worker's `resourceLimits.stackSizeMb` at 1 and at 64:
  an outcome that changes is the platform's, not the pack's. A clean local run is one platform.
  <!-- id: conv-one-rule-and-a-bound | created: 2026-11-30 | last_used: 2026-12-16 | uses: 5 | tier: active | origin: 2026-11-30-083717 -->

- **Every YAML file is read by YAML 1.2.2 - the core schema - and written to it (the maintainer's rulings of
  2026-11-29; PR #153, merge `6c4c5a6`; the engine's fact is mercury-composable's `conv-yaml-1-2-2`).** The
  rulings: `yes`/`no` as a boolean need no support in the packs, "because yes/no as boolean is not documented as
  supported. It is just the Java YAML reader being more relaxed"; and, after reading both specifications, "In
  YAML 1.2, it drops some 1.1 quirks to make it compatible with JSON. Therefore, it makes sense to adhere to
  newer specs v1.2.2". The `yaml` library reads YAML 1.2 by default. `readYaml` in `src/config.ts` asks for its
  core schema with the merge key and the library's further tags switched off (`schema: 'core'`, `merge: false`,
  `resolveKnownTags: false`) and brings the pack's own rows for an integer and a float, for exactness: the
  library reads an integer through `parseInt`, which rounds above 2^53-1, and gives a float as a number, which
  loses `1.0`. So `true` and `false` in three letter cases are the booleans, and `yes`, `no`, `on` and `off` are
  text - the reading #152 gave `rest.yaml` is gone; `010` is 10 and `0o10` is 8; `16_000`, `1:30` and `0b101`
  are text; an unquoted date is text; `<<` is an ordinary key; a tag outside the core schema fails the load; an
  integer above 2^53-1 is a `BigInt`, and `1.0` reads `1.0`. Kept from the Java engine's `ConfigReader`, outside
  YAML 1.2.2: a tab is read as two spaces, the last of two equal keys wins, and a key whose references leave it
  empty takes its default. `test/vectors/config-vectors.json`, shared with the Python pack, pins the reader.
  Against a reference of the core schema 239 probes agree, and 6 of 126,316 generated scalars differ, all an
  anchor name that ends in a colon, which the library refuses. **How to apply:** a YAML file is read through
  `readYaml`, never the library's `parse` directly; a guide, an example or a fixture writes `true`/`false`, a
  plain decimal without a leading zero (the Java engine reads `010` as 8, the Rust engine as text) and quotes
  around text that could be read as something else; a switch written `yes` stops the start by name, by
  [[conv-one-rule-and-a-bound]]; *Write YAML 1.2.2, and none of the additional syntax of YAML 1.1* in the
  configuration reference is the page to point to. "The Java engine does it" binds this pack where a guide or a
  shipped file states the behaviour, never where it is the leniency of the engine's library.
  <!-- id: conv-yaml-1-2-2-nodejs | created: 2026-11-30 | last_used: 2026-12-07 | uses: 3 | tier: archive-candidate | origin: 2026-11-30-083717 -->

- **The pack writes its own log lines by the engines' rules for credentials and personal data, and the masks are
  a best effort (RFC-0019 in mercury-composable, work package 8; the maintainer: "please proceed with WP8 for the
  language packs"; built 2026-12-06 and merged the same day, #160 and #161 - [[log-credential-hardening-nodejs]]).**
  The stance is the maintainer's: a credential in a function's input or in the configuration is not the issue,
  one in the application log is. The rules: the trace path at a `rest.yaml` entry is the method and the path,
  never the query string; a URL in a line, an annotation or a refusal goes through `maskUrl()` (`log.ts`,
  public, `test/vectors/mask-url-vectors.json` byte for byte the engines'); an endpoint that holds a user id
  and a password is refused by a text that does not repeat it - `PostOffice` with a 400 before anything is
  sent, the OpenTelemetry forwarder when it starts - because this runtime's `fetch` refuses such a URL by a
  text that holds it; the trace record is written whatever the level says, through the writer
  (`TRACE_RECORD_LOGGER`). What the pack does not mask is declared in *What the log holds, and what the pack
  masks* of the configuration, logging and actuators guide. For the lines of an application there is the
  elective `extensions/log-masking` (`install()`, a rule file in `resources`), on the pack's hook
  `setLogWriter()`; its rules are held by `test/vectors/log-masking-vectors.json`, the engines' file.
  **How to apply:** a new line that writes a URL passes it through `maskUrl()`, and a new refusal names the
  key and not the value; a credential for a peer travels in a request header; no refusal is added for a URL
  of a protocol that carries no user id and password in it - the maintainer's ruling of 2026-12-06 for OTLP
  and MCP, so the `url` of an MCP server has none; the text of an error that
  `fetch` throws for a configured URL is never written as it is; a new line is checked against the page's
  table and list, and a value that is written as it is gets declared there; no page and no entry says
  "guaranteed"; a test credential is a placeholder word; a change to the URL rule or to the masking rules is
  first a case in the shared vector file, in the four repositories.
  **Accepted as ADR-0040 on 2026-12-06** (mercury-composable #723), after a live drive of the four runtimes.
  **Extended 2026-12-07 (the maintainer's rulings, quoted in [[log-credential-hardening-nodejs]]; merged as
  pull request #164, merge `2dc6c77`):** a URL
  setting that this framework reads is refused when it holds a user id and a password, as an Event-over-HTTP
  target is - `ask.reply.url` and the `entry` of a graph in `ask.graphs` stop the start - and the credential
  for an engine's entry is an access token in the entry's `headers`. The line for a failure that no caller
  waits for writes a map or a list as a JSON string, never `[object Object]`. **How to apply (added):** a URL
  setting of the pack or of an extension gets the refusal, by a text that names the key and never the URL,
  and where the peer may need a credential it gets a `headers` map that no line and no health answer writes;
  a rule for such a setting is the same text in both packs, and a request it shapes is a case of the shared
  vector file; a value that goes into a line through a template is a text, or is made one on purpose.
  <!-- id: log-lines-by-the-engines-rules | created: 2026-12-06 | last_used: 2026-12-16 | uses: 6 | tier: active | origin: 2026-12-06-161509 -->

## Open Threads

> Open Threads live **one per file** in `memory/open-threads/` (`thread-<id>.md`;
> filename = the thread's fact id) so concurrent thread work never merge-conflicts
> (v4.39.0). List that directory to see them; unchecked `- [ ]` threads are the live
> workstreams and never decay. Mark a completed thread `- [x]` in its file and leave
> it — the review sweeps it to the archive once older than `archive_window` sessions.
> Don't archive by hand. See `.agent/schema.md`.


## User Preferences

(none recorded yet — record ONLY what the user explicitly states; never infer)

## Team / Members

(none recorded yet)
