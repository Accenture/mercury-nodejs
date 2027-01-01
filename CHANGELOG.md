# Changelog

## Unreleased

### Added

1. **The LLM helper's stores sign in with a token instead of a password - the twin of the Python pack's
   (RFC-0020 in mercury-composable).** `llm.transcript.redis.auth` and `llm.transcript.audit.postgres.auth` take
   `password` (the default, as before) or a token source: each new connection then signs in as the store's user
   with a short-lived token made from the identity the deployment already gives the process, so nothing is stored
   or rotated. The stores know only a user and a token, renewed a minute before it expires; a source is a function
   in `TOKEN_SOURCES`, so another cloud's joins without a change to them. The first source is `aws`: an IAM
   authentication token presigned in the process from the AWS credential chain, which Amazon ElastiCache and
   Amazon RDS for PostgreSQL accept for 15 minutes (`llm.transcript.redis.aws.cache` names the replication group;
   `@aws-sdk/credential-providers` and `@smithy/signature-v4` sign it). A token is signed for the region its store
   runs in: the store's own `aws.region` key, else `llm.aws.region`, else `AWS_REGION` or `AWS_DEFAULT_REGION`. A
   missing user, a password beside the token, no TLS, a Redis client older than version 5, or what the source needs
   stops the start by name. A sign-in that a store refuses is tried once more after a second with a new token: for
   Redis in the client's reconnect strategy, and for PostgreSQL in the audit store, since the `pg` pool does not
   try a failed connection again. `test/vectors/llm-store-auth-vectors.json`, the same file in the Python pack,
   holds what both packs say - how each store signs in for 30 sets of settings, every refusal, and six tokens that
   both packs sign to the same text - and `test/llm-store-auth.test.mjs` runs the retry over the installed Redis
   client and PostgreSQL driver against scripted servers.
2. **The LLM helper's transcript store runs on a Redis Cluster, and follows a failover of a regular Redis that
   swaps the roles - the twin of the Python pack's.** The maintainer's rule for the family: every Redis client
   supports a regular Redis with replicas for failover and a Redis Cluster for sharding. The store's client was
   the `redis` package's for one server: pointed at a master of a Redis Cluster, 208 of 322 steps of the store
   failed with `MOVED` and the audit's sweep saw 14 of 40 records. The store now takes the engines' three cluster
   keys under its own prefix. `llm.transcript.redis.cluster.detect: auto`, the default, asks the server which one
   it is at the first command (`INFO cluster`) and uses the package's cluster client for a cluster; any other
   value asks nothing and leaves the choice to `llm.transcript.redis.cluster.mode`;
   `llm.transcript.redis.cluster.nodes` names the seeds. Every operation of the store is one command or one
   script on one key, so the record, its key and the scripts are unchanged and a mixed fleet is unaffected; the
   audit's sweep scans every primary. The token sign-in and its one retry apply to every node of a cluster. A
   node of a cluster that cannot be reached keeps being tried, and while it is the client reads the topology
   again every second: with the reconnect strategy of the client for one server, which gives up after three
   tries, a stopped master's shard was never found at its promoted replica. **A failover:** where the old
   primary of a regular Redis stays up as a replica and the connection to it stays open, every write was refused
   with `READONLY` for as long as the application ran - 36 of 36 writes after the swap, and no conversation
   could continue. The store now closes its connection on that reply and sends the refused write once more,
   which the address leads to the new primary; the server refused it before running it, so it is not applied
   twice. The refusal is read in the two forms a server gives a script: `READONLY` from Redis 7 on, and inside
   `ERR Error running script` on an older server. Until the address has moved the write is a
   `503 transcript store unreachable - …`, and the connection is opened again at most once a second. Run on
   Redis 7.4.12 in containers, a cluster of three masters with a replica each and a primary with a replica
   behind a relay that plays a managed primary endpoint: the store's 322 steps on the primary and on a cluster
   node, detected and with seeds; the loop contract's 64 cases on both, where the released test does not finish
   on the cluster; a role swap with the connection left open (44 of 44 writes accepted, every conversation
   continued); a manual failover of a cluster shard (no failed write); a cluster master stopped (eleven writes
   to its shard failed in the 5.6 seconds until its replica was promoted, and every conversation continued,
   where 19 of 40 did with the node given up); connections dropped at a failover (one write failed while the
   client was offline, as before: no command is queued). `test/llm-store-topology.test.mjs` pins the choice of
   the client, its settings, the seeds, the sign-in on a cluster, the node that keeps being tried, the sweep
   over the primaries and the rule, with stand-ins for the server; five of its tests fail with the refusal not
   read. Run with version 6.3.1 of the `redis` package and, after its update (Changed 2), with 6.4.0.
   **Upgrade note - READ:** with the default `cluster.detect: auto` the store sends one `INFO cluster` at its
   first command. A Redis ACL user that may not run `INFO` gets one WARN line and the client for one server, as
   before; set `llm.transcript.redis.cluster.detect: off` to ask nothing. An installation whose `host` names a
   Redis Cluster now gets the cluster client, which is the purpose. A cluster is database 0:
   `llm.transcript.redis.database` is not applied to it.
3. **`extensions/minimalist-kafka`, Kafka for an application on the pack - the twin of the Python pack's.** An
   application subscribes to topics and publishes to them as an engine application does (RFC-0022 in the
   mercury-composable repository; the twin of the engines' Minimalist Kafka). It is opt-in:
   `npm install @platformatic/kafka`, copy `minimalist-kafka.mjs` next to the application file and
   import it.
   **Inbound:** `yaml.kafka.flow.adapter` names a `kafka-flow-adapter.yaml` in the engines' grammar. A pack runs no
   flows, so a binding names its function through the routing rules (`flows: ['default -> task://inbox.intake']`,
   or rules on a header or on a key of the decoded body, with an exact, a wildcard or a `regex:` matcher). The
   function receives the dataset an engine's flow receives - `header`, `metadata`, `body` - and the offset is
   committed after it returns, so delivery is at least once. Version 1 serves `topic`, `group`,
   `serializer: 'json'`, `ttl`, the rules and `dlq-topic`, with the engines' retry keys
   (`kafka.flow.max.retries`, `kafka.flow.retry.backoff.ms`, `kafka.dlq.timeout.ms`): a failure is retried, then
   written to the dead-letter topic with `dlq.origin.topic` and `dlq.error`, and without one the record is dropped
   with a `DATA LOSS` line. A record's `traceparent` continues its trace and its `cid` is the business
   correlation id of the call.
   **Outbound:** `simple.kafka.notification` publishes an event to the topic of its `topic` header - the other
   headers as Kafka headers, the body as bytes or as JSON - and answers when the broker has acknowledged the
   record. **Health:** `kafka.health`, one Metadata request.
   **The client** is `@platformatic/kafka`, which is written in JavaScript: an application that adopts the
   extension downloads no native library and builds none, and the client needs Node.js 22.22 or later. The client
   family of the Rust engine and of the Python pack is a native library, and its package for Node.js is unpacked
   by an installer whose archive library has findings that `npm audit` reports, with no fixed version that the
   installer works with; this pack therefore takes another client, and with it `npm audit` reports nothing.
   The templates `kafka-consumer.properties` and `kafka-producer.properties` keep Kafka's property names. This
   client has options of its own, so the extension gives it the keys that the guide lists, each as the client's
   option - the servers, TLS with PEM files, SASL with `PLAIN` and the two `SCRAM` mechanisms, the waits, the
   group protocol and its session, where a group begins, what a fetch reads, `acks`, idempotence, compression,
   the batches and `delivery.timeout.ms` - and **a key that it does not serve stops the start by its name**, as
   does a value that cannot be read. The keys that only a Java client has are left out with a line each, and
   `group.protocol=auto` starts with the consumer protocol of KIP-848 and falls back to `classic` once when the
   broker refuses it.
   **Refused by name when the application starts:** a `flow` binding and a `flow://` target, a `topic-pattern`,
   partition pinning, auto-commit, a poll batch size, the Schema Registry and the header-name keys.
   `test/vectors/minimalist-kafka-vectors.json` is the Python pack's file, byte for byte, with its digest pinned
   in both packs' tests: its 207 cases - 67 adapter files with every refusal, the routing rules, the dataset, the
   publish, the client's settings and the outcome of a delivery - pass here without a change to the file.
   The health probe reads how the cluster is reached from the template - the servers, the client's name, the
   keys that begin with `security.`, `sasl.` and `ssl.`, and `enable.ssl.certificate.verification`. The last
   was found missing here, in the packs' filter: a template that switched the verification of the server's
   certificate off would have had consumers that reach the cluster and a health check that reports it as down.
   The 207th case holds it in both packs.
   **Run against a local broker,** as an application process with the extension copied next to its file: a
   publish through the function, the record back through a binding with its trace and correlation id, a refused
   record on the dead-letter topic and read from there by a second binding, an application that starts before
   its broker, a broker that goes away and comes back without what it knew, a broker without the consumer
   protocol, and a clean stop on SIGTERM. Facts about the client, each read from a run and not from its
   stand-in, decided the code. The client takes a partition number modulo the topic's partitions, a
   partitioner's and one that a record names (9 of 3 became 0): the extension hands over the hash of a key as
   it is, which gave twelve keys the partitions that a Java client's hash gives them, and refuses a `partition`
   that the topic does not have. An idempotent producer's send to a cluster that does not answer, or to a topic
   that is not there, does not end: a publish first asks for the topic's partitions - status 503 with the
   reason when the cluster does not answer, in three seconds when the port refuses - and every send has
   `delivery.timeout.ms` as its deadline. The deadline ends the wait and not the record, which was written when
   the broker came back. The client's close ends the sends that are on their way as failures, 200 of 200: the
   producer's close waits for them first, ten seconds at most. A consumer that was used again after its broker
   had come back without its groups failed without an end: a binding has a new consumer each time it joins.
   A topic that is not there fails the join after three seconds, under either group protocol: the binding asks
   for its topic by one request, says once that it is not there, and asks again every second. The client
   heartbeats beside the function: a function that took 14 seconds, under a session of 6 seconds and a
   rebalance timeout of 8, kept its partition and committed. And the client accepts an option that it does not
   know, which is why the extension reads every key itself.
   A cluster that cannot be reached is found out with every attempt, so a line of one kind is written once in
   30 seconds with a count: an application with two bindings wrote four lines about them in 32 seconds
   without a broker. Forty consumers and forty producers that reached no broker left no open handle behind.
   **The differences from the Python pack** follow from the client: a template's keys are the ones that are
   served, a publish asks for the topic's partitions first where the Python pack's client queues the record,
   `max.poll.interval.ms` is the group's rebalance timeout and no limit on a function's time, every line about
   the client is the extension's, and a whole number past 2^53 - 1 in a decoded body is a `BigInt`.
   **Not run:** SASL and TLS against a secured cluster - their keys are tested as the options that the client
   is given - and the `snappy` and `lz4` codecs, which the local broker does not carry; `gzip` and `zstd` were.
   **Declared:** `OAUTHBEARER` and `GSSAPI` are not served.
   The page is [Minimalist Kafka](docs/guides/minimalist-kafka.md).
4. **`extensions/inbox-dashboard`, the Inbox dashboard's backend - the twin of the Python pack's.** A gateway of the
   ask-a-person protocol (RFC-0022 in the mercury-composable repository, sections 10 and 12): a standalone
   application that keeps the record of every question, answer and notification an engine publishes, sends a
   signed-in person's answer to the question's resume link, and keeps the comments people leave on a question.
   The routes, the schema and the statements are the Python pack's, so instances of both packs share one database
   and one consumer group. It is built beside `extensions/agent-question`, which stays until the protocol's
   retirement step, and it is the backend alone: the page that calls it is a later step.
   **Intake:** the Kafka flow adapter binds the question topic and the notify topic to `inbox.intake` under the
   consumer group `inbox-dashboard`. A message is read by the protocol's rule for a consumer, with the engines'
   reasons word for word: the 14 `consume` cases of the engines' contract file, copied byte for byte as
   `test/vectors/ask-person-protocol-vectors.json`, pass. Every message is a row: a message whose id the inbox
   holds changes nothing, an answer may arrive before its question, and of two answers the earlier one stands
   whichever arrives first.
   **States:** a question is `open`, then `pending` once a person submits an answer here, and `answered` only
   when its answer message arrives from the notify topic; `expired` once its expiry has passed while it was open.
   A reply that the engine does not accept returns the question to `open` with the engine's reason, and a
   question that stays pending past `inbox.pending.timeout` is open again.
   **The token:** a question's `resume` object stays in the row while the question is open or pending and leaves
   it when the wait is over. No call of the API returns it, and no log line holds the token, the link, a
   person's name or a comment's text. A reply follows no redirect. It is sent with the runtime's own HTTP client
   and not with `fetch`, which refuses a port of the Fetch standard's blocked list whatever listens there: an
   engine may listen on one.
   **The API** is `resources/rest.yaml` under `/api/inbox/`: the page's configuration, a page of messages with
   filters and a text search, the replay of every change after a cursor, one message with its answer, comments
   and notifications, the stream of changes, the answer, a comment that may ask another person to follow up,
   and the transcripts of a case. The stream's first event is `ready` with its cursor, and without a cursor it
   starts at the present: the inbox is a record that keeps growing, so the list reads what it holds.
   **Who is at the page** is decided by one function, `inbox.identity`, as the authentication function of the
   entries and when each function asks it for itself - an engine that relays a call does not pass this
   application's `rest.yaml`, so no function reads the request's session map. A field installation registers its
   own function under that route. The sample is `inbox.auth`: `none` for development, or `oauth2`, an access
   token validated against the issuer's published keys (`npm install jose`).
   **The store** is PostgreSQL (`schema/postgres.sql`, the Python pack's file byte for byte, in the database of
   the transcript audit tables; `npm install pg`) or memory. Every write takes one advisory lock for its
   transaction, so the change sequence is in the order of the commits. The rows and the comments after a cursor
   are read as of one instant, in one transaction that begins with a repeatable-read snapshot: read on two
   snapshots, a comment written between the two statements could be told while the row written before it was
   not, and a reader that went on from the comment's sequence would never be told that row. The dashboard deletes
   nothing; `schema/purge.sql` is the purge an installation schedules. `inbox.health` reads the store, so
   `/health` answers DOWN when the database cannot be read. The store is open before the Kafka extension starts
   its consumers: the application registers its own start-up hook before it imports the extension.
   **Shared with the Python pack:** `test/vectors/inbox-dashboard-vectors.json`, the same file byte for byte,
   holds the pure half in 498 cases, and `test/inbox-dashboard.test.mjs` runs each as a test of its own.
   **Run** on PostgreSQL 17 in a container and the Java repository's Kafka helper: the store's 18 state cases
   and its page case, 24 questions with their answers written at the same moment, and a comment written between
   the two statements of a read; the application as a process through the Python twin's drive, unchanged - a
   question, a comment that assigns it, an answer accepted, refused and unanswered, the expiry, a redelivery, an
   answer before its question, the replay, the search, three dead letters and the stream; an instance of each
   pack on one database in one consumer group, where a change written through one was told on the other's
   stream after about a second, the poll; and a database that stops answering. 26 changes of one line of the
   module each fail a test, the four that only a database shows among them.
   **What differs from the Python twin:** the data of a stream's event is JSON without white space; a failure of
   the store is named by the error's class with its SQLSTATE or its system code, and with the driver's fixed
   text for the driver's own failures, which are a plain `Error`; and a write that waits longer than
   `inbox.postgres.timeout.ms` is given up, so a question that arrived while the database did not answer was a
   dead letter after about 26 seconds and was not in the inbox afterwards, where the Python twin's waiting
   write completed. Publishing a dead letter to its topic again is safe in both.
   **Not run:** the `oauth2` mode against an identity provider - its tests sign their own tokens and serve their
   own keys - and TLS to the database.

5. **The Inbox dashboard publishes its comments and keeps those of every gateway - the twin of the Python pack's (step
   8 of the build of ADR-0043 in the mercury-composable repository, the dashboard's half; schema version 2).** A
   comment is the protocol's fourth message (section 9.7 of the design record): a note on a question, by a person or
   an agent, which may ask somebody to follow up. In version 1 a comment stayed in the dashboard where it was written.
   **Intake:** `inbox.intake` accepts a `comment` of `ask-person/1` from the notify topic and keeps it once, under its
   message's id, with who wrote it, of which kind and through which gateway (`by`), its time as its gateway wrote it,
   and whoever it asks to follow up. A comment may arrive before its question. One without its question, its text or
   its writer is refused, with the engines' reasons word for word: `test/vectors/ask-person-protocol-vectors.json` is
   the engines' contract file of 109 cases, byte for byte.
   **The comment call:** `POST /api/inbox/messages/{id}/comments` turns a person's comment into a comment message,
   publishes it to the notify topic through `simple.kafka.notification` - the record headers `type`, `spec` and
   `graph_id`, no key - and keeps it then, so the comment that comes back from the topic changes nothing. A broker
   that does not take it within 10 seconds is a 503, `the comment could not be published`, and nothing is kept.
   **Follow-up:** `refer_to` is a name, or `human` or `ai` for a hand-over that names nobody, and it sets the
   question's `assigned_to`. A question is assigned to whoever the latest comment that asks for a follow-up names, by
   the comment's time and then its message's id, whatever the order in which the comments and the question arrive.
   **The store:** `schema/postgres.sql` is version 2, the Python pack's file byte for byte. `inbox_comment` gains
   `message_id`, `kind`, `via` and `received_at`, and a unique index on the message's id. Applied to a database of
   version 1 the file adds the columns and marks the comments it finds as a person's, written here; every statement is
   safe to repeat. The store does not open on an earlier version, and its refusal names the file. A comment's write
   looks for its message's id first, inside the write's advisory lock, and inserts then. The writer's role reads
   `inbox_schema` when the dashboard starts, and the file's role comments grant it. `schema/purge.sql` gains a third
   statement: a comment whose question the inbox does not hold goes once the inbox has held it for the retention.
   **Configuration:** `inbox.comment.topic` (`notify-person`) names the topic a comment is published to. Without an
   adapter file a comment is kept and not published, and the boot says so.
   `test/vectors/inbox-dashboard-vectors.json` is version 2, 536 cases, the Python pack's file byte for byte: 21
   intake cases of a comment; 12 new state cases - a comment delivered twice, one that comes back from the topic, one
   before its question, a question that arrives answered or expired, and two comments that ask for a follow-up in
   either order of arrival and at one instant; and 4 cases of the message a comment is published as. The port passed
   the file on its first run.
   **Run on a live PostgreSQL:** a database of version 1 was refused by name, and one without the schema by the
   failure's code; on version 2 every state case ran step by step; 24 comments, each written twice at the same moment,
   were kept once each in each of 3 runs, and failed on the unique index in each of 3 runs with the lock taken out of
   the comment's write. The released dashboard on a version 2 database was run with the Python pack's store, whose
   statements are these.
   **Run as a process** on a local broker with the Java engine's Playground example and the Java Simple inbox, the
   topics created first: a hand-over written into the question's file became a comment here - by `autopilot`, `ai`,
   through `simple-inbox` - and assigned the question to `human`; a comment written here became a line of the file;
   each gateway held each comment once, and after 40 seconds the notify topic held the two comments and no other; an
   answered question took a further comment; 20 of 20 checks held. With the broker stopped, the call answered 503
   after 10 seconds and nothing was kept. The dashboard's log held no token, no comment's text and no name.
   **Upgrade:** apply `schema/postgres.sql`, then replace the instances. Until the last instance of version 1 is gone,
   a comment that it takes from the topic is ignored and not kept, and a comment written through it is not published.
   The dashboard's Kafka principal needs the right to write to the notify topic.
   **To know:** a comment is published and then kept, so a store that fails after the broker took the comment answers
   503, and the comment is kept when it arrives from the topic; a person who sends it again writes a second comment.
   Who commented is a statement of the gateway that published the comment.
   **Not run:** the `oauth2` mode; a broker with TLS or SASL; a record that the Kafka client delivers after the 10
   seconds; and dashboards of both packs at once.

### Changed

1. **Tests and one README example write out no database URL with a password; no behaviour change.** A
   repository credential scanner reports a database URL that is written out with a user id and a password,
   whatever the password is; the field's gate reported such examples in a design spec of the engine
   repository. Here, `test/mask-url.test.ts` and the graph address test put their URL together at run time,
   and the example URL of the live PostgreSQL tests - in three skip reasons and in
   `extensions/llm-helper/README.md` - takes its password from `POSTGRES_PASSWORD`, as
   `extensions/llm-helper/dev/postgres-up.sh` does. The tests assert what they asserted, and the shared
   vector file `test/vectors/mask-url-vectors.json` is unchanged.

2. **The `redis` package is at 6.4.0, and the transcript store was run again with it (the maintainer,
   2026-12-18).** `package.json` asks for `^6.4.0`, where it asked for `^6.3.1`, and the helper's README says
   which version the helper is developed and run with: 6. Versions 4 and 5 of the package were never run with
   the store's cluster client. Run again with 6.4.0 on Redis 7.4.12 in containers, a cluster of three masters
   with a replica each and a primary with a replica behind a relay: the store's operations on the pair, on a
   cluster node and from two seeds (322 steps each, none failed, where the client for one server forced onto
   a cluster master failed 177, 217 and 249 in three runs); the loop contract's 64 cases on the pair and on a
   cluster node; a role swap with the connection left open (44 of 44 writes accepted, where the helper before
   the cluster change had 36 of 36 refused with the same client); connections dropped at a failover (one write
   failed while the client was offline, as before); a manual failover of a cluster shard (no failed write); a
   cluster master stopped (nine writes to its shard failed in the 5.3 seconds until its replica was promoted,
   and every conversation continued). `npm test` passes with it, and `npm audit` reports nothing. No behaviour
   change.
   **Upgrade note - READ:** an application that installed version 4 or 5 of the `redis` package beside the
   helper moves to 6 (`npm install redis@6`), the version the helper is run with.

### Fixed

1. **A query value with an encoded `%` arrives as it was sent - the twin of the Python pack's fix
   (mercury-python #127).** The REST edge decoded the query string twice: it first decoded the text as the
   Python pack's web framework had handed it to that pack, and the parser then decoded each name and value
   again. So `?next=https%3A%2F%2Fshop.example%2Fs%3Fq%3Dred%2520shoes` reached the function as
   `...?q=red shoes` instead of `...?q=red%20shoes`. Each name and value is now decoded once, as in the Java
   engine, for a function and for the static content filter. `AsyncHttpRequest.queryString` is now the raw
   query string the guide describes, the text of the request target as it was sent; it was the decoded one,
   so a function that parses it itself has to decode it. The shared vector file is unchanged: the parser is
   the same.
   **Upgrade note - ACTION:** a caller that encodes a value twice to get round this now encodes it once.

2. **An error the REST edge answers carries the entry's CORS headers - the twin of the Python pack's fix
   (mercury-python #130).** A timeout (408), a refused sign-in (401, or the status the authentication function
   raises), a body the edge refuses (400, 413), a service not reachable (503), a failure an interceptor sends as
   its only reply and a reply that cannot be rendered (500) left out the `headers` lines of the entry's `cors`
   block, so a browser on another origin hid the status and the message from the page. They are now on these
   answers too, as in the Java engine and as the guide says: the Java engine's 408 was read on a running
   engine, and it carries the CORS headers and no other header of the entry. An entry without a `cors` block
   answers as before.

## 4.12.33 (2026-12-10)

The pack's half of the engines' 4.12.33, in lockstep with the Python pack. The pack had nothing to catch up at the
engines' 4.12.32 and moves from 4.12.31 to 4.12.33. **Credentials and personal data in the log (ADR-0040 in
mercury-composable, raised as RFC-0019):** the pack masks what its own lines write, as a best effort, by the rules of
the two engines. The trace path is the method and the path (Security 1); a URL in a line is written by `maskUrl()`
(Security 2); an endpoint that holds a user id and a password is refused by a text that does not repeat it
(Security 3), and so are `ask.reply.url` and a graph's entry, which takes `headers` for a credential (Security 5,
Added 3); a trace record is written whatever the log level says (Security 4); and `extensions/log-masking` is an
elective filter for an application's own lines, on the logger's new hook (Added 1 and 2). **Traces:** the answer of
a function that answers for itself carries its execution, and the annotations of that execution and no others
(Fixed 1 and 2). **The LLM helper's stores:** a health check for the transcript store and one for the audit store
(Added 4). Also: the line for a failure that no caller waits for writes a structured error body as JSON (Fixed 3),
the README's list of extensions (Changed 3), a local code-quality round with no behaviour change (Changed 2), and
Git ignores the tarball that `npm pack` writes (Changed 1). The lock file holds `cross-spawn` 7.1.2, a development
dependency that the published package does not carry (#156). Driven live from both engines through this pack on
2026-12-06, with the released 4.12.31 as the control: the log rules and the filter (`log-content-live-drive.md` in
the engine repository). Merged after that drive and not driven from an engine: Added 3 and 4, Fixed 3 and Security
5; the stores' health checks were driven against Redis and PostgreSQL in containers.

**Upgrade notes - ACTION:** an installation that put a user id and a password into an entry of `ask.graphs` sends an
access token in the entry's `headers`, and one that put them into `ask.reply.url` takes them out (Security 5,
Added 3). **READ:** a trace path holds no query string (Security 1); an application that runs at `WARN` or `ERROR`
writes its trace records (Security 4); the record of a request-response call to an interceptor gains `exec_time`,
`span_id` and its annotations, and a function that returned an envelope carrying annotations answers without them
(Fixed 1 and 2); the line for a failure that no caller waits for holds the body of a structured error (Fixed 3); an
installation with its own `application.yml` adds the two health routes to its health dependencies to see them in
`/health`, and the line `transcript store - <error>` is written once for each kind of error while the Redis client
is not connected (Added 4); the credential of an endpoint goes into the `securityHeaders` of `PostOffice` or into
`otel.exporter.otlp.headers` (Security 3). Each entry carries its own note.

### Added

1. **`extensions/log-masking`, an elective filter for the logger.** The pack masks what its own lines write
   (Security 1 to 4); what the lines of an application's functions hold is the application's to know. The extension
   applies the rules of a `log-masking.yaml` file to a line before the pack's writer writes it: to a line's message
   after its arguments are joined to it, and to each text value of a structured message such as a trace record. A
   rule has a `name`, a `pattern` and an optional `replacement` (`***`) and `ignore.case`; it replaces what its
   pattern matches or, when the pattern has a capture group, its first group only, so `password=sample-word` is
   written `password=***`. A text longer than `masking.max.length` (8192) is written cut at that length, with a
   mark. An application copies `log-masking.mjs` next to its file and a rule file into its `resources` folder and
   calls `install()`; a rule file that is not there, or that holds a rule which cannot be used, stops the start by
   the rule's name. The Node.js twin of the Java engine's `extensions/log-masking` and of the Rust engine's
   `mercury-log-masking` crate (RFC-0019 in mercury-composable), with the same rule file, the same sample and the
   same vector file, `test/vectors/log-masking-vectors.json` (27 texts, 6 structured messages and 15 refused rule
   files). It is elective and a best effort: nothing is filtered until an application adopts it, it masks what its
   rules match and nothing else, and the sample file is a few rules to start from. It does not reach the `context`
   block of the JSON formats, a line printed with `console.log`, an exported span or the transcript audit store.
   Measured through the pack's writer with stdout turned off: about 1,950,000 lines per second without the filter
   and about 380,000 with the four sample rules. The guide is *Log Masking*. **Upgrade note:** none - nothing
   changes for an application that does not adopt it.
2. **`setLogWriter()` and `getLogWriter()`, the hook of the pack's logger.** Every line that passes the level
   reaches the writer as `{ level, source, message }`, the trace records included. `setLogWriter()` puts a writer
   of the application in the pack's place, and one that wraps the writer in force keeps the pack's formats.
   `LogLine`, `LogWriter` and `Level` are the types. **Upgrade note:** none.
3. **An entry of `ask.graphs` takes `headers`.** An engine entry that needs authentication had no place for a
   credential but its URL, which this runtime never sent and which is now refused (Security 5). An entry of the
   list form takes `headers`, a map of header names to values, and the reply endpoint sends them with the
   re-advice and the resume, beside `x-correlation-id`, `content-type` and `accept`, which are the reply's own and
   which an entry may not set. A name is an HTTP header name, read without regard to case; a value is a text of
   printable ASCII characters. A value and the `entry` take a `${NAME:default}` reference, which a list entry did
   not resolve before, so a token stays in an environment variable. A header whose variable is not set, a name set
   twice and a `headers` that is no map stop the start by a text that names the graph and the header and never a
   value, and no line and no health answer writes a header's value. The `id=url` text of a `-D` override names
   entries alone. The shared vector file, `test/vectors/ask-person-vectors.json`, is version 6, the same file in
   the Python pack: 7 cases of a re-advice and 2 of a reply with an entry's headers. **Upgrade note:** none - an
   entry without `headers` is read as before.

4. **The LLM helper has a health check for each of its two stores.** `llm.health` tells whether a call to the
   model could be sent and connects to no store, so a transcript store or an audit store that refused the
   helper's sign-in left `/health` at `UP` while every loop turn answered `503 transcript store unreachable` and
   the audit's failures showed in the log alone. Two functions follow the maintainer's rule for a data store's
   health check - the lightest means to test that the database is available, signed in with the credentials the
   store is given: `llm.transcript.health` sends `PING` through the transcript store's own client, and
   `llm.audit.health` runs `SELECT 1` through the audit store's own pool. A check holds no credential and opens
   no connection of its own, and its result is not cached. A store that is not configured answers that it is not
   in use. A store that does not answer is a 503 that names the failure by the name of the error's class, with
   the database's SQLSTATE or the system's error code where there is one (`DatabaseError sqlstate=28P01`,
   `Error code=ECONNREFUSED`), and never by the driver's message, which names the host, the port and the user;
   the log has its first line, one line for each kind of failure since the store last answered and one when it
   answers again. A check answers within `llm.transcript.health.timeout.ms` (one second), whatever the store's
   own timeout is, and one probe is in flight per store; a probe that outlasts the deadline is left to end, and
   what it says then goes to the log. The Redis client reports every attempt to connect as an event, four for
   one command, and the helper wrote a line for each; it now writes a kind of error once, and again after the
   client has connected, so a probe every few seconds does not fill the log during an outage. The shipped
   `application.yml` lists both checks under `optional.health.dependencies`, so a store that does not answer is
   reported and `/health` stays `UP`; an installation lists one under `mandatory.health.dependencies` to let it
   decide `/health`, and the README says what that means while `/livenessprobe` follows `/health`. The twin of
   the Python pack's checks (mercury-python #107 and #111); `test/vectors/llm-health-vectors.json`, the same
   file in both packs (mercury-python #112), holds what both answer: 17 cases of checks against a store that
   answers, fails, hangs or answers late, and 11 values of the deadline's key at start. Not in this change: the
   audit's lag.
   **Upgrade note:** read - an installation with its own `application.yml` adds the two routes to
   `optional.health.dependencies` or `mandatory.health.dependencies` to see them in `/health`; a probe of a
   container manager needs a timeout above the sum of the checks' deadlines; the line
   `transcript store - <error>` is written once for each kind of error while the Redis client is not connected,
   where it was written for every attempt.

### Fixed

1. **The answer of a function that answers for itself carries its execution.** An interceptor answers through its
   reply address, and the caller writes the trace record of a request-response call from that answer. An answer that
   a handler built and sent with `registry.sendEvent()` carried nothing of the execution: the record held no
   `exec_time`, no `span_id` and no annotations, and an engine that called the function through `/api/event` read an
   answer without them. The answer carried no trace either, so a function that received it through a reply route ran
   untraced. An unmarked envelope sent from inside an interceptor's execution to the request's reply address now
   takes the execution's span, its annotations and the time since the execution started, and the sender and the trace
   where it has none; the error envelope of an uncaught exception takes them too. An envelope to another route is not
   touched, a stream's segments stay the stream writer's, and an answer passed on from another function keeps that
   function's `exec_time` and sender. For a request-response call that arrives at `/api/event`, the host now writes
   the function's round-trip record for an interceptor as it does for a function that returns its answer, also when
   the call times out; a call without the `rpc` tag keeps the one record its execution writes. The twin of the
   engines' fix for their HTTP client (mercury-composable #715 and #716). Not covered: a handler that returns before
   its answer is sent - the worker's own record, written for a call with a reply route, holds the time until the
   handler returned. **Upgrade note:** read - the record of a request-response call to an interceptor gains
   `exec_time`, `span_id` and its annotations; a wire request-response call to an interceptor leaves one more record,
   the function's; a function that an interceptor answers through a reply route is traced, as the child of the
   interceptor's span.
2. **An answer carries the annotations of its execution, and no others.** The worker merged the execution's
   annotations under those of an envelope that a function returned, so a key that the envelope carried stayed on the
   answer, over the execution's value for the same key. The Python pack merged them the other way round: a key that
   both wrote ended with the envelope's value here and with the execution's value there. The Java engine's worker
   does neither. A returned envelope transports its body, its headers and its status, and the answer's annotations
   are those the execution wrote; the Rust engine does the same. Both packs now follow that rule, with or without a
   trace, for a returned answer and for the answer an interceptor sends. **Upgrade note:** read - a function that
   returned an envelope carrying annotations, such as the reply of a call it passed on, answers without them; an
   annotation is written with `annotateTrace()`.
3. **The line for a failure that no caller waits for writes a structured error body as a JSON string.** When a
   function fails and nothing waits for its answer, the worker writes
   `Async event <route> ended with status <n> - <body>`, and the bus writes
   `Interceptor <route> ended with status <n> - <body>` for an interceptor. A body that is a map was written as
   `[object Object]` and a list as its items joined by commas, where the Python pack wrote both as Python prints
   them. Both packs now write a map or a list as one JSON string, compact and with its characters as they are,
   `{"reason":"sample"}`, a whole number past a double with every digit, and a text as before - the Java engine's
   worker writes the error's text in that place. **Upgrade note:** read - the line holds the body of a structured
   error from this version on.

### Changed

1. **Git ignores the package tarball that `npm pack` writes.** Packing a release writes
   `mercury-composable-<version>.tgz` into the repository's root, where it stayed as an untracked file after the
   package was published. `.gitignore` now lists `*.tgz`. **Upgrade note:** none - the repository only; `files` in
   `package.json` decides what the package holds, and nothing in it changes.

2. **Code quality: the findings of a local SonarQube round (2026-12-06) on this release's code, with no behaviour
   change** - beside the Python pack's round of the same day. In `extensions/log-masking` the cut of a text at
   `masking.max.length` reads a character with `codePointAt()`, in place of two `charCodeAt()` calls and its own test
   for a surrogate pair, and `uninstall()` reads the installed filter through an optional chain. A test holds what the
   cut does with a surrogate that has no pair: it counts as one character, as it did. **Upgrade note:** none.

3. **The README describes the extensions as they are.** Its list of extensions and its Scope section had not
   followed four changes: the MCP binding was "still to come" in one sentence and "one composable route per
   allowlisted MCP tool" in another, where a tool is a composable function bound in code; the sentence about the
   LLM helper was split by two others; the ask-a-person main flow was "keeping no store", where it holds no
   state of a wait and keeps the question record; and the agent-question app was "a store-and-forward inbox",
   where it is the backend of the React UI and reads that record. Documentation only. **Upgrade note:** none.

### Security

The pack's half of RFC-0019 in mercury-composable, credentials and personal data in the application log: the pack
writes its own lines by the rules of the Java and Rust engines. The masks are a best effort, and
*What the log holds, and what the pack masks* in the configuration, logging and actuators guide lists what is
written as it is.

1. **The trace path is the method and the path.** At a `rest.yaml` entry the edge built the trace path from the
   method, the path and the query string, so a token or a person's identifier in a query parameter went into the
   `path` of every trace record of the request, into `tracePath` in the `context` block of the JSON log formats,
   into the `path` attribute of an exported span and into the `trace_path` column of the transcript audit store.
   The trace path is now `GET /api/profile/100`: the query string and a fragment are left out, as at the engines'
   edge, and a function reads its parameters from the request as before. **Upgrade note:** read - a log query or a
   dashboard that reads a query string from a trace path finds none; the request's parameters are in the function's
   input.
2. **A URL in a line is written by one rule, `maskUrl()`.** A user id and a password become `***`, and the query
   string and the fragment are left out. The function is public and reads a text, so it takes a `redis://`, a
   `mongodb://` and a `jdbc:` URL as it takes an `https://` one; `test/vectors/mask-url-vectors.json` is the file
   the two engines and the Python pack hold too. The pack's lines that wrote a URL as configured now go through
   it: the start-up line of the OpenTelemetry forwarder, the line of `ask-person` for a graph that does not answer
   and its start-up line, and the refusals that quote `otel.exporter.otlp.endpoint` and `tools.graph.uri`.
   **Upgrade note:** none - a line names the same host and path.
3. **An endpoint that holds a user id and a password is refused by a text that does not repeat it.** This
   runtime's `fetch` refuses such a URL, by a text that holds the whole URL: for an Event-over-HTTP endpoint of
   `PostOffice` that text was thrown to the calling function, whose uncaught error is written in its trace record,
   and for `otel.exporter.otlp.endpoint` it was written in a warning at every export. A call to an endpoint such as
   `http://user:password@peer:8085/api/event` is now refused with a 400 before anything is sent, by the engines'
   text: `Event-over-HTTP target must not contain a user id or a password - send an access token or an API key in a
   request header`. `otel.exporter.otlp.endpoint` with a user id and a password stops the start, by a text that
   names the key and `otel.exporter.otlp.headers`. **Upgrade note:** read - such an endpoint never worked in this
   pack; the credential goes into the `securityHeaders` of `PostOffice`, or into `otel.exporter.otlp.headers`.
4. **A trace record is written whatever the log level says.** The record was an INFO line under the configured
   level, so `LOG_LEVEL=WARN` silenced every trace record of the application together with its INFO lines. The
   pack's writer now exempts the `distributed.tracing` logger from the level, as the engines write the record at
   any level. The record still passes through the writer. **Upgrade note:** read - an application that runs at
   `WARN` or `ERROR` writes its trace records from this version on; whether a request is traced stays the
   `tracing` flag of its `rest.yaml` entry and the caller's trace.

5. **A user id and a password in `ask.reply.url` or in a graph's entry stop the start.** The resume link is
   `<ask.reply.url>/ask/<ticket>`. It goes to every channel, into the `link` column of the question record and
   into the result that `person.ask` returns to the graph, and `ask.health` answers with its base, so a credential
   in that setting went to each of them; the mask of (2) covered the log alone. The `entry` of a graph in
   `ask.graphs` is the engine's address: this runtime's `fetch` refuses a URL with a user id and a password, so
   such an entry passed the start and failed as a 502 when the reply page read the wait and when a person replied.
   Both now stop the start, by the rule of an Event-over-HTTP target (3) and by a text that names the key - for an
   entry, the graph - and never the URL:
   `ask.reply.url must not contain a user id or a password - a person signs in through ask.reply.auth` and
   `ask.graphs: the entry of <id> must not contain a user id or a password - send an access token in the entry's
   headers`. **Upgrade note:** action - an installation that put a user id and a password into an entry of
   `ask.graphs` sends an access token in the entry's `headers` (Added 3); one that put them into `ask.reply.url`
   takes them out, and a person signs in through `ask.reply.auth`.

## 4.12.31 (2026-11-30)

The pack's half of the agent work the engines release as 4.12.31, in lockstep with the Python pack, and the pack as an
application server. **The audit:** every model turn of an agent loop is recorded in a transcript audit store on
PostgreSQL, off the turn's path (Added 2; ADR-0035 in mercury-composable); a single call without tools joins it behind
a switch (Added 10), and so do the questions, answers and advices of ask-a-person (Added 7). **Tools for an agent
loop:** twelve built-in tools - files inside one workspace, the web inside an allowlist, a knowledge graph inside one
database and a clock - each with a published catalog row (Added 1; ADR-0036), and recipes for the tools of existing
MCP servers (Added 3). **Ask a person:** `person.ask` carries a loop's wait to a person and brings the decision back
through a signed resume link (Added 4), the agent-question app is the inbox (Added 5, Changed 1 to 4), and its React
UI, the one front-end of both packs' backends, is built here (Added 8). **Documents:** a single `llm.chat` call takes
images and PDF pages by reference (Added 11), and the helper takes uploads into the folder they are read from
(Added 13). **The application server:** `rest.yaml` is the router of a Node.js application as it is of an engine
application (Added 12 and 13, Changed 10, Documentation 1), the host serves static content (Added 6) and tells an
application when it starts to stop (Added 9). **One rule for a value:** every YAML file is read by YAML 1.2.2, and a
setting, a number, a time and a switch are read by one rule in both packs, a wrong value stopping the start by its
key's name (Fixed 3 to 11). CI tests on Node 26 and the floor is `node >= 22` (Changed 6). Driven live from the
engines through this pack: the transcript audit store, the agent tools, and ask-a-person with its UI
(`transcript-audit-live-drive.md`, `agent-tools-live-drive.md`, `ask-a-person-live-drive.md` and
`agent-question-ui-live-drive.md` in the engine repository). The published package keeps its two runtime dependencies
and no LLM or MCP SDK.

**Upgrade notes - READ:** a configuration file is read by YAML 1.2.2, so a switch or a flag written `yes` or `on`
stops the start, and a file with a tag such as `!!binary` does not load (Fixed 10); the LLM helper reads its settings
when it starts, so a wrong value it never exercised stops the start (Fixed 8); the package's floor is `node >= 22`, so
an installation on Node 20 stays on 4.12.30 (Changed 6); a `-D` value that held a literal `${...}` is resolved
(Changed 7); a request body over 16 MiB is refused (Fixed 6). For an application that ran the unreleased extensions
from `main`, the entries under Fixed and Changed carry their own notes, `graph.ingest`'s first (Fixed 2).

### Added

1. **The built-in agent tools - files inside one workspace, the web inside an allowlist, the agent's knowledge graph
   inside one database, and a clock (RFC-0013 in mercury-composable), in lockstep with the Python pack (mercury-python
   #63 and #64).** `extensions/agent-tools/agent-tools.mjs` serves twelve composable functions an agent loop names in its
   tool catalog: `file.read`, `file.write` (`write: true`, `create` the default and refusing an existing file),
   `file.list`, `file.search` and `file.extract` (PDF through pdfjs-dist, Word through mammoth, HTML and text, with page
   markers) inside `tools.file.root` - every path relative to the root, resolved with symbolic links followed and
   refused outside it, hidden entries invisible unless `tools.file.hidden=true`; `web.fetch` and `web.crawl` inside
   `tools.web.allow` - https unless a host is listed with `http://`, the host resolved and every address checked against
   the loopback, private, link-local and multicast ranges before the request goes to the checked address (a pinned
   `lookup` on `node:http`), every redirect checked again, the body cut at `tools.web.max.bytes`, HTML reduced to
   readable text or Markdown by a small in-house tokenizer, a crawl same-host, breadth-first, `robots.txt` honoured by
   an in-house parser, bounded by pages, depth, an include prefix and a delay; `graph.schema`, `graph.query`,
   `graph.write` and `graph.ingest` over `neo4j-driver` in openCypher (`tools.graph.uri`; the reads register when the
   URI is set, the writers only with `tools.graph.write=true`, `DELETE` and `DROP` refused unless
   `tools.graph.delete=true`; every statement in a managed transaction with the configured timeout server-side; a query
   refused before sending when it carries a write clause outside a string or a comment; an ingest merging a model's
   extraction idempotently with every value a parameter and the relationship endpoints checked inside the transaction;
   the schema from Neo4j's or Memgraph's procedures); and `time.now`. A tool whose sandbox is not configured does not
   register; every refusal is a 400 naming the rule and the key. Each tool ships its catalog row as a constant, as a
   file under `extensions/agent-tools/catalog/` - byte for byte the Python pack's files, pinned by a test - and through
   `node agent-tools.mjs describe`, which also says what registers under the current configuration. `tools.health`
   reports the routes, the workspace, the allowed sites and the graph's address. neo4j-driver, mammoth and pdfjs-dist
   are dev dependencies of this repository, installed by the application that runs the graph tools or `file.extract`;
   the file, web and clock tools need nothing beyond the package. `dev/graph-up.sh` and `graph-down.sh` run Neo4j
   Community on Colima for development. Pinned by `test/agent-tools.test.mjs` (a temporary workspace with an escaping
   link, a fixture site served in-process, a fake graph backend, a PDF generated in the test and a Word fixture) and a
   live round trip against the development Neo4j when `TOOLS_GRAPH_TEST_URI` is set.

2. **The transcript audit store: a durable, queryable record of every model turn (RFC-0012 in mercury-composable), in
   lockstep with the Python pack (mercury-python #59).** The LLM helper's transcript store is a working store - its time
   to live is the transaction's, and `retention` deletes a record at the end of the run by default - so an audit had no
   store to ask. `llm.transcript.audit: postgres` adds one beside it. Every turn is recorded asynchronously, off the
   turn's path: after the compare-and-set accepted a turn, `llm.chat` sends one local event to `transcript.audit`, a
   private composable function of the helper's process with one instance, whose mailbox orders the writes and the
   end-of-run check of a conversation without a lock. The function reads the working record - version 2 now, carrying
   each turn's facts inside the same compare-and-set (trace id and path, correlation id, the UTC bounds of the model
   call, outcome, usage) with the system prompt, the catalog and the graph context stored once - and writes the rows
   PostgreSQL lacks: a conversation row (identity, status, turn count, times, token totals, the first-turn snapshot) and
   a turn row per model turn (the messages the turn sent as `request`, the assistant content blocks as `response`, the
   normalized `calls`), the provider's format as sent and as returned. A closing turn sends the integrity check behind
   its write: the turns the record holds are counted against the rows the store holds, the missing ones written, and
   only then is the working record released to the `retention` it carried (`0` deletes it); until then it waits with
   `llm.transcript.audit.grace` (`1d`). A sweep (`llm.transcript.audit.sweep.ms`, 60 s, one replica per interval on
   Redis) sends a check for every record whose audited mark - a third hash field beside `turn` and `record` - lags its
   turn count: the runs the loop stopped and the writes a dying process lost. A failed write is logged by type and
   SQLSTATE, never by content, and never refuses a turn. The `pg` package is the driver, a dev dependency here like the
   SDK and `redis` (`npm install pg`); a configured driver that is not installed stops the application by name, a
   database that does not answer at boot is logged and repaired by the sweep. `extensions/llm-helper/schema/postgres.sql`
   and `purge.sql` ship the reference schema and the purge, byte-identical with the Python pack (retention and purge are
   the installation's; `expires_at` is written from `llm.transcript.audit.retention`, `365d`), `dev/postgres-up.sh`,
   `postgres-down.sh` and `audit-purge.sh` the development setup on Colima with pgweb as the SQL browser. `llm.chat`
   records the loop's `x-graph-id` and `x-node` headers at the first turn; `llm.health` reports `transcript_audit`.
   Pinned by `test/transcript-audit.test.mjs` on the memory store and a recording fake of the connection pool, and a
   live test gated on `LLM_TRANSCRIPT_AUDIT_TEST_URL`; the shared loop vector file is unchanged, since the audit is a
   side effect of a turn and not part of the loop contract. **Upgrade note:** none without `llm.transcript.audit`. A
   record saved by the previous helper (version 1) continues under the new one; its turns before the upgrade carry no
   facts, and the check logs them as unaudited.

3. **Recipes for tools from existing MCP servers (RFC-0013 in mercury-composable, step 5), in lockstep with the Python
   pack.** `extensions/mcp-binding/resources/mcp-recipes.yml` holds one ready server-file entry for each server of the
   engines' page *Tools from MCP Servers* - the reference servers Git, Time, Fetch and Filesystem (`uvx` and `npx`,
   versions pinned), Neo4j's Cypher server, GitHub's hosted server and Playwright's browser - with every
   environment-specific value a `${NAME:default}` reference and every credential a reference without a default. The
   binding does not load the file; an entry is copied into `mcp-servers.yml` and its tools declared with `bind` as
   before. `test/vectors/mcp-recipes.json`, shared byte for byte with the Python pack, pins the input-schema digests of
   all seven servers (95 tools, read 2026-11-18 through both packs' `describe`, identical; GitHub's hosted server with a
   maintainer's token - 39 tools of its three default toolsets, 22 of them under the read-only header), and
   `test/mcp-recipes.test.mjs` loads the recipes file on every run and, with `MCP_RECIPES_LIVE=1`, starts each server
   through the binding's own client and compares the digests (GitHub's when `GITHUB_MCP_TOKEN` is set, in both modes),
   so a recipe that rots fails by name.

4. **Ask a person, the main flow (RFC-0014 in mercury-composable, build plan step 1), in lockstep with the Python
   pack.** `extensions/ask-person/ask-person.mjs` serves `person.ask`, the composable function a graph's hold path calls
   before it suspends for a person: the message names the graph (`graph_id`, `description`, `node`), the transaction
   (`correlation_id`, `turn`), the waiting `calls` as the loop returned them and the suspension's `ttl`; the function
   issues a signed, stateless ticket (`v1.<payload>.<mac>`, the canonical payload and its HMAC-SHA256 under
   `ask.ticket.key`, a previous key verifying after a rotation), builds the resume link and sends the whole message as
   one event to every route in `ask.channels` - the agent-question app's intake, a chat poster, a mail sender, a topic
   publisher - knowing nothing of what a route does with it; a channel that fails is logged by type and never fails the
   hold. `kind: advice` travels with no ticket and no link. The resume link opens the wait on the process's reply page,
   `GET /ask/{ticket}`, read from the engine by the reference graph's re-advice and never resuming; `POST /ask/reply`
   with `{ticket, decisions}` verifies the ticket, maps the graph id to the engine's entry through the `ask.graphs`
   allowlist, prefixes who decided and when to each tool call's note, sends the resume and returns the engine's outcome;
   an expired ticket is a 410 without a call to the engine. Who may answer is `ask.reply.auth`: `none` (development),
   `proxy` (the gateway's trusted header) or `oauth2` (an access token validated against the issuer's keys with `jose`,
   imported on first use), and a channel app's bearer with `decided_by`. The host gains `Platform.addRoutes` and
   `EventApiServer.createServer(routes)`: an extension mounts its own pages and streams after the host's paths and
   before the catch-all. Pinned by `test/vectors/ask-person-vectors.json` (72 cases, byte-identical with the Python pack
   - the ticket's HMAC reproduced from the file alone) and `test/ask-person.test.mjs` (97 tests). **Upgrade note:** none
   - `addRoutes` is additive.

5. **The agent-question app: a store-and-forward inbox for the person an agent asks (RFC-0014, build plan step 3), in
   lockstep with the Python pack.** `extensions/agent-question/agent-question.mjs` is a standalone application on the
   package and the first channel of the design; the main flow knows nothing of it. `agent.question.inbox` is the intake:
   a wait is upserted on `(graph_id, correlation_id, turn)` and an advice appended, the row committed before any push.
   The person's side runs under the host: `GET /questions/app` (the page), `GET /questions?since=<seq>` (the replay a
   reconnecting device calls first, with the cursor to continue from), `GET /questions/events` (the stream,
   `Last-Event-ID` the same cursor), `POST /questions/{id}/decide` (the automated click: `{ticket, decisions,
   decided_by}` to the link's own base under the app's bearer, the outcome recorded and broadcast; accepted →
   `answered`, nothing waiting → `expired`, refused or unreachable → `open`) and `POST /questions/{id}/seen`. A sweeper
   and every replay expire open waits past their expiry. The inbox is memory (development) or PostgreSQL
   (`question.inbox: postgres`, the `pg` driver, `schema/postgres.sql` and `purge.sql` byte-identical with the Python
   pack, `dev/schema-apply.sh` for the helper's development database). Who may use the page is `question.auth`: `none`,
   `proxy` or `oauth2`. Pinned by `test/vectors/agent-question-vectors.json` (30 cases, byte-identical - the reference
   inbox replayed on the scripted sequence lands on the same rows, ids and change sequence) and
   `test/agent-question.test.mjs` (48 tests; a live PostgreSQL gated on `AGENT_QUESTION_TEST_URL`). **Upgrade note:**
   none - a new application.

6. **Static web content: the host serves the files of `static.html.folder` - the Java engine's key, with the Rust
   engine's location as its default, `resources/public` next to the application file (Eric, 2026-11-20), in lockstep
   with the Python pack.** A `GET` or `HEAD` that no host path, extension route or function claims is answered with the
   file the path names inside the folder, `index.html` for a folder, so a folder's `index.html` replaces the embedded
   landing page at `/` while `/info`, `/health` and the other host paths stay the host's. The content type comes from
   the engines' table by extension (`text/javascript`, `text/css`, `image/svg+xml`, the fonts and images a bundle
   ships; `application/octet-stream` otherwise); every file carries an ETag and answers `If-None-Match` with 304, and
   `text/html` is served `Cache-Control: no-cache`, so a redeployed page is revalidated while hashed assets stay
   cached. A path with a hidden segment (one starting with `.`, so `..` too), a symbolic link that leaves the folder,
   or anything that is not a regular file is not found, in the engines' error shape as before. A relative value of
   the key is under the application file's folder, never the working directory (`AppConfig.appDir` names that folder
   now); `file:` prefixes an absolute path as in the Java engine; an empty value turns the service off. Not ported:
   the Java engine's static-content filter, its `no-cache-pages` list and its `mime.types` section. The first consumer
   is the agent-question app's React front-end, built here and deployed into both packs' `resources/public`; the
   2026-08-24 note that the wrappers serve no static files is withdrawn.

7. **The question record: the questions, answers and advices of ask-a-person join the transcript audit log, decoupled
   from the channels (RFC-0014 round 4, Eric's sprint of 2026-11-20; build plan step 9), in lockstep with the Python pack
   (mercury-python #74).** The main flow records and the channels deliver: every wait and every advice `person.ask`
   sends, whatever channel delivers it, and every answer `POST /ask/reply` brings back - the stamped decisions, who
   decided, when, the engine's outcome - is written to the `question` table of the audit database by `question.audit`, a
   private composable function of the ask-person process behind local events (the transcript audit's pattern), off the
   request path: a recorder that fails is logged by type and never fails a hold or a reply. The row is written before the
   channels are told, so a device finds the row it is told of. The writes are order-independent, so `ask.audit.instances`
   may exceed 1: a wait upserts on `(graph_id, correlation_id, turn)` unless an older message lands late, an advice
   appends, and an answer applies while the row is open or when the engine accepted it (the first accepted decision
   stands); a sweeper (`ask.audit.sweep`, 30 s) expires open waits past their expiry. The store contract is published:
   PostgreSQL out of the box (`ask.audit: postgres`, the pg driver, `extensions/ask-person/schema/postgres.sql` with
   `question_seq` as the change sequence, `purge.sql` the installation's retention, the `dev/` scripts on the helper's
   container), a memory implementation with the same interface as the pattern for the tests (`ask.audit: memory`, the
   default: a restart forgets and no other process reads it), another database by the contract. An advice has no state
   (`seen` is the device's, kept by the UI); a question joins its transcript by correlation id and graph id; an AI node's
   and a deterministic node's record are one shape. The shared vectors are version 2 with `record_cases`, `answer_cases`
   and `transition_cases`, byte-identical with the Python pack. The agent-question app becomes a reader of this record
   in the next step; until then it keeps its own inbox.

8. **The React UI of the agent-question app: `extensions/agent-question-ui/`, the one front-end of both packs'
   backends (RFC-0014 round 4, section 21.4; build plan step 11; Eric, 2026-11-19: one app to maintain in one place).**
   A subproject on the engines' Playground web app's toolchain (Vite, React 19, TypeScript, vitest with testing-library
   on happy-dom) with three panels: *Waiting for you* - the cases with a card that waits, an approval approved or
   refused per call with a note for the model, a question answered by an option or a typed answer, sent through the
   backend's click; *History* - the closed cases in a viewport with infinite scroll, the newest page at start and older
   pages by `GET /questions?before=<seq>` as the person scrolls, kept current by the stream, which is read with `fetch`
   and `Last-Event-ID` so it carries the bearer `EventSource` cannot; *Transcripts* - the transcript audit store, the
   conversations newest first filtered by correlation id or graph (a case's own by one link), one conversation with its
   turns as the model exchanged them; *Actuator* - the host's actuator endpoints as a menu, as the Playground web app
   offers the engine's (`/info`, `/info/routes`, `/health`, `/env`, `/livenessprobe`, read from the same origin and
   shown with their status). One rule for a row: the UI holds rows by id and a change with a higher sequence
   wins, whatever path brought it - the first page, an older page, the stream or the decision's reply; the stream starts
   at the newest page's highest sequence and reopens from the last sequence seen. Sign-in follows `GET /questions/config`:
   `none` offers a name field the decision carries as `decided_by`; `oauth2` makes the UI a public client -
   Authorization Code with PKCE (`oidc-client-ts`) against the issuer, client id, scopes and audience the backend names,
   the token kept for the tab, a bearer on every call, a 401 on the stream sending the person back to the issuer. The
   brand mark is the Material Design *atom* icon of the engine docs (`@mdi/js`, Apache-2.0), favicon and header.
   `npm run release` builds the bundle (no source maps) and deploys it into both packs' agent-question
   `resources/public` (the Python pack beside this repository, or `MERCURY_PYTHON_REPO`), where it is committed, so each
   backend serves it from its own origin at `/` through the hosts' static content service - no CORS, nothing configured.
   `dev/keycloak.sh` runs a Keycloak development issuer with the realm of `dev/realm.json` - a public client with PKCE
   whose tokens carry the audience `agent-question`, redirect URIs for the dev server and both apps; no credential in
   the file, the passwords from the shell. 36 tests on a fake `fetch` (rows as the backend serves them, the pages, a
   pushable stream, the click) and a fake `UserManager`. The published package ships no extension.

9. **`Platform.onShutdown(callback)`: the moment the application starts to stop, before the cleanup and before the
   server closes - the place to end a long-lived response, in lockstep with the Python pack's `Platform.on_shutdown`.**
   The live drive of the React UI (2026-11-20) found that a device holding the agent-question stream kept a stopping
   backend alive: `server.close()` waits for its connections and a server-sent events response never ends on its
   own, so a SIGTERM in a container would run into the manager's grace period and a SIGKILL. The agent-question app
   now ends every connected device's stream in that hook (`closeStreams`: the wake-ups close, a stream opened while
   stopping ends at once) and the devices reconnect to the next instance from their last sequence, missing nothing;
   `Platform.shutdown()` runs the shutdown callbacks in order, then the cleanup callbacks last registered first.
   **How to apply:** an extension that holds a stream or a socket open ends it in `onShutdown` and closes its stores
   in `onCleanup`.

10. **The audit of a single call: `llm.transcript.audit.single` records a call without `tools` in the transcript audit
    store (RFC-0015 in mercury-composable, build plan step 2), in lockstep with the Python pack (mercury-python #81).**
    The audit store held an agent loop's turns only, so a graph whose model calls are bounded AI nodes had no audit
    of its model use. With the switch on, a call on `llm.chat` or `llm.stream` is recorded as a conversation of one
    turn, carried the way a loop's turns are: once the model has answered, the helper saves a closed version 2
    record under a new reference with the audit's grace as its time to live and sends the check event;
    `transcript.audit` is unchanged, writes the conversation row and the turn row from the record and releases it,
    and the sweep sends a check that failed again. The reply never waits for the save, and no content crosses the
    bus. The row has `turns` 1 and `tools` null, which a loop's row never has, so `tools IS NULL` selects the single
    calls with no change to the schema. `status` is the model's outcome and `model` the model that answered; a
    refusal, a cut-off reply and a reply the helper judged unusable (its 422) are recorded with their cost. Pinned
    by the shared file `test/vectors/llm-audit-vectors.json`, byte for byte the Python pack's (25 cases through the
    save, the check event and the function behind its mailbox), and six tests; sixteen mutations of the code and the
    file were each caught by a test. **Upgrade note:** none without the switch; it is off by default. With it on,
    `llm.transcript.store` must be set, or the application stops at start by name.

11. **Attachments on a single `llm.chat` call: images and PDF pages named by reference and read by the helper
    (RFC-0016 in mercury-composable, build plan step 2), in lockstep with the Python pack (mercury-python #82).** A
    request may carry `attachments`, a non-empty list whose entries are a path inside `llm.attachments.root` or
    `{path, pages}`. The request names a file and never carries one: the helper reads the file in its folder and
    sends its bytes to the model as an `image` block (PNG, JPEG, GIF, WebP) or a `document` block (PDF) before the
    text of the last turn, the kind decided by the file's first bytes. `pages` sends a new PDF with only those
    pages, in the order named. One folder, resolved once at start, with the agent tools' workspace rules; the
    provider's limits refused by name before any model call (the count, the bytes of files, an image's size by
    backend, an encrypted or unreadable PDF, a page the document does not have); never on `llm.stream` or a loop
    turn. The reading is `extensions/llm-helper/attachments.mjs`, run in a **worker thread** of its own, because a
    hash, base64 and a PDF's cut are CPU work and the helper's event loop carries every other call and stream; the
    call's deadline (`params.timeout_ms`) covers the reading, and the model gets what is left of it. With the audit
    of a single call, the turn's `request` keeps each file as a reference with the size and the SHA-256 of the
    source file, never its bytes. **A new optional package, `@cantoo/pdf-lib`** (MIT, the maintained fork of
    pdf-lib; a devDependency here, `npm install @cantoo/pdf-lib` where pages are used): it cuts pages and tells an
    encrypted PDF; without it a whole document goes as it is and `pages` is a 503 that names it. Pinned by the
    shared file `test/vectors/llm-attachments-vectors.json` and the eight fixture files of
    `test/fixtures/attachments`, byte for byte the Python pack's (48 cases), and seven tests; thirty-three mutations
    of the code, the file and a fixture were each caught by a test. **Read:** the folder is readable through the
    model by every caller that can reach the helper, and its files are sent to the provider. **Upgrade note:** none
    without `attachments`.

12. **REST automation: `rest.yaml` as the router of a Node.js application (RFC-0018 in mercury-composable, build
    plan step 2), the twin of the Python pack's (mercury-python #83) from the same vector file.** With
    `rest.automation: true` the host reads one `yaml.rest.automation` location (default `classpath:/rest.yaml`, the
    `resources/rest.yaml` next to the application file; `file:` an absolute path) in the engines' grammar and serves
    its entries on the one server: a URL and its methods mapped to a function, which receives the whole request as
    the engines' `AsyncHttpRequest` map (`src/async-http-request.ts`, exported, with the accessors `pathParameter`,
    `queryParameter`, `queryParameters`, `header`, `cookie`, `sessionInfo`, `timeoutSeconds`); CORS blocks with the
    preflight; request and response header transforms (`keep` over `drop`, the Java rule); an `authentication`
    function whose `true` verdict lets the request through and whose headers ride as the session map; the entry's
    `timeout` riding the request as `x-ttl` (an inbound one wins) and answering 408; `tracing` from a W3C
    `traceparent`, the trace-id header or a fresh id with the per-entry header-name overrides, leaving the edge's
    `http.request` record and the function's round-trip record as the engines leave them; the correlation id always
    ensured, delivered as `my_correlation_id` and echoed on the response; the request body parsed by its declared
    content type, repeated query parameters as a list, cookies as a map; the response content type the function's or
    negotiated from `Accept`, a failure as the standard error body, a returned envelope setting the status and
    headers; `stream: true` rendering an interceptor's segments as Server-Sent Events or chunked text;
    `POST /api/event` and the actuators as the engines' default entries a user entry may override; the
    `static-content` block's `no-cache-pages` and `filter` over the static folder. An entry whose function is not
    registered at the end of the boot is skipped with the engines' warning, never a live URL. Refused by name at
    load, so the grammar shows the scope fence: a flow binding, the HTTP relay and the A/B dual service; deferred as
    in the Rust port: `custom.content.types`, `mime.types` and XML. Off by default: without the switch the host is
    unchanged. The pure half is `src/rest-routing.ts` (the parser, the matching with the engines' precedence, the
    transforms, the body dispatch, the negotiation, the rendering, the response mapping), the edge
    `src/rest-automation.ts` on `node:http` in front of the host's paths, an extension's routes and the static
    folder - no framework, no new dependency. Pinned by `test/vectors/rest-automation-vectors.json` (version 2,
    129 cases, byte for byte the Python pack's file) and the 51 tests of `test/rest-automation.test.ts` over HTTP
    (the Rust port's checklist, as in the Python pack); the demo app gains `hello.rest` at `GET /api/hello/{name}`
    with its `resources/rest.yaml`. The host also gains `Actuator.byService` (an actuator by the engines' service
    name) and `StaticContent.serve` takes extra headers; the segment wait of a streaming reply moved from
    `server.ts` to `event-stream.ts` as `nextSegment`, shared by both edges.

13. **Upload in REST automation, and the LLM helper's document intake (RFC-0018; the twin of mercury-python #84).**
    `upload: true` on a `POST` entry is the pack's bounded form of the engines' streaming upload: the files of a
    `multipart/form-data` body arrive in the request map under the engines' keys (`filename`, `file_type`,
    `file_length`, the `upload` tags, `size`) with their bytes in `contents` - the stream routes the engines send
    replaced by the bytes - all together within `rest.upload.max.bytes` (16 MiB; a 413 the moment they exceed it, and
    a body past the bound plus the parts' overhead refused before it is parsed, so the memory a request takes stays
    bounded), the form's text fields as query parameters, the body absent; a non-multipart body on such an entry
    dispatches as usual, and a multipart body on an entry without the flag stays bytes. The parts are read by the
    runtime's own `Response.formData()` - no library. `AsyncHttpRequest.files()` reads them as `UploadedFile` (name,
    content type, size, tag, bytes), both exported. The LLM helper gains `llm.upload` behind `POST /api/llm/upload`
    (`resources/rest.yaml`, `rest.automation: true` in its `application.yml`): each file is saved under `uploads/`
    inside `llm.attachments.root` under a new name (`<id>-<the original name made safe>`, opened exclusively, never an
    overwrite) and the references returned - the `path` a later `llm.chat` call names in `attachments`, the kind by
    the first bytes else the declared type, the size, the SHA-256 the audit keeps and `attachable`, whether the model
    takes the file as it is or a conversion comes first; no file is a 400 by name, no root a 503 by name. Pinned by
    the shared vector file's upload cases, four tests over HTTP and `test/llm-upload.test.mjs`.

### Fixed

1. **The agent-question app keeps the first accepted decision when two devices decide one card at the same moment**
   (RFC-0014 step 5, the live drive of 2026-11-19), in lockstep with the Python pack. Both clicks pass the open check and
   reach the engine, which resumes at most once; the device that lost got `nothing waiting`, and the row took whichever
   outcome landed last - so a late 410 could overwrite the accepted decision and its operator. A decision's write now
   applies when the row is still open or when the engine accepted the decision (`state = 'answered'`), in the memory inbox
   and in `SQL_DECIDED` alike; a refused write answers the losing device with the row as it stands, and nothing is
   broadcast for it. The shared vectors are version 2 with the two-devices transition case, byte-identical with the Python
   pack and SHA-pinned. **Upgrade note:** none - the schema is unchanged.

2. **`graph.ingest` finds a node by an index on its key: the cost of a write no longer grows with the database (a
   field report), in lockstep with the Python pack (mercury-python #89).** The ingest matched each end of a
   relationship, and checked that the ends exist, by `key` without a label. A database index belongs to a label, so no
   index could serve those matches and the database read every node for each end: on Neo4j 5 with 180,000 nodes, 150
   relationships took 9.6 s through the Python twin's `graph.ingest`, which sends the same statements - at the edge of
   the default `tools.graph.timeout.ms` of 10 s - against 67 ms on 300 nodes, and an index on every label changed
   nothing. The node `MERGE` had no index either and read every node of its label. Now every node the ingest writes
   carries the label `_Ingested` beside its own, one uniqueness constraint `mercury_ingested_key` on
   `(:_Ingested {key})` gives the index, and the node `MERGE`, the check of the ends and the relationship `MERGE` all
   go through the label: the same 150 relationships take about 30 ms here, whatever the size of the graph. The
   constraint makes the key what the row says it is, unique across the graph: the same key under another label is a
   400 where it was written as a second node (and a relationship to that key reached both), and two ingests of one key
   at the same moment merge into one node. The first ingest of a process prepares the graph, each step in its own
   transaction: when the constraint is missing, every node with a `key` takes the label and the constraint is
   created; a key on more than one node is a 409 naming the query that lists them, a process without the privilege a
   503 naming the statement, a labelling over the deadline a 408 naming it, each before anything is merged.
   `graph.schema` leaves the label out; the `graph_query` row tells the model to find a node by key through it, and
   the `graph_ingest` row that a key names one node, so the two catalog files change, byte for byte as in the Python
   pack. A database that does not take Neo4j's constraint commands is labelled and matched by the label, with one
   warning, and its index is the installation's (driven on Memgraph). Pinned by five new tests and the gated live
   round trip, which now carries a node written before the label and the refusal of a second label; driven on Neo4j 5
   Community and Memgraph. **Upgrade note - READ:** the first ingest after the upgrade labels the nodes of an existing
   graph and creates the constraint, so the process's database user needs the privilege to create a constraint once,
   or an administrator runs the statement the README gives. A graph that holds one key on several nodes is refused
   with a 409 until the extra nodes are removed. A node written by `graph.write` is an end of an ingested relationship
   only when it carries the label `_Ingested` and a key. A query that listed a node's labels now sees `_Ingested`
   among them.

3. **The agent tools' address check and globs follow one rule in both packs, and a pattern is matched in bounded time
   (the code-quality round of 2026-11-29, in lockstep with the Python pack).**
   - *Addresses.* The web tools' address check read an IPv4-mapped IPv6 address written in hex (`::ffff:7f00:1`) as
     public, where the dotted spelling of the same address was loopback and the Python twin refused both; and its
     list of blocks was shorter than the twin's. Both packs carry one table now, the same text. An IPv4 address is
     refused inside the special-purpose blocks that are not globally reachable (the documentation, benchmarking
     and protocol-assignment blocks are new here) and the shared address space. An IPv6 address is reached only
     inside the global unicast block `2000::/3`, outside `2001::/23`, `2001:db8::/32`, `2002::/16` and `3fff::/20`:
     every other IPv6 address is refused, an IPv4-mapped one in any spelling among them. The table is read by the
     runtime's own subnet list (`net.BlockList`), so the module parses no address itself.
   - *Globs.* A pattern that ends in `**` returned nothing from `file.list` and `file.search`, and the twin's
     `Path.glob` read `**` differently from one Python version to the next. Both packs compile a glob by one
     grammar: `**` is any run of folders and, at the end of a pattern, everything beneath; a slash at the end names
     folders only; a symbolic link is an entry and is never descended into; `..` and an absolute pattern are a 400
     by name. A name is matched item by item, so the time is bounded by the pattern's length times the name's
     however many stars the pattern has - as a regular expression, three stars against a name of 1,500 characters
     did not finish in two minutes, with the event loop blocked - and the walk enters only the folders a pattern
     can still match beneath. The host patterns of `tools.web.allow` are matched by the same function.
   - *Smaller differences.* The HTML reader looks a name from a page up in its tables' own keys only
     (`&constructor;` gave the text of a function, and a `<constructor>` element was a heading); a crawl that
     starts on an address literal, or on a host written with a dot at its end, follows its links; an allowlist
     entry that starts with a class (`[ab].example.com`, which was read as the address `ab`) is a pattern, and one
     with a bracket that never closes is the pattern it spells, where it was a 500 at the first request;
     `file.write` under a file is 400 `<path> is not a directory`; a redirect to an address that cannot be read is
     a 400.

   **Upgrade note:** the agent tools are new in this release. For an application that ran them from `main`: an
   IPv4-mapped address, the documentation and benchmarking blocks, and every IPv6 address outside the global unicast
   block are refused unless `tools.web.allow.private=true` - on a network that reaches IPv4 sites through
   `64:ff9b::/96`, that includes every such site.

4. **The LLM helper reads a number, a duration and a page list by one rule in both packs, and a wrong
   `llm.transcript.audit.grace` or `llm.transcript.audit.retention` stops the start**, in lockstep with the Python
   pack. A number in a request or a setting was read by each pack's own reader: the Python twin took digits of any
   script and refused the JSON float `16000.0`, which this pack cannot tell from `16000` and accepted. One rule now:
   a JSON number with a whole value, or a string of the digits 0 to 9, with white space ignored around it (the 24
   characters both runtimes' trim take, so U+FEFF is no longer one of them here), at most 9007199254740991; a
   duration and a page list follow it, and the refusals keep their messages. The audit's grace and retention were
   read inside the save of a loop's closing turn - a 503 after the model had been called, the turn unsaved; they
   are read when the helper starts, and a wrong value stops the start by name as the other settings do. The shared
   vectors gain a `numbers` section of 98 probes. **Upgrade note:** a number above 9007199254740991 is a 400.

5. **ask-person and agent-question: one rule for a well-formed ticket, and one for a row id and a stream's
   cursor**, in lockstep with the Python pack. The packs answered a mangled ticket differently: this one accepted a
   stray character after a payload and answered 403 for a part that is too short, where the twin answered 400. A
   ticket is well-formed when it has its three parts, the payload and the signature are canonical unpadded base64url
   from start to end, and the signature is the 32 bytes of the MAC: anything else is 400 `Ticket is malformed`, and
   a well-formed ticket whose MAC does not verify is 403 `Ticket signature is invalid`. A second spelling of a valid
   ticket - one that differs only in the unused bits of a last character - was accepted by both packs and is a 400.
   In agent-question `Last-Event-ID` went through `Number()` (`1.0`, `1e3` and `0x10` passed); both packs read 1 to
   19 digits from start to end, at most 9223372036854775807, and answer the 400 that was there for anything else;
   above 2^53-1 the id is carried exactly, as a `BigInt`. The shared vectors are `ask-person-vectors.json` version 3
   (146 cases) and `agent-question-vectors.json` version 4 (111 cases), byte-identical with the Python pack.
   **Upgrade note:** none for a ticket the pack issued or an id it returned.

6. **REST automation and the host: an entry's flags as the Java engine reads them, the upload bound in bytes, a
   limit on a request body, and the engines' error body where the host answered its own**, in lockstep with the
   Python pack.
   - A flag of an entry (`tracing`, `stream`, `upload`) was on only for the YAML boolean, so `tracing: "true"` and
     `tracing: ${TRACING:true}` stayed off without a word. The boolean or the text `true` in any letter case turns
     it on, as in the Java engine; `false`, no value and an empty one leave it off; any other value, which the
     engine reads as off silently, fails the start: `rest[N] 'tracing' must be true or false`. How the
     file's scalars are read is Fixed 10: by YAML 1.2.2, so `yes` and `on` are text.
   - The upload bound counted a text field by the length of its text; each field counts as the bytes of its part in
     the body. A body past the bound is let go by unread, so the client takes the 413 instead of a broken
     connection.
   - `: ping` was written into the body of a stream that is not Server-Sent Events when the idle timer fired a
     moment before the clock reached the deadline. A keep-alive is written only when a keep-alive interval has
     passed.
   - A reply the serializer refuses is 500 `Reply cannot be rendered` in the engines' error body, with the edge's
     `http.request` record, and a streamed segment fails the stream in band; it was the host's catch-all 500 with
     no record, and a stream was destroyed.
   - A request body had no limit. The host reads at most 16 MiB into memory, as the Python pack does: a body over
     it is 413 `Request body exceeds 16777216 bytes` in the engines' error body, and an envelope on
     `POST /api/event` without REST automation.
   - A part of an upload that is multipart itself is 400
     `Upload takes text fields and files, not a nested multipart part`; it was delivered as a text field, or as a
     file of that type. An upload whose parts do not follow the boundary its content type declares is a 400.

   **Upgrade note:** an entry whose flag is written as anything but `true` or `false` stops the start - write `true`
   or `false`. A request body over 16 MiB is refused; a file upload keeps its own bound, `rest.upload.max.bytes`.

7. **The agent tools: one reader of a URL and of `robots.txt` in both packs, a search by regular expression that
   ends at a bound, and settings read by one rule.** The web tools read a URL with each runtime's own reader, and
   103 of 210 probe URLs came out differently in the two packs: `http://0177.0.0.1/` was 127.0.0.1 here and was
   kept by the Python twin, and one page was fetched once for each spelling of its link. Both packs now take a URL
   apart by one set of rules and write it back in one form - `http` or `https`, no credentials, a host that is a
   name, an IPv4 address in dotted decimal or an IPv6 address in brackets, a port in the digits 0 to 9, the path and
   the query percent-encoded one way and without `.` and `..` segments, at most 8192 characters - refuse anything
   else by name, and ask a site for exactly what was checked. `robots.txt` is read by RFC 9309 with the same reader
   in both packs, and a rule is matched part by part between its stars, so its time is bounded by its length plus
   the path's: as a regular expression, a rule of four stars against a path of 200 characters took 14.9 seconds on
   the event loop. `file.search` with `regex: true` runs the expression in a worker thread that is ended at
   `tools.file.search.timeout.ms` (10 s by default) with a 408 - `(a+)+$` against forty letters did not finish, with
   the event loop held - and a literal is a substring test in the host, by the tools' own linear search when it is
   long. Smaller: `graph.ingest` keeps a property named `__proto__`, which was dropped without a word; a walk looks
   at 20,000 entries at most and says `truncated`, and reads a folder only as far as it goes; the port of an
   allowlist entry and a page number are the digits 0 to 9; a number argument above 9007199254740991 is a 400; a
   `tools.*` setting that is no number or no switch stops the start by name, and a time in milliseconds is at most
   2147483647, where a longer one fired after a millisecond. **Upgrade note:** a host outside letters, digits,
   hyphen, dot and underscore is refused, so an internationalized name is written in its `xn--` form; a URL in a
   result is in the one form and may be spelled differently than before; a switch written `yes`, `on` or `1`, and a
   number written with a point or an exponent, stop the start; a workspace of more than 20,000 entries is listed
   and searched up to there; a search by regular expression answers a 408 at its bound.

8. **The LLM helper reads its settings when it starts, and a switch, a time in milliseconds and a page list by one
   rule.** A wrong `llm.provider`, `llm.backend`, `llm.max.tokens`, `llm.timeout.ms`, `llm.max.retries`,
   `llm.effort`, `llm.fallbacks`, `llm.transcript.ttl` or `llm.transcript.retention` was refused by the first
   request that needed it. A start-up step now reads them, and builds the transcript store when one is named, so a
   wrong one stops the application by name (`llm.helper cannot start - llm.max.tokens must be a whole number >= 1`);
   the attachment limits and the audit's sweep and switches are read by their own steps. A switch
   (`llm.log.batches`, `llm.transcript.audit.single`, the two `ssl` keys) is `true` or `false`: `yes`, `on` and `1`
   were read as off without a word - TLS written `yes` was no TLS - and now stop the start. A time in milliseconds
   is at most 2147483647: from 2147483648 a timer fired after a millisecond, and 4294967296 was a `RangeError`. The
   audit's retention is at most `1000000d`: a longer one wrote an expiry with a five-digit year, or raised. A port
   is at most 65535. In a page list white space is ignored around a number and refused inside one: `"1 3"` was
   page 13. A path is blank by the same 24 characters in both packs, so one of only U+FEFF is a name. The shared
   vectors gain `switches` (22 values) and `start` (47 cases). **Upgrade note:** a deployment with a wrong value it
   never exercised no longer starts; `llm.transcript.store: redis` without its client stops the start, where it was
   a 503 on the first loop turn; an empty `llm.transcript.audit.postgres.ssl` is its default, TLS on, where it was
   off; `"1 3"` as pages is a 400.

9. **ask-person and agent-question: one reader of a time, a number, a duration and a switch, a signed payload with
   one spelling, and a row that keeps every digit.** A time without an offset was local time here and UTC in the
   Python twin, and each pack took spellings the other refused - 30 February was 2 March here; a time is now a
   date, `T`, a time to the minute or the second, and `Z` or an offset, read to the millisecond by one rule, for
   `requested_at`, a wait's `expires_at` at the intake and the transcripts' `before`. A `ttl` whose expiry is past
   the year 9999 wrote `+010002-...` or raised `RangeError`; it is a 400, `ttl must end before the year 10000`.
   `turn`, `ttl`, `GET /questions`' `since`, `before` and `limit`, and every setting follow the number and duration
   rule, where a value above 2^53-1 was rounded; a switch that is neither `true` nor `false` stops the boot, where
   `ask.enabled: yes` was on and `ask.audit.postgres.ssl: no` was read as on. The bytes under a ticket's signature
   must be the canonical JSON of its five fields: both packs took other spellings, and agree with a reference on
   200,074 generated payloads now. A graph named `constructor`, `toString` or `__proto__` is looked up among the
   configured graphs only, where the page answered 200 and the reply a 502. A row id or a sequence above 2^53-1 is
   held as a `BigInt` and written with every digit in a page, a stream's event and the record: two such rows
   collided after rounding, and a waiting call's input with such a number was not recorded at all. A setting that
   sets a timer is at most 2147483647 ms - the sweep ran 178 times in 200 ms with `30d` - a port at most 65535, a
   `turn` at most 2147483647, the record's column; a required text is blank by the same 24 characters in both
   packs. **Upgrade note:** a time without an offset, with white space around it or with a lower-case `t` or `z` is
   a 400; `"2 d"` with a space before its unit is refused; `ask.enabled` and the `ssl` switches take `true` or
   `false` only, and an empty `ask.enabled` is its default, on, where it was off; a ticket minted outside the packs
   with another JSON spelling is malformed; `turn` as text digits (`"2"`) is taken; a row past 2^53-1 holds a
   `BigInt`, which plain `JSON.stringify` refuses.

10. **Every YAML file is read by YAML 1.2.2 in both packs, and a setting of the host by one rule (the maintainer's
    ruling of 2026-11-29).** The configuration file was read by each pack's YAML library - this pack's reads YAML
    1.2, the Python twin's PyYAML YAML 1.1 - and 130 of 239 probe scalars came out differently through the two
    packs: `yes` was text here and a boolean there, `010` was 10 and 8, `1e3` a number here only, `16_000` and
    `1:30` numbers there only, and `info.app.version: 1.0` read `1`. One reader per pack now resolves a plain
    scalar by the core schema of YAML 1.2.2: `true` and `false` are the booleans, `010` is 10, `0o10` is 8, and
    `yes`, `on`, `16_000`, `1:30`, `0b101`, a date and the merge key are text or an ordinary key. It reads
    `application.yml`, `rest.yaml`, `app-log-context.yaml` and the MCP binding's file; `rest.yaml` no longer takes
    `yes` and `on` as booleans, as it did since Fixed 6. A reference written from the specification agrees with
    both packs on 239 probes, and on 126,316 generated scalars but for what the two parsers take differently
    before a scalar is resolved. An integer is exact at any size, a `BigInt` above 2^53-1, and as text a float
    keeps its point. A key with no value takes its default, and so does one whose references leave it empty
    (`'${NAME:}'`), as in the Java engine; a `${key}` reference sees a `-D` or `set` override, and resolves only
    the environment's own variables, where `${constructor:x}` gave a function; a reference that leads back to
    itself is logged and has no value, where it overflowed the stack. A setting of the host that is no number, no
    duration or no switch stops the start by name instead of being read as a default or as off: `rest.automation`,
    `rest.server.port`, `rest.upload.max.bytes`, `event.stream.keep.alive`, an entry's `timeout`, `otel.forwarding`
    and `app.log.context`. The guides say how a file is read and recommend YAML 1.2.2 to whoever writes one - a
    developer or an AI assistant - with the spellings the Java engine's YAML 1.1 reader takes another way
    (Configuration Reference, the AI agent guide's checklist, `llms.txt`). **Upgrade note:** a switch or a flag
    written `yes` or `on` stops the start - write `true` or `false`; `info.app.version: 1.0` reads `1.0`; a number
    above 2^53-1 in a file is a `BigInt`; a file with a tag such as `!!binary` or `!!timestamp` does not load. An
    entry's `timeout` that is no duration stops the start, where it was the default, and `1h` is an hour held to
    the five-minute cap, where it was the default too.

11. **REST automation and the host: an upload is read by the pack's own reader, the same in both packs; an edge
    failure is the failure the caller sees; a name every object carries is a name like any other.** The two packs
    read a `multipart/form-data` body with their web framework's reader and differed on a file without a content
    type (`text/plain` here), a field that is not UTF-8 (replacement characters here), a declared ISO-8859-1, a part
    without a name, an empty filename and a transfer encoding. `parseUpload` now reads the body in both packs,
    pinned by 76 shared cases that run over the reader and over HTTP: a file without a content type is
    `application/octet-stream`; a text field is UTF-8, or the ISO-8859-1 or US-ASCII its part declares;
    `filename*` and `name*` are taken as RFC 5987 writes them, which some HTTP clients send for a name that is
    not ASCII; a part whose transfer or content encoding changes its bytes is refused by name. A query
    parameter, a form field, a cookie, a header, a path parameter or an upload field named `constructor`,
    `toString` or `__proto__` is read as the caller sent it: `?constructor=c` parsed as `[null, "c"]`, and
    `__proto__` was dropped. The client's `request()` and `send()` return an edge's JSON error as the failure it
    carries, as `stream()` did. A reply the wire codec refuses on `POST /api/event`, and a static-content filter's
    reply that cannot be rendered, are the engines' 500 `Reply cannot be rendered`, with the edge recorded at 500,
    where the codec's own message was sent and no record was left. A traced request the edge refuses while it
    reads the body leaves its record, as the Java engine's edge does. A timer is held to 2147483647 ms, the
    longest delay the runtime's timers take: an `x-ttl` above it was a 408 at once. **Upgrade note:** a part with
    `Content-Transfer-Encoding: base64` was decoded and is refused; a file's content type is as the part wrote it,
    no longer in lower case.

12. **The agent-question UI's bundle carries the license notices of the packages compiled into it.** The bundle in
    `extensions/agent-question/resources/public`, built in `extensions/agent-question-ui` and committed in both
    packs, compiles in six npm packages of other parties - React, `react-dom`, `scheduler` and `jwt-decode` under
    the MIT license, `oidc-client-ts` and the Material Design icon paths of `@mdi/js` under the Apache License
    2.0 - whose licenses ask for the notice to accompany every copy. The minified chunk carried none.
    The UI's build now writes them to `assets/THIRD-PARTY-LICENSES.md` (Vite's `build.license`), one entry per
    package with its version, its license and the license text, and the deploy brings the file into both packs
    beside the chunk. No other file of the bundle changed. A test in `test/agent-question.test.mjs` holds the
    bundle to an entry for every dependency the UI declares. **Upgrade note:** none - an application that copies
    the bundle out of the repository copies the file with it.

### Changed

1. **The agent-question app reads the question record and writes nothing: the backend of the React UI (RFC-0014
   round 4, section 21.3; build plan step 10), in lockstep with the Python pack.** Its own inbox (`question_inbox`,
   `schema/`, `dev/`) is gone: the main flow's recorder writes the `question` table and this app reads it under a
   reader's role (`question.store: postgres`, the audit store's connection keys under `question.store.postgres.*`;
   `memory` for the tests, where nothing writes it at run time). The intake `agent.question.inbox` checks the event and
   wakes the feed, which reads the record's change sequence every `question.poll` (1 s) or at once on a wake-up and tells
   every connected device; `GET /questions?before=<seq>&limit=` pages the history newest first for an infinite scroll
   beside the replay's `since`; `GET /transcripts` and `GET /transcripts/{conversation}` browse the transcript audit
   store (the conversations newest first, by time, correlation id or graph; one conversation with its turns);
   `GET /questions/config` tells the UI the auth mode, the title and, under `oauth2`, the issuer, the public client id
   (`question.auth.oauth2.client-id`), the scopes and the audience. The click posts to the reply endpoint as before and
   answers with the row as the recorder then left it; `POST /questions/{id}/seen` is gone with the `seen` state (an
   advice has no state - whether a person read it is the device's), and `question.sweep` with the sweeper (the
   recorder's). Identity is `none` or `oauth2` (`proxy` removed, R12). The shared vectors are version 3: `intake_cases`,
   `click_cases` and `feed_cases`; the development page loses its Seen button and stays the fallback until the React UI
   lands.

2. **The reply endpoint's identity modes are `none` and `oauth2`; `proxy` is removed (RFC-0014 round 4, R12: the field's
   installations use 3-legged SSO and OAuth 2.0 access tokens), in lockstep with the Python pack.** The reply page signs a
   person in itself under `oauth2`: `GET /ask/{ticket}` is now a shell whose script reads `GET /ask/config` (the auth mode
   and, under `oauth2`, the issuer, the public client id `ask.reply.auth.oauth2.client-id`, the scopes
   `ask.reply.auth.oauth2.scopes` and the audience - no secret, since a public client has none), runs Authorization Code
   with PKCE against the issuer when asked to, keeps the token for the tab, and reads the wait from
   `GET /ask/{ticket}/wait` - the re-advice of the engine, never a resume, now a JSON endpoint under the same identity as
   the reply - before it renders the form and posts the decision with the bearer. A ticket that cannot be used is still
   told so on the page itself, before any sign-in. `ask.reply.auth.header` is gone with the mode; a channel app's bearer
   with `decided_by` works in every mode as before.

3. **The agent-question page separates what waits from the history (Eric, 2026-11-19), in lockstep with the Python
   pack.** A sticky header carries the person's name and the count of open cards (also in the tab's title); *Waiting for
   you* lists the cases with an open card - a wait to decide or an advice to read - newest activity first; *History* is a
   scrollable panel with the closed cases, newest first, that keeps its scroll position while new cards arrive. The page
   is byte-identical with the Python pack's. The agent-question app of each pack is the backend - the inbox, the endpoints,
   the stream - and the front-end that will replace this page, a small React app, is on this pack's backlog
   (`memory/open-threads/thread-agent-question-react-ui.md`): one front-end for both backends, maintained here (Eric,
   2026-11-19); the Python pack points to it.

4. **The agent-question app generates no page: `GET /questions/app` is retired, in lockstep with the Python pack.** The
   React UI's bundle is committed in `extensions/agent-question/resources/public` and served by the host at the root
   (`static.html.folder`); the engines' actuator endpoints stay at their paths beside it - a host path always wins over
   a file - so Kubernetes probes and operations work unchanged. The test checks the committed bundle is there and served
   (`/`, the hashed script and stylesheet, `/favicon.svg`) and the five actuator endpoints answer beside it.
   **Upgrade note:** open `http://127.0.0.1:8092/` instead of `/questions/app`.

5. **`web.crawl` accepts a relative `include`**, in lockstep with the Python pack: a prefix that does not start with `/` matches
   anywhere in a link's path, since a model names a section as `guides/` as often as `/guides/` (the live drive of the
   Playground's `site-notes` graph showed a crawl returning the start page alone). The README's Event-over-HTTP example lists
   one route per entry - the engines' map takes no comma-separated list.

6. **CI runs the tests on Node 26, the current LTS, and the package's floor is `node >= 22`, the oldest maintained LTS
   (Eric, 2026-11-17: Node 20 is end of life).** The agent tools' directory walk is in-house (`compileGlob`): the in-house
   matcher reads a pattern as the Python pack's `Path.glob` does and never descends into a symbolic link.

7. **A `-D` override value is resolved with the same `${ENV_VAR:default}` substitution as a file value - the engines'
   change of the same day.** `AppConfig.get` returned an override as written, so a key moved from `application.yml` to
   a `-D` flag silently lost its substitution and a credential had to travel on the command line in clear. Now the value
   of a `-D` override (and of `appConfig().set`) - an environment variable with a default, or a reference to another
   configuration key - is resolved the way a file value is, at read time, so `-Dkey='${ENV_VAR}'` keeps the secret out
   of the process list and container `args` arrays, which do no shell expansion. In lockstep with the Python pack.
   **Upgrade note:** a `-D` value that relied on a literal `${...}` is now resolved, as a file value always was; an
   unresolved reference without a default is no value, as in a file.

8. **The transcript audit store's PostgreSQL pool sets a server-side `statement_timeout` from
   `llm.transcript.audit.postgres.timeout.ms`, beside the client's `query_timeout`.** The live drive of 2026-11-17
   (mercury-composable `docs/test-reports/transcript-audit-live-drive.md`) showed a stopped database failing a write by
   type within the connection timeout, as designed, but a paused one - a TCP black hole - holding the pooled connection's
   statement, and with it the audit function's mailbox, for the outage's length. The statement now times out on the
   server after the same `timeout.ms` as well, so a stalled database behaves like a stopped one: a logged failure,
   repaired by the sweep. In lockstep with the Python pack. **Upgrade note:** none.

9. **The CI workflows' actions run on Node 24, in step with the engines (mercury #418).** GitHub's runners have retired
   the Node 20 runtime that `actions/checkout@v4`, `actions/setup-node@v4` and `actions/setup-python@v5` declare, and
   run them on Node 24 with a deprecation warning. An action declares its own runtime, and Node 24 is the newest GitHub
   offers, so all three move to v7. The tests still run on Node 26: `node-version` sets what the job's own steps use,
   not the runtime an action runs on. In lockstep with the Python pack. **Upgrade note:** none - CI only; nothing in the
   package changes.

10. **The ask-person and agent-question extensions serve their pages, endpoints and the device stream as `rest.yaml`
    entries - the first adopters of REST automation in the pack (RFC-0018's open question on the hand-mounted routes;
    Eric's direction of 2026-11-25), in the same shape as the Python pack (mercury-python #87).** Each extension gains a
    `resources/rest.yaml` and turns `rest.automation` on in its `application.yml`; the handlers behind
    `Platform.addRoutes` are gone, replaced by private functions of the process that read the engines'
    `AsyncHttpRequest` map (`ask.page`, `ask.wait`, `ask.reply`, `ask.config`; `question.config`, `question.list`,
    `question.events`, `question.decide`, `transcript.list`, `transcript.show`), and who is asking is resolved once by
    the entries' authentication functions (`ask.identity`, `ask.reply.identity`, `question.identity` - the configured
    mode, the channel app's bearer, `decided_by`) and read from the request's session map (`who`, `via`). The device
    stream, `GET /questions/events`, is a streaming entry: an interceptor opens it at once with a day's idle allowance
    (the head's `x-ttl`) and follows the feed from a task of its own, so the devices never hold the function's
    workers; the entry's response header block adds `X-Accel-Buffering: no`; the stream ends at the application's
    shutdown as before. Two host changes it needed: a keep-alive comment that cannot be written ends a stream and
    closes its sink (a device that left was otherwise held until the idle allowance), and
    `EventStreamWriter.connected` tells a long-lived producer that nobody listens - the pack's counterpart of a Java
    producer's `po.exists(replyTo)` (`EventBus.hasSink` beneath it). `Platform.addRoutes` stays as the escape hatch for
    what an entry cannot express (a WebSocket). **On the wire:** an error is the engines' standard body -
    `{"status", "message", "type": "error"}` - where the handlers sent `{"type", "message"}` (the ticket's `expired`
    and the engine's `nothing-waiting` bodies are unchanged), so a client reading `type` and `message` sees no
    difference; the stream's frames carry the `question` event name and the row (whose `seq` is the cursor, as the
    React UI already reads it) and no `id:` line, which the engines' SSE dialect has not; the JSON the UI reads keeps
    its nulls (an advice's `state`, a silent engine's `status`), which the functions serialize themselves because the
    engines' renderer omits a null; a known path under another method is 405 and an unclaimed path the engines' 404.
    **Upgrade note:** an installation that reads these endpoints with its own client sees the error body gain
    `status`; nothing else changes.

11. **`EventStreamWriter` closes itself when its reply address no longer takes a segment** - the request completed,
    timed out or the client disconnected - so a long-lived producer that checks `closed` between segments stops with
    its consumer instead of writing into the void (the engines' object stream fails a write to a closed stream). A
    write after that is dropped as any write after `close()`. Beside it, `connected` (above) asks the question
    before a write.

12. **Code quality: the findings of a local SonarQube round (2026-11-29) on this release's code, with no behaviour
    change** - in lockstep with the Python pack. The 29 functions above the cognitive-complexity threshold of 15 are
    split along their natural seams, every check in the order it ran and with the message it wrote, so the shared
    vector files pass unchanged: in the built-in agent tools the glob walk, the file search, the page ranges, the
    HTML reader's start tag and tokenizer, the host rules, the address ranges, the crawl, the value renderer, the
    ingest plan, the schema, the boot and `describe`'s states; in REST automation the stages of a request (its
    trace, its body, its request model), an interceptor's reply, a stream's head and segments, a built-in's wait and
    headers, the static-content filter, an entry's service and methods and the response mapping;
    `AsyncHttpRequest.toMap`; the attachments loader; the ask-person and agent-question validators. The 21 functions
    of the LLM helper that use nothing of the helper they were nested in are functions of the module. Five
    expressions whose time could grow with the square of their input are linear and answer the same on every input:
    the trailing slashes of a base URL (ask-person, agent-question) and, in the agent tools, the trailing dots of a
    host name, the newlines around preformatted text, a robots.txt comment and the tag at a `<`. The sorts of
    ask-person take the explicit code-unit comparator the other extensions use, so a ticket's canonical JSON is byte
    for byte what it was. The idiom findings are taken where they mean the same (`Number.parseInt`, `String.raw`,
    `replaceAll`, `toReversed`, `.at()`, an optional chain, class fields). A finding kept on purpose says why on its
    line (`// NOSONAR - ...`): an `await` that is sequential by design - a running total, the statements of one
    transaction, a paced scan, a cursor - the helper's JSON form of a content block, and the two bindings `reset()`
    replaces in agent-question. **Upgrade note:** none - `CRAWL_RESULT_MAX_CHARS` of the agent tools is a constant
    now; its test hook `setCrawlResultMaxChars` works as before.

13. **The copyright line of `LICENSE` names Accenture Technology, the holder that `author` in `package.json` already
    names.** It said Accenture. Accenture is the organization and Accenture Technology its technology arm; the five
    repositories of the Mercury family changed the line together. **Upgrade note:** none.

### Documentation

1. **The documentation site gains the REST Automation guide, and the references follow, in lockstep with the Python
   pack.** `docs/guides/rest-automation.md` is the narrative of `rest.yaml` in the pack: turning it on, the file as
   the router, the function behind an entry with the `AsyncHttpRequest` accessors and the reply rules, what the edge
   does, the authentication function and the session map, streaming entries (the idle allowance, the keep-alive, a
   long-lived producer's `connected`), the bounded upload, the `static-content` block, the default entries and the
   precedence, what a pack refuses and defers, the shipped examples and how to test an entry. The HTTP Surface
   Reference gains the entries' behaviour, the Configuration Reference the keys (`rest.automation`,
   `yaml.rest.automation`, `rest.upload.max.bytes`, the three `http.*.header` names, `event.stream.keep.alive`), the
   AI Agent Guide a pre-write checklist with a minimal entry and function, the site index and `llms.txt` their
   entries. **Upgrade note:** none.

## 4.12.30 (2026-11-16)

The catch-up round with the engines: the pack moves from 4.12.21 to 4.12.30, the number the Java engine released on
2026-11-05 and the Rust port caught up to (a version names content, not a cadence; a pack catches up when functionality
crosses from the engine to the language packs) - in lockstep with the Python pack. This release carries the pack's half
of the engines' agent loop (ADR-0033): `llm.chat` serves one model turn of `llm.run` with the transcript in the helper's
own store, in memory or on Redis (Added 2); the LLM helper reaches Claude through AWS Bedrock as well as the Claude API
(Added 1); and the new MCP binding, `extensions/mcp-binding/`, declares a tool of an MCP server as a composable function
with the digest of its input schema pinned in code (Added 3) - all driven live end to end from the Java engine through
this pack (`docs/test-reports/agent-loop-live-drive.md` and `agent-tool-use-live-drive.md` in the engine repository).
The host leaves the trace records a Java or Rust callee leaves, so a span lineage stays continuous from an engine into
this pack (Changed 4); `preload` takes route aliases (Added 4); the JSON log presentations label the emitting logger
`source` (Changed 5). The published package keeps its two runtime dependencies and no LLM or MCP SDK. **Upgrade notes:**
the LLM helper lives in `extensions/llm-helper/` (Changed 2), and the `resources` folder is resolved next to the
application file, never in the working directory (Changed 1).

### Added

1. **AWS Bedrock as the LLM helper's second backend (`llm.backend: 'bedrock'`).** The helper reaches the same Claude models
   through the SDK's Bedrock client (`@anthropic-ai/bedrock-sdk`, installed beside `@anthropic-ai/sdk`), signed with the AWS
   credential chain through IAM (`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, a profile, a role) or a Bedrock API key in
   `AWS_BEARER_TOKEN_BEDROCK` - no vendor API key, the platform-mediated access an enterprise security policy asks for. The
   region comes from `llm.aws.region` or `AWS_REGION`, and without one the helper answers `503 AWS region missing` instead of
   starting a call. A bare model id is sent with the `anthropic.` prefix and an id already spelled for Bedrock as written;
   server-side refusal fallbacks are never sent there (Bedrock offers none); a call whose credential chain is empty is a
   `503 AWS credential missing` by name. `llm.health` reports `region` beside `backend` and `model`, and its check resolves the
   credential chain the way a call would, without spending a token. Bedrock serves Claude on two surfaces and an account may
   be enabled for one only: `llm.aws.api` selects `mantle` (the default, the Anthropic-shaped endpoint with the prefixed ids)
   or `runtime` (the classic one, every model id sent as written - an inference profile id as the account lists it), and
   `llm.health` names the surface. Certified live on 2026-10-14 against an enterprise account, negative controls first (a
   wrong secret a 401 by name, no credential a 503 by name), then a chat reply, a structured verdict and a progressive stream
   on Haiku 4.5 through the runtime surface, from both packs and through the Java engine's shipped triage graph and streaming
   relay (the engines' `docs/test-reports/llm-helper-certification.md`, Scenario 8, and this pack's own report). The routes and the contract are unchanged: the shared
   vector file gains five Bedrock cases (68), byte-identical with the Python pack, and the Bedrock clients, their region and
   credential checks are pinned by unit tests. **Upgrade note:** none - the Claude API backend is the default and behaves as
   before; `llm.backend` now also accepts `bedrock`.
2. **The loop contract: `llm.chat` serves one model turn of the engines' agent loop (RFC-0011)** - the twin of
   mercury-python #47. A request that carries `tools` is a turn of `llm.run`, the agent loop of the Java and Rust engines,
   which dispatches each tool call to a composable-function route. The transcript stays in the helper's own store and the
   loop holds a reference to it: the first turn returns `conversation` and `turn`, a later turn sends them back with
   `results` (`[{id, output}]` or `[{id, error}]`), and the helper appends the one `tool_result` message, in call order, and
   the model's turn exactly as the API returned it, thinking blocks included. The reply carries `status` (`done`,
   `tool_use`, `refusal` or `cap`), `calls [{id, name, input}]`, the cache usage, and `cap` (`max_tokens` or `context`) for
   a cut-off turn, whose calls never run. A stale turn count, or a turn on a run that has ended, is a 409, and each write is
   a compare-and-set on the count, so a duplicated turn can never fork a conversation; an ended or expired one is a 404.
   The model is pinned at the first turn, server-side refusal fallbacks are never sent on a loop turn, and the helper
   places the cache breakpoints. `llm.transcript.store` names the store: `memory` for one process, `redis` for any number
   of replicas (the `redis` package, a dev dependency here like the SDK; one hash per conversation under
   `transcript:{conversation}` and the Python twin's Lua compare-and-set, so the two packs can share one Redis; a
   connection from the `llm.transcript.redis.*` keys, a command timeout and no offline queue). Every write sets the
   record's time to live to the turn's `ttl` (default `7d`), and a run the model ends takes `retention` (default `0`,
   which deletes the record). The shared `test/vectors/llm-loop-vectors.json` (66 cases), byte-identical with the
   Python pack, runs on the memory store, a Redis fake, and a live Redis when `LLM_TRANSCRIPT_REDIS_URL` names one.
   **Upgrade note:** a request without `tools` behaves as before. `tools`, `conversation`, `turn`, `results`, `ttl` and
   `retention` are now fields of the loop contract: on `llm.chat` they need `tools`, and on `llm.stream` any of them is a
   400. A loop turn needs `llm.transcript.store`; the sample configuration sets `memory`.

3. **The MCP binding: `extensions/mcp-binding/`, a composable function per MCP tool (RFC-0011 / ADR-0033, build plan
   step 4; the declaration shape of the engines' `draft-design-specs/agent-tool-use.md`, 2026-11-16)** - in lockstep with
   the Python pack. A library and a function host on the official MCP SDK (`@modelcontextprotocol/sdk`, a dev dependency
   of this repository and the app's own dependency outside it). A tool of an MCP server is declared where every route is
   declared, in the code: `const render = bind('mermaid', 'validate_and_render_mermaid_diagram', { schemaSha256: '5ae6…' })`
   names the server, the remote tool and the SHA-256 digest of its input schema in canonical JSON and returns the tool as
   an async function, and an ordinary `preload` function (`mermaid.render`) calls it - passing the arguments through,
   shaping them or adding behaviour around the call. A route names the capability, never the transport: a tool may start
   as an MCP tool and later be implemented another way, and the graph must not know. Servers are named in
   `resources/mcp-servers.yml`, each with what is environment-specific: its transport (`stdio` with a command this process
   starts, or `http` with a streamable HTTP URL), its credential references (`${VAR}` placeholders resolved from the
   environment at boot, never logged; a stdio subprocess gets the SDK's default environment plus the variables listed) and
   its call timeout. Boot connects every server a function binds a tool of, before the host listens, lists its tools and
   refuses to start - by name - when a bound server is not configured, a bound tool is missing or its schema no longer
   matches the pinned digest, so a server-side change stops a deploy instead of reaching a model at run time; a configured
   server nobody binds is not connected. A function's body is the tool's arguments (a map, else a 400); its reply is the
   server's structured content, else the text of its content blocks; a result marked `isError` is a 400 carrying the
   server's text (the agent loop returns it to the model as that call's error), a slow call a 408, a protocol failure a 502,
   a server not connected a 503. `node mcp-binding.mjs describe [server]` prints each tool's digest, the `bind` line to
   paste and a catalog row for the graph, for the developer to review: the model reads the graph's descriptions, never the
   server's. `mcp.health` reports each connected server and how many tools its functions bind. Out of the box the default
   server file names the public Mermaid Chart MCP endpoint and the extension's `mermaid.render` binds its one tool, so the
   binding starts and serves a tool with no credential. The shared vector file `test/vectors/mcp-binding-vectors.json`
   (version 2; the Python twin runs the same bytes) pins the digest, the verification of declared bindings and the result
   mapping; the rest of the tests drive a fixture MCP server of this repository over both transports. The first shape of
   this binding (built 2026-11-14, before any release) read a `tools` allowlist under each server and registered each
   tool's route at boot as an alias of a private `mcp.tool` function; it is gone, and a leftover `tools` key is refused by
   name. **With it, `Platform` gains `onStartup(callback)`, `onCleanup(callback)` and `shutdown()`** - async callbacks run
   before the host listens and at shutdown (SIGINT and SIGTERM are handled only when a cleanup callback is registered), the
   place for an extension's asynchronous boot work; the routes a callback registers are announced with the others.
   **Upgrade note:** none - nothing changes for an application that registers no callback.
4. **Route aliases: `preload` takes one route name or a comma-separated list** - in lockstep with the Python pack.
   `preload('hello.declarative, hello.world', { instances: 10 }, handler)` registers the same function under every name
   with the same `instances` and visibility - the Java engine's `@PreLoad(route = "a.b, c.d")` and the Rust port's
   `#[preload(route = "a.b, c.d")]`; before, the function took one name and a list failed as an invalid route name. The
   value is split on commas and whitespace as the Java engine splits it, empty segments are dropped, every name is
   validated and a repeated name counts once; a value with no name is refused with the engine's words (`missing service
   route(s)`). Each alias has its own mailbox and workers, its own line in the startup log and its own row in
   `/info/routes`, and a handler reads the name it was called as from `getTrace().route`, the engines' `my_route`.
   `FunctionRegistry.register` still takes one route, as the engines' `Platform.register` does; `splitRoutes` is
   exported beside `validateRoute`. The demo app shows it: `hello.world` is an alias of `hello.declarative`.
   **Upgrade note:** none - a single route name behaves as before.

### Changed

1. **The `resources` folder is the one next to the application file; the working directory is never searched.**
   `mercury-serve app.mjs` (`node dist/src/cli.js app.mjs` in this repository) reads `resources/application.yml`
   (`.yaml`, `.properties`) beside `app.mjs`, wherever the command runs from, and an application that starts the
   platform itself resolves the folder beside the script Node ran - the engines' classpath convention: the configuration
   travels with the application and does not depend on the launch directory. Before, the working directory was searched
   first and the application's folder only as a fallback, so a stray `resources/` in the launch directory could shadow
   the application's own. `--config <file>` still names another file; the companion `app-log-context.yaml` follows the
   same folder; `appConfig().source` is now the absolute path of the file found and `appConfig().resourcesDir` names the
   folder; the startup log reports `Configuration: <path>`. **Upgrade note:** an application that kept `resources/` in
   the working directory with its application file elsewhere passes `--config`, or moves the folder next to the file.
2. **The LLM helper graduates from an example to an extension: `extensions/llm-helper/`.** It is no longer a sample to copy
   but a function host an installation runs to give its engines an LLM, so it moves out of `examples/`, which keeps the
   demo app - in lockstep with the Python twin (mercury-python #46). The files, the routes, the contract and the
   configuration keys are unchanged; the npm package ships neither folder. **Upgrade note:** start it as
   `node dist/src/cli.js extensions/llm-helper/llm-helper.mjs` in this repository; a script or a deployment that names
   the old path changes it.
3. **The Scope allows one subprocess: an MCP server reached over stdio (2026-11-03)** - in lockstep with the Python twin
   (mercury-python #49). A function still runs in the pack's own process. The pack may run a stdio MCP server as its child
   process, which is the reason the MCP clients of the engines' agent loop (RFC-0011) live in the language packs and not
   in the engines. Nothing starts one yet: the stdio MCP binding is a later step. The README's Scope also says the LLM
   helper is an application on the package, whose `llm.chat` is a stateless chat or a loop turn with a configured
   transcript store. **Upgrade note:** none.
4. **Tracing: the host leaves the records a Java or Rust callee leaves, so a span lineage is continuous from an engine
   into the pack** - in lockstep with the Python twin. A live drive of the engines' agent loop through both packs
   (2026-11-14) found the pack legs absent from the trace: the calling engine's HTTP client leg is in `skip.rpc.tracing`
   by default and the host suppressed its own record for every RPC-served execution, so `llm.chat` and an MCP binding's
   route appeared only as time inside the engine caller's span. Now a traced call arriving at `/api/event` leaves
   `http.request` (`POST /api/event`, the edge's round trip, parented onto the caller's span - the envelope's span, else
   the `traceparent` header's; the backend's SERVER span), `event.api.service` (the ingress, parented onto the edge) and,
   for an RPC, the function's round-trip record with the responder's span and `round_trip`, parented onto the service -
   the records REST automation, `EventApiService` and `InboxBase` leave in the Java engine; a drop-n-forget or streaming
   function's own record parents onto the service; a refusal or a timeout leaves the edge record with its status. A reply
   now carries the responder's span (`WorkerHandler` parity), and the `PostOffice` records a local RPC round trip the
   way an engine inbox does. An untraced call records nothing. **Upgrade note:** a backend shows three more spans per
   traced call into the pack and one per traced local RPC; a dashboard that read the pack's response time off a
   function's span moves to the `http.request` edge record, as for the engines.
5. **The JSON log presentations label the emitting logger `source`, as the Java engine's JSON layout does** - in
   lockstep with the Python pack. A line written with `log.format=json` or `compact` carried the logger under `logger`
   (`"logger": "distributed.tracing"`), where the Java engine writes `source`; a polyglot installation that reads both in
   one aggregator now finds the field under one name. The value is unchanged (a logger's name, or an unnamed logger's
   call site as `name:line`), and so are `time`, `level`, `message` and `context`; the `text` presentation is untouched.
   **Upgrade note:** an aggregator query or dashboard field that read `logger` from this pack's JSON lines reads `source`.
6. **Code quality: the findings of a local SonarQube round (2026-11-16) in the package, the extensions and the test
   fixture, with no behaviour change** - in lockstep with the Python pack. Optional chains where a value was tested for
   `undefined` first; the protobuf writer's buffer is `readonly`; the span mapper writes a type tag, never
   `[object Object]` by accident, for a structure JSON cannot serialize; the bus awaits a handler inside its traced
   callback and reads a failure's status without a nested ternary; the fixture MCP server marks the promises it drops.
   The LLM helper's duration pattern uses `\d`, its done-stop set is a `Set`, `bedrockBackend(client, name, api)` takes
   its defaulted parameters last, and its sorts take an explicit comparator; the MCP binding's server parser is split by
   transport, its `describe` spells a tool's state without a nested ternary, it reads the server file's name as a
   string, and its sorts take the same comparator - one that keeps the code-unit order Python's `sorted()` gives, so the
   canonical JSON behind every shared digest is unchanged. **Upgrade note:** none - `bedrockBackend` is called by the
   helper itself (`backendFor`); an application that called it directly swaps the first two arguments.

7. **Code quality: the cognitive-complexity findings of a second local SonarQube round (2026-11-16), with no behaviour
   change** - in lockstep with the Python pack. The two functions above the threshold of 15 are split along their
   natural seams: the Event API host decodes the request body and delivers an RPC in helpers of their own, and the
   interceptor dispatch reads the caller's `accept` header itself; the OTLP response decoder reads the `partial_success`
   block and its fields in one helper each, the same shape as the Python twin. The span mapper, at the threshold's edge,
   takes the twin's split too: the start time, the status and the attributes apart. Every check runs in the order it did
   and writes the message it did, so the shared vector files pass unchanged. **Upgrade note:** none.

## 4.12.21 (2026-10-07)

The lock-step round with the engines: the pack moves from 4.12.15 to 4.12.21, the number the Java engine and the
Rust port ship in the same round (a version names content, not a cadence). This release carries the LLM helper app -
`llm.chat`, `llm.stream` and `llm.health` on the official Anthropic SDK, certified in front of both engines with real
Claude calls (`docs/test-reports/llm-helper-certification.md` in the engine repositories) - and the stricter contract
and the example layout that came with it; read the two READ notes under *Changed* before upgrading an example.

### Added

- The **LLM helper app** (`examples/llm-helper/`): a dedicated function host for the AI nodes of the
  agent-orchestration experiment, on the official Anthropic SDK (default model `claude-opus-5-5`).
  `llm.chat` answers once, with optional JSON-schema structured output returned parsed as `data`;
  `llm.stream` relays the model's token batches over the multi-shot reply contract, each batch
  forwarded the moment it is produced and never gathered; `llm.health` reports whether a call could
  be sent, with no network traffic. The contract, the `llm.*` configuration keys, the error contract
  and the backend seam (AWS Bedrock through IAM is the planned second route) are in its README.
- One shared contract file, `test/vectors/llm-helper-vectors.json`, byte-identical in mercury-python:
  63 cases (request validation, the exact SDK call, replies, errors, streaming) run against a fake
  of the SDK in each pack, so the two helpers cannot drift apart. No token is spent, no credential
  needed. A separate test fails if a token batch is held back.
- A reply that carries nothing usable is an error, never an empty success: a refusal with no text, an
  empty reply, or a structured reply cut off before it is valid JSON is a 422 that names the
  `stop_reason`, the tokens spent and what to raise. A stream that ends before its first token fails
  with a 422 instead of an empty 200.
- Server-side refusal fallbacks (`fallbacks: "default"`) on the models that support them, switchable
  with `llm.fallbacks=off`; `request_id` in every reply and terminal event; usage on the trace
  record (`llm_model`, `llm_stop_reason`, `llm_input_tokens`, `llm_output_tokens`, `llm_request_id`).
- `llm.log.batches` (off by default): log each streamed batch's number, size and arrival time, never its
  text, to tell the hop that holds batches back from the one that forwards them. The certification drive
  used it to show that every batch the helper forwarded reached the engine edge as its own frame. It
  also showed that the cadence of progressive rendering is the API's and differs by model: Haiku 4.5
  streams continuously, Opus 5.5 in bursts about every 600 ms (documented in the README).
- `@anthropic-ai/sdk` as a **dev dependency** (the helper's SDK, and the tests' error classes). The
  published package keeps its two runtime dependencies and stays free of any LLM SDK.

### Changed

- The AI nodes moved out of the demo and onto the SDK. `examples/demo-app/demo-app.mjs` is the minimal
  polyglot demo again, with no LLM code; `llm.chat` and `llm.stream` live in
  `examples/llm-helper/llm-helper.mjs` on the same default port (8087) with the same request surface, so
  a graph that names those routes (the `support-triage` graph) works unchanged. They spoke the provider
  REST APIs through `fetch` before; they use the official SDK now.
- **READ - each example app now lives in its own folder**, with its own README and its own `resources/`:
  `examples/demo-app/` and `examples/llm-helper/`. The demo moved from `examples/demo-app.mjs`, and its
  sample configuration from `examples/resources/application.yml` to
  `examples/demo-app/resources/application.yml`. Start it with
  `node dist/src/cli.js examples/demo-app/demo-app.mjs`; the routes and the default port are unchanged.
  The demo imports `mercury-composable` by name, as the helper does, so the same file runs from a copy
  outside this repository.
- **READ - the contract is stricter than the demo nodes were.** A `params` key outside `provider`,
  `model`, `max_tokens`, `timeout_ms`, `effort` and `stop_sequences` is a 400 (the demo forwarded any
  key to the provider); a `schema` on `llm.stream` is a 400 (it was ignored); on `llm.chat`,
  `params.timeout_ms` bounds the whole call, retries included; provider errors read
  `LLM provider error - {status} {type}: {message} (request_id …)`.

### Removed

- `examples/llm-nodes.mjs` and the Gemini provider: the helper serves Claude only, so
  `-Dllm.provider=gemini` is now a 400 that names what is served.

## 4.12.15 (2026-09-22)

The lock-step round with the engines: the pack moves from 4.12.1 to 4.12.15, the number the Java engine and the
Rust port ship in the same round (a version names content, not a cadence). Interop evidence for this release:
the four-runtime OpenTelemetry certification drive of 2026-09-22 — this host's forwarder and `llm.stream` node
under both engines' edges, one connected trace per request, confirmed in the backend UI
(`docs/test-reports/otel-dynatrace-certification.md`). Off by default; nothing to configure.

### Added

- The **OpenTelemetry trace forwarder** (`otel` namespace, `src/otel/`), the lock-step twin of the
  engines' `opentelemetry-forwarder` extension: with `otel.forwarding=true` the host hands every
  distributed-trace dataset it emits to the engines' extension route `distributed.trace.forwarder`,
  where the built-in forwarder maps it to one OpenTelemetry span carrying the host's exact W3C ids
  and exports it over OTLP/HTTP (protobuf) through the runtime's `fetch` - the same `otel.*` keys,
  span mapping, per-export credential headers, retry policy and failure diagnostics as the Java and
  Rust forwarders. No OpenTelemetry SDK and no new dependency: the encoder is the Rust port's
  hand-written OTLP writer, ported. Off by default.
- The **AI nodes** `llm.chat` and `llm.stream` (`examples/llm-nodes.mjs`, joined to the demo app) - the
  Node.js twins of the Python demo's AI nodes of the agent-orchestration experiment E0: provider-neutral
  LLM adapters (Gemini and Anthropic behind one contract; select with `params.provider` /
  `-Dllm.provider=gemini`) spoken over their REST APIs through the runtime's `fetch` - no SDK, no
  dependency. `llm.stream` relays the provider's real token stream over the multi-shot reply contract,
  so a calling engine renders it progressively out its own HTTP edge; the terminal metadata carries
  model, stop_reason, usage and the trace / business correlation ids. Credentials: `GEMINI_API_KEY`
  (or `GOOGLE_API_KEY`), `ANTHROPIC_API_KEY`. The default Gemini model is the stable alias
  `gemini-flash-latest`.
- The `distributed.trace.forwarder` extension route itself (`DISTRIBUTED_TRACE_FORWARDER`): a
  function an application registers under that name receives every emitted dataset (routed without
  a trace, so the forwarder's own execution emits none) - the engines' zero-tracing forwarder contract.

### Changed

- The forwarder's span kind now follows the engines' connected-span-tree rule: the record whose
  `service` is `http.request` - an engine edge's round-trip record - is the `SERVER` span, and every
  function execution is `INTERNAL` (a record's `from` no longer decides the kind). A host's own
  records are function executions, so a backend now shows them as `INTERNAL` hops under the
  calling engine's edge span.

- The demo `application.yml` carries the `otel.*` keys switched off, wired to the
  `OTLP_API_ENDPOINT`, `OTLP_AUTH_HEADER` and `OTLP_TOKEN` environment variables, so
  `-Dotel.forwarding=true` at run time is enough to export to a backend.

## 4.12.1 (2026-09-01)

The first npm publication of the composable line: `npm install mercury-composable`.
No functional change over 4.12.0 - this release carries the publication metadata
(corrected homepage, bugs URL, keywords) on the lock-step version line. The npm
version lineage resumes here: the name's earlier third-party versions were fully
unpublished upstream, and the legacy pre-composable 4.3.x line is retired.

## 4.12.0 (2026-08-30)

The progressive-rendering milestone release. The version aligns with the Mercury
Composable engine lock-step line (Java and Rust engines, Python and Node.js
language packs all at v4.12.0): token/event streaming end to end with full
OpenTelemetry lineage, business-correlation continuity and application log
context across all four runtimes - useful on its own, and the foundation for
the AI SDLC (agent, MCP and tool adapters as wrapper-side functions with
complete observability). (The npm lineage jumps from the legacy pre-composable
4.3.x line directly to 4.12.0.)

- **Event streaming** - the platform-wide multi-shot reply contract, both halves.
  Producer: `preload(route, { interceptor: true }, handler)` handlers receive the
  raw envelope and stream through `EventStreamWriter` (the engines' exact API -
  `first`, `write`, `writeNamed`, `close` with trailing metadata, `fail` with the
  standard error key-values); the `/api/event` host answers a caller that accepts
  `text/event-stream` with the platform's hybrid SSE dialect (envelope frames for
  the head, the terminals and non-text segments; raw frames for text tokens),
  refuses a non-accepting caller of a streaming function with the pinned 406, and
  keeps single-shot replies over the capable path byte-identical. Consumer:
  `PostOffice.stream()` (an async iterator yielding the same decoded envelopes an
  engine reply route receives, with the dialect conformance guards) and
  `PostOffice.streamTo()` (the relay form: forward your caller's reply address and
  segments flow through verbatim - engine-parity composition). Under it all, the
  primitive event bus gained the engines' reply_to mechanism: envelope-routed
  delivery to a LOCAL function or per-request reply sink - simple routing, no
  orchestration. Same keep-alive config key as the engines
  (`event.stream.keep.alive`). Engine-identical wire and messages
  (Java PR #299-#301 / Rust PR #216-#218 lineage; python twin same round).
- **Business correlation-id continuity** (the engines' PostOffice parity): the
  client stamps the current context's business correlation-id onto outbound
  events as the engine-managed `my_cid` tag, local bus deliveries inject the
  read-only `my_correlation_id` header view exactly like the HTTP host, and
  `getTrace()` / `runWithTrace()` (now exported) carry `myCorrelationId` - so
  the business correlation-id continues across engine⇄wrapper and
  wrapper⇄wrapper hops.
- **Span lineage** (the engines' telemetry model): every traced execution mints
  a 16-hex span with the caller's span (from the inbound envelope) as its
  parent, outbound events carry the current span so the next hop parents onto
  it (`PostOffice.touch` parity, W3C `traceparent` included), streaming
  segments carry the producer's span, and non-RPC executions emit the engines'
  distributed-trace dataset record on the `distributed.tracing` log stream -
  the same `{"trace": {...}, "annotations": {...}}` shape the Java engine
  logs, so stdout log-ingest agents stitch spans across all four runtimes.
  RPC round-trips are suppressed exactly like the engines (the new `rpc`
  envelope tag rides `request()` calls). `runWithTrace()` accepts `spanId`
  to parent onto an external OpenTelemetry span. Outbound events and stream
  segments also fill their sender with the executing function's route, and
  the `/api/event` host fills `event.api.service` for an anonymous caller -
  the engines' sender-attribution rules.
- **Application log context** (the engines' app-log-context feature, on by
  default via the packaged `default-log-context.yaml` - the engines' resource
  twin): with `log.format` json/compact, every log line inside a traced
  request carries a `context` block - cid (the business correlation-id),
  traceId, tracePath, spanId, parentSpanId, service, timestamp - so app logs
  and the distributed-trace records correlate end to end. Customize with
  `resources/app-log-context.yaml` (reserved `$tokens` or constants with
  `${ENV:default}`), opt out with `app.log.context=false`, and add
  per-request key-values with `updateContext()` (reserved keys guarded).
- Documentation site (mkdocs-material, the engine repo's theme): the three-layer theme
  reference, rationale/design foundations (including the anycast-vs-EventEmitter
  rationale), function-writing patterns, flow and knowledge-graph join chapters, a
  one-page AI agent guide with llms.txt, and configuration/HTTP references - published
  to https://accenture.github.io/mercury-nodejs/ by the new CI workflow, which also
  runs the quality gate (tsc + node --test) on every push and pull request.
- Host polish for engine parity: `GET /` serves the engines' minimal index page linking
  the actuator endpoints (embedded - no static file service by design); actuator JSON
  responses are pretty-printed (the engines' default-serializer presentation); unknown
  paths and non-GET methods answer the engines' error shape
  `{"status": 404, "message": "Resource not found", "type": "error"}`.
- Actuator endpoints `/info`, `/info/routes`, `/env`, `/health` and `/livenessprobe` -
  the engines' operational surface, for Kubernetes probes and one-dashboard monitoring
  of polyglot installations. Health check functions are normal registered functions
  speaking the engines' `type=info` / `type=health` interface contract, listed in
  `mandatory.health.dependencies` / `optional.health.dependencies` and called through
  the event bus. `/health` answers `UP` (200) / `DOWN` (400); `/livenessprobe` follows
  the most recent health outcome.
- `log.format` carries the engines' three presentations: `text` (default), `json`
  (pretty-printed) and `compact` (single-line JSONL for log aggregators). A sample
  `examples/resources/application.yml` demonstrates the resources convention and the
  well-known keys.
- Primitive in-process event bus - the single dispatch pipeline: one FIFO mailbox per
  route consumed by `instances` worker loops (the parameter is faithful); RPC deliveries
  are ttl-bounded with a dead-work skip; drop-n-forget returns the 202-shape ack. The
  HTTP host and the local side of PostOffice are thin ingress adapters over it. No spill
  tier and no queue cap by design - back-pressure belongs to the engines' flows/graphs;
  a leaf host fails fast by deadline. An in-flight RPC holds the process open (at most
  until its deadline); an idle bus holds nothing.
- PostOffice without an endpoint delivers locally (engine semantics): private routes are
  callable in-app while the wire keeps its 403; headers pass verbatim; the reply envelope
  shape is identical to the remote path.

Repository repurposed for the Mercury Composable **polyglot initiative** (August 2026):
instead of re-porting the full composable foundation, the fresh start is a lightweight
wrapper of the engines' Event-over-HTTP protocol.

- Lightweight Event-over-HTTP function host (`POST /api/event`) mirroring the engines'
  EventApiService semantics (x-ttl execution bound, x-async drop-n-forget with 202 ack,
  reserved header hygiene, `my_cid` → `my_correlation_id` injection, portable error
  contract, engine-identical error messages).
- Standard event envelope wire format codec, verified against the golden conformance
  vectors shared with the Java and Rust engines; compact format detected and rejected;
  int64 beyond 2^53 kept exact as BigInt.
- `preload()` function registry with instance-count concurrency limits and private routes.
- `PostOffice` thin client with the engines' relay HTTP contract (octet-stream, x-ttl,
  x-no-stream, trace headers) for calling engine or peer polyglot functions.
- Minimalist utilities in engine-consistent style: `AppConfig` (`${ENV:default}`
  substitution, runtime overrides), logging in the reference log4j2 presentation
  (`log.format=text|json`, `LOG_LEVEL`), and distributed-trace context (AsyncLocalStorage)
  with reply annotations.
- `mercury-serve` developer runner.

The previous Node.js port of the full framework (up to v4.3.28) remains available in the
git history.
