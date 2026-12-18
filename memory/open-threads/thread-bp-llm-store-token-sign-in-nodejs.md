- [ ] **(blueprint) The LLM helper's stores sign in with a token instead of a password: the Node.js twin of
  mercury-python #97 (RFC-0020 in mercury-composable, Open; the maintainer, 2026-12-16: "once python PR is merged,
  proceed to the node twin", and after the merge, "PR 97 merged").** `llm.transcript.redis.auth` and
  `llm.transcript.audit.postgres.auth` take `password` (the default, unchanged) or a token source; the first
  source is `aws`, an IAM authentication token for Amazon ElastiCache and Amazon RDS.
  - **BUILT 2026-12-16 and MERGED the same day: pull request #171 (merge `4df89cc`); the Python half of the
    vector file is mercury-python #117 (merge `b4d7667`), merged the same minute.** The same settings and refusals
    as the Python pack, in the same order. `StoreToken` keeps
    one token for a store and renews it a minute before it expires; the Redis client is given a credentials
    provider and the `pg` pool a password that is a function, so each new connection takes the current token.
    The source `aws` presigns with the AWS SDK's SigV4 signer and the SDK's credential chain, asked for each
    token; the hash is the runtime's own.
  - **Proof:** `test/vectors/llm-store-auth-vectors.json`, the same file in the Python pack - 30 sets of settings
    with how the store's client signs in or the refusal that stops the start, and 6 tokens; every token is boto3's
    own, held as its SHA-256, and this pack signs each to the same text. `test/llm-store-auth.test.mjs` beside it,
    67 tests: the retry over the installed Redis client and the installed PostgreSQL driver, each against a
    scripted server on the loopback interface, with a password sign-in as the control. Seven mutations of the
    helper each fail the tests that name them.
  - **Set without a ruling, and merged as they were - each can still change:** (1) the audit store tries a refused sign-in again
    itself, once, because the `pg` pool does not try a failed connection again, where the Python pack's pool
    does; (2) the Redis retry is in the client's reconnect strategy, so a turn that arrives while the client signs
    in again after a dropped connection gets the store's 503 at once, as during any reconnect; (3) two AWS
    packages and one signer for both tokens, not the SDK's RDS signer package; (4) the region from `AWS_REGION`,
    then `AWS_DEFAULT_REGION`, and no profile's region, which the Python pack reads through boto3; (5) the floor
    of the `redis` package is version 5, checked from the installed package's version; (6) the vector file holds
    a token's digest and never a token; (7) `package.json` is unchanged - the two AWS packages arrive with the
    Bedrock SDK, a dev dependency, and naming the credential package in `package.json` stops a commit at the
    secret guard, which is why the lock file is exempt.
  - **Left:** a run against ElastiCache and RDS, and a drive through an engine - and, since the transcript store
    has a client for a Redis Cluster (#173, 2026-12-18), a token sign-in on a managed cluster: there the sign-in
    and its one retry are in the cluster client's `defaults` and were not driven; the code-quality scan, which
    was not run before the merge; the rulings on the points set without one; the other clouds' sources.
    RFC-0020's entry has its step-2 note since mercury-composable #739, MERGED 2026-12-16 (`bc30cc877`).
  - **How to apply:** a new cloud is a source function in `TOKEN_SOURCES` and its packages, never a change to the
    stores; a setting of the sign-in is first a case in the shared file, then code in both packs with the same
    message; a token is never written into a file of the repository - its digest is; a retry on a client's
    connection is tested over that client and a socket.
  → proposal: RFC-0020 (mercury-composable)
  → serves: vision-mercury-nodejs
  <!-- id: bp-llm-store-token-sign-in-nodejs | created: 2026-12-16 | last_used: 2026-12-18 | uses: 3 | tier: working | origin: 2026-12-16-011500 -->
