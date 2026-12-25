- [ ] **(blueprint) Minimalist Kafka in the packs (RFC-0022 in mercury-composable, step 4 of its build): the
  Node.js extension is on `main` (#176, merge `abad3b6`, MERGED 2026-12-24), built on a Kafka client written in
  JavaScript and run against a local broker; what is left.**
  The record of the maintainer's direction: "Please proceed with the build of RFC-0022" and "Start the Node.js
  twin", both in the Java repository's session. The contract is [[minimalist-kafka-extension-nodejs]]; the
  Python twin is on its `main` (mercury-python #121).
  (1) Done: the pull request, mercury-nodejs #176, opened on the maintainer's word "Open both PRs" and merged
  the same day.
  (2) **The client, decided.** The first build was on the Node.js package of the librdkafka family, with which
  `npm audit` reports one finding of high severity in `tar` 7.5.24, the archive library of the package's
  installer. **The maintainer, 2026-12-24: "find an alternative for tar"**, and, with these measured in scratch
  installs, **"Pure JavaScript client"**: (a) with `tar` 8 the installer fails (`extract needs input or file`),
  and neither the client's newest release nor the installer's pre-release asks for version 8; (b) the client
  built from source needs no extraction and had not ended its build after seven minutes; (c) `node-rdkafka`
  3.6.1, the same family: no `tar`, a compile of 81 seconds at install, what it links depends on the machine,
  and the round trip on a broker read nothing in 60 seconds; (d) `@platformatic/kafka` 2.24.0, pure JavaScript:
  no native part, no install script, 0 findings, and a probe passed on the helper broker and on the broker with
  the classic protocol only. (`kafkajs` was set aside: its last release is of 2023 and it has no consumer
  protocol of KIP-848.) The runtime half was rebuilt on (d) the same day; `npm audit` reports nothing and the
  tree holds no `tar`. The spec's ruling R10, the librdkafka family in both packs, is amended for this pack as
  R18 in a change prepared in the Java repository's working tree, for a pull request on the maintainer's word.
  (3) The shared vector file holds no whole number past 2^53 - 1 in a body: this pack reads and writes one as a
  `BigInt` and holds that by a test of its own. Two cases in the Python pack's generator, the file in both
  packs and both digest pins would hold both packs to it. The maintainer, 2026-12-24: "noted"; no case is
  ordered.
  (4) The run between the runtimes - a record of an engine's `ask-person` extension consumed here, and a record
  of the pack consumed by an engine - which is the live drive of RFC-0022's build.
  (5) Not run, and declared in the guide: SASL and TLS against a secured cluster - their keys are tested as
  the options that the client is given - and the `snappy` and `lz4` codecs, since the helper broker carries
  neither library and answers such a record with a server error; `gzip` and `zstd` were written and read back.
  `OAUTHBEARER` and `GSSAPI` are not served.
  (6) Found by the scan of this round and no part of it: `extensions/ask-person/ask-person.mjs` on `main` has two
  findings of the IDE's analyzer, the complexity of `loadSettings` (17 against 15) and a list of header names
  searched where a set would be. **Ruled by the maintainer, 2026-12-24: "let the old code retire in step 9"** -
  the file is not changed, and the findings go with the extension at the last step of RFC-0022's build.
  (7) Found at the rebuild, and declared in the guide as #176 was merged: the health probe's settings are the
  template's `bootstrap.servers`, `client.id` and the keys that begin with `security.`, `sasl.` and `ssl.` -
  the shared contract's `probeConfig`, the same filter in the Python pack; the Rust engine applies the list to
  the template of an application that only produces - and
  `enable.ssl.certificate.verification` is none of them. A template that switches the verification off gets
  consumers that reach the cluster and a probe that verifies, so health is DOWN. Declared in the guide's limits.
  A fix is a case in the shared vector file and one line in each of the three runtimes. **The maintainer,
  2026-12-24: "please fix as per your recommendation".** Done in the packs: mercury-python #122 (merge
  `e79381e`) and mercury-nodejs #177 (merge `e98b078`), both MERGED 2026-12-24, with the same file of 207 cases
  on both `main`. The Rust engine's fix is mercury #472, open.
  → serves: vision-mercury-nodejs
  <!-- id: minimalist-kafka-nodejs | created: 2026-12-24 | last_used: 2026-12-25 | uses: 3 | tier: working | origin: 2026-12-24-190321 -->
