- [ ] **(blueprint) Health checks for the LLM helper's two stores: the Node.js twin of mercury-python #111 (issue
  #107 there, a contributor's proposal; the maintainer, 2026-12-10: "then proceed with node twin.").**
  `llm.health` connects to no store, so a transcript store or an audit store that refused the helper's sign-in
  left `/health` at `UP`.
  - **The maintainer's rule (2026-12-10):** "a health check for a data store should use the lightest mean to test
    if the database is available. If authentication is required, it should use the given access token or
    credentials from the environment variables."
  - **BUILT 2026-12-10 as PR #166, MERGED the same day (merge `f3973da`); the vector file's Python half is
    mercury-python #112 (merge `fe826f2`), merged the same minute:**
    `llm.transcript.health` (`PING`) and `llm.audit.health` (`SELECT 1`), each one round trip through the store's
    own client and pool, so with the store's sign-in and no credential or connection of its own; both always
    registered, a store that is not configured answering "not in use"; a 503 that names a failure by the name of
    the error's class with the database's SQLSTATE or the system's error code, the driver's first line in the
    log, one line for each kind of failure since the store last answered; a deadline of its own,
    `llm.transcript.health.timeout.ms` (1000); one probe in flight per store, never cancelled at the deadline;
    both listed under `optional.health.dependencies` in the shipped `application.yml`. The Redis client's own
    line for an error is written once for each kind until the client has connected again.
  - **Proof:** `test/vectors/llm-health-vectors.json`, the same file in the Python pack (17 cases, 11 values of
    the deadline's key at start), every case passing in both packs; `test/llm-health.test.mjs` beside it; and a
    live drive against a Redis and a PostgreSQL in containers - stalled, stopped, both down, refusing the
    sign-in and accepting it again without a restart, a mandatory check with `/livenessprobe`, ten checks at
    once (one `PING` reached the store), the shipped configuration. The maintainer's local scan of the branch
    came back green.
  - **Set without a ruling, each can change before the merge:** what the Python thread lists (both checks
    optional in the shipped file, the route names, one key for both deadlines, no cache, the probe left to end,
    the reply by type alone), and three of this pack's own: a system error's code in the reply
    (`Error code=ECONNREFUSED`), because this runtime's drivers raise a plain `Error` for a refused and for a
    reset connection alike; the Redis client's line once for each kind of error; and no share of the deadline
    for the pool, since `pg` has no wait of its own for one request.
  - **What the drive taught:** a Redis that is gone answers at once (`ClientOfflineError`, the client queues
    nothing while offline) and a refused sign-in ends within the deadline (`ReconnectStrategyError`, after four
    attempts), where the Python client retries for seconds; a refused PostgreSQL sign-in is
    `DatabaseError sqlstate=28P01` and a stopped one `Error code=ECONNREFUSED`; `/health` with both stores down
    answers in about a second; an offline Redis client reported four errors for every probe, sixteen lines in
    the log for four probes.
  - **Next:** the maintainer's rulings on the points set without one; the audit's lag, as the Python thread has
    it, with a case in the shared file.
  → serves: vision-mercury-nodejs
  <!-- id: bp-llm-store-health-nodejs | created: 2026-12-10 | last_used: 2026-12-10 | uses: 1 | tier: working | origin: 2026-12-10-191105 -->
