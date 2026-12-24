---
title: Minimalist Kafka
summary: The pack's opt-in Kafka extension - a kafka-flow-adapter.yaml in the engines' grammar
  that hands the records of a topic to a function, simple.kafka.notification to publish, and
  kafka.health.
audience: [developer, operator, ai-agent]
keywords: [kafka, minimalist-kafka, kafka-flow-adapter.yaml, simple.kafka.notification,
  kafka.health, dead-letter topic, dlq-topic, at-least-once, traceparent, platformatic,
  group.protocol]
---

# Minimalist Kafka

An application on this pack subscribes to Kafka topics and publishes to them as an engine
application does. The extension has three building blocks, each a function of the application:

- **Inbound - the Kafka flow adapter.** A `kafka-flow-adapter.yaml` in the engines' grammar binds a
  topic to a function. The offset of a record is committed after the function returns, so delivery
  is **at least once**.
- **Outbound - `simple.kafka.notification`.** An event with a `topic` header is published to that
  topic, and the caller is answered when the broker has acknowledged the record.
- **Health - `kafka.health`.** One Metadata request, for `mandatory.health.dependencies`.

It is **opt-in**: nothing connects to Kafka until an application imports the extension. It is the
Node.js twin of the engines' Minimalist Kafka
([Minimalist Kafka](https://accenture.github.io/mercury-composable/guides/minimalist-kafka/) in the
engines' guides), built for RFC-0022 in the mercury-composable repository; the Python pack carries
the same, and a vector file that the two packs share, `minimalist-kafka-vectors.json`, holds both to
the same result.

The client is [`@platformatic/kafka`](https://www.npmjs.com/package/@platformatic/kafka), a Kafka
client written in JavaScript. An application that adopts the extension downloads no native library
and builds none, as with every other dependency of the pack. The client needs Node.js 22.22 or
later.

The client templates keep Kafka's property names, as the engines' templates and the Python pack's
do. This client has options of its own, so the extension gives it [the keys it serves](#templates),
each as the client's option, and refuses any other key by name when the application starts.

## Adopt it {#adopt}

1. Install the client: `npm install @platformatic/kafka`.
2. Copy `extensions/minimalist-kafka/minimalist-kafka.mjs` next to your application file and import
   it there. The import registers the two functions and starts the clients when the application
   starts:

    ```javascript
    import { platform, preload } from 'mercury-composable';
    import './minimalist-kafka.mjs';

    preload('inbox.intake', { instances: 5 }, async (headers, body) => {
      // body is the record: its header, its metadata and its body
    });

    await platform.run();
    ```

3. To consume, name the adapter file in `application.yml` and put the file into the `resources`
   folder (`extensions/minimalist-kafka/sample/` holds one to start from):

    ```yaml
    yaml.kafka.flow.adapter: 'classpath:/kafka-flow-adapter.yaml'
    mandatory.health.dependencies: 'kafka.health'
    ```

4. Name the cluster: the environment variable `KAFKA_BOOTSTRAP_SERVERS` (default `127.0.0.1:9092`),
   or a [client template](#templates) of your own.

The log then says, for each binding:

```text
Kafka flow adapter binding: topic 'ask-person' -> second-level routing (1 rules + default) (consumer group 'inbox-dashboard', serializer 'json', task ttl 30s, dlq-topic 'ask-person-dlq')
```

An adapter file, a setting or a template that cannot be used stops the start, and the line names
what is wrong (`Minimalist Kafka cannot start - consumer[1] (topic 'b') references unknown task
route 'inbox.other'`). The whole file is validated before a client is opened.

**The application starts whether or not the cluster answers.** Each binding's consumer reaches the
cluster when it is there, and tries again after a pause until then - one second, doubling, thirty
seconds at most ([what the log holds](#log)). The producer reaches the cluster when a record is
published.

## Inbound: the Kafka flow adapter {#inbound}

```yaml
consumer:
  - topic: 'ask-person'
    group: 'inbox-dashboard'
    serializer: 'json'
    ttl: '30s'
    dlq-topic: 'ask-person-dlq'
    flows:
      - 'input.header.type(question) -> task://inbox.intake'
      - 'input.body.order.region(eu-*) -> task://orders.eu'
      - 'default -> task://inbox.other'
```

| Key | Required | Meaning |
|-----|----------|---------|
| `topic` | yes | The topic to read. |
| `flows` | yes | The routing rules: which function gets a record. One rule, `default -> task://<route>`, sends every record to one function. |
| `group` | no | The consumer group. Default `kafka-flow-adapter.<topic>`. |
| `serializer` | no | `json`: a value that is a JSON object reaches the function as a map, a JSON array as a list. Without it, and for any other value, the function gets the bytes. |
| `ttl` | no | The deadline of one call of the function, a [duration](configuration-reference.md#a-number-a-duration-and-a-switch) up to 24 days. Default `30s`. |
| `dlq-topic` | no | The dead-letter topic for a record whose function fails every attempt. It needs the producer, and it is not the source topic. |

A value may hold a `${ENV_VAR:default}` reference, as every setting may. A key that the grammar
does not know is ignored, as the engines ignore it.

**A pack runs no flows.** In an engine a binding names a flow, with `flow` or with a `flow://`
target. Here it names a function through a rule's `task://<route>` target, and the route must be
registered when the application starts. A `flow` binding and a `flow://` target are refused by
name, as [REST automation](rest-automation.md) refuses a flow binding.

### Routing rules {#rules}

A rule is `<selector>(<matcher>) -> task://<route>`. The rules are tried in the order they are
written, the first that matches decides, and the one `default` rule, which is required, takes what
no rule matches.

| Selector | Reads |
|----------|-------|
| `input.header.<name>` | A header of the record. The name is found in any letter case; the value is compared as written. |
| `input.body.<path>` | A value of the decoded body (`serializer: 'json'`): `.name` for a key of a map, `[n]` for a position of a list, in any nesting - `input.body.order.type`, `input.body[0].type`, `input.body.items[1].kind`. |

| Matcher | Matches |
|---------|---------|
| `type(order)` | The exact value. |
| `type(order-*)` | A wildcard, when the matcher holds a `*`: each star stands for any run of characters, a line break included, and the whole value is matched. |
| `type(regex: ^shipment-[a-z]{2}$)` | A regular expression, with the `regex:` prefix only. The whole value is matched. |

A header or a key that is not there, a body that was not decoded, and a value that is no text match
nothing. That is never an error: the next rule is tried.

### What the function receives {#dataset}

The function's body is the dataset that an engine's flow receives for a record:

```javascript
{
  header: { type: 'question', spec: 'ask-person/1', cid: 'c-1',
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
  metadata: { topic: 'ask-person', partition: 0, offset: 42, timestamp: 1766534400000, key: 'k-1' },
  body: { type: 'question', id: 7 }
}
```

- `header` holds the record's headers as text. A header written twice holds its last value.
- `metadata` holds the record's own topic, partition, offset and timestamp, and its key when it has
  one.
- `body` is the value: a `Buffer`, or the map or the list that `serializer: 'json'` decoded, or
  `null` for a record without a value. A value that is no JSON object and no JSON array stays
  bytes - a number, a text, a JSON text that is cut short - and the function decides what to do
  with it.
- **A whole number beyond the ones a double holds** (past 2^53 - 1) in a decoded body is a
  `BigInt`, so no digit is lost. `JSON.stringify` refuses a `BigInt`: a function that writes such
  a body out again gives it a replacer.

### Delivery, retries and the dead-letter topic {#delivery}

A binding has a consumer of its own and takes **one record at a time**: it hands the record to its
function, waits for the answer, commits the offset and reads the next. An application that stops
before the commit gets the record again, so a function is written to see a record twice.

- The call **succeeds** when the function answers with a status below 400. A status of 400 or
  more, an exception and no answer within `ttl` are a failure.
- A failure is **retried**: `kafka.flow.max.retries` more attempts (default 3), with
  `kafka.flow.retry.backoff.ms` between two (default 500). Every attempt gets a dataset of its own.
- When the attempts are used up, a copy of the record is written to the binding's **`dlq-topic`**
  with its key, its value and its headers as they came, plus `dlq.origin.topic` and `dlq.error`
  (`task 'inbox.intake' returned status 500`). The copy is confirmed by the broker, within
  `kafka.dlq.timeout.ms`, before the offset is committed.
- **Without a `dlq-topic`, or when the write to it fails, the record is dropped** and the offset is
  committed. The line is an ERROR that starts with `DATA LOSS`. To hold the partition for the
  record would run the same failure again without an end.

A function may take as long as its `ttl` and its retries allow: the client sends its heartbeats
beside the function, so a binding keeps its partitions while a record is in work. The template's
`max.poll.interval.ms` reaches the broker as the group's rebalance timeout, which is what a Java
client sends it as. The extension sets it to cover every attempt at its deadline and the pauses
between them, never below five minutes and never above 24 hours; a value that your template sets
stays.

### Trace and correlation id {#trace}

A record's `traceparent` header continues its trace: the function runs as a child of the
publisher's span, under the trace path `KAFKA /<topic>`. A record without one starts a trace. The
record's `cid` header is the business correlation id of the call (`my_correlation_id` in the
function's headers), a new one when the record has none.

## Outbound: `simple.kafka.notification` {#outbound}

```javascript
import { PostOffice } from 'mercury-composable';

const reply = await new PostOffice().request('simple.kafka.notification', { type: 'question', id: 7 },
  { headers: { topic: 'ask-person', type: 'question' } });
```

| Header | Meaning |
|--------|---------|
| `topic` | Required. The topic to publish to. |
| `partition` | Optional. A partition of the topic. Without it, a record with a key goes to the partition that a Java client's hash of the key chooses, and a record without a key to any partition. |
| any other | Travels as a Kafka header of the record. |

- **The body** is the record's value: bytes (a `Buffer` or a `Uint8Array`) as they are, a map or a
  list as JSON - the other side of `serializer: 'json'` - and no body as a record without a value.
  A `BigInt` is written with every digit. Any other body, and a map that holds what is no JSON - a
  number that is not finite, bytes - is refused with status 400.
- **The answer** comes when the broker has acknowledged the record: an empty body, or status 500
  with `Kafka delivery failed - <the client's reason>`. A caller that gives no reply address is not
  answered; a delivery that fails is in the log either way.
- **`cid`** is stamped on the record: the caller's own `cid` header first, else the business
  correlation id of its transaction.
- **`traceparent`** is stamped from this function's own span, so the consuming side continues the
  trace. A `traceparent` that the caller sends is not passed on.
- The function is public, so an engine reaches it over Event-over-HTTP like any other function of
  the application.
- **Before a record is handed to the client, the function asks for the topic's partitions.** The
  client holds the answer for `metadata.max.age.ms`, five seconds by default, so this is seldom a
  request. It settles at once what a send would otherwise wait for:
    - A cluster that does not answer is status 503 with the reason, after four tries - three
      seconds when the port refuses the connection: `Kafka producer cannot reach the cluster -
      metadata failed 4 times. - Connection to 127.0.0.1:9092 failed. - connect ECONNREFUSED
      127.0.0.1:9092`.
    - A topic that the broker does not have and does not create is status 500, `Kafka delivery
      failed - <the client's reason>`. A broker that creates topics on demand creates it here, as
      for a Java producer.
    - A `partition` that the topic does not have is status 500: `Kafka delivery failed - partition
      7 is not one of the 3 of topic ask-person`.
- **A record that is handed to the client while the broker is away** waits for the broker until
  the template's `delivery.timeout.ms` is over, two minutes by default, and the answer is then
  status 500: `Kafka delivery failed - Producing messages timed out after 120000 ms.` The
  deadline ends the wait and not the record: the client may still write it when the broker is
  back, so a consumer may see a record whose delivery was reported as failed. The caller's own
  timeout decides how long the caller waits.

## The client templates {#templates}

The consumers and the producer are configured by two templates of the client's own keys. Without a
file of your own, the extension uses these:

```properties
# kafka-consumer.properties
bootstrap.servers=${KAFKA_BOOTSTRAP_SERVERS:127.0.0.1:9092}
auto.offset.reset=${KAFKA_AUTO_OFFSET_RESET:earliest}
group.protocol=${KAFKA_GROUP_PROTOCOL:auto}
```

```properties
# kafka-producer.properties
bootstrap.servers=${KAFKA_BOOTSTRAP_SERVERS:127.0.0.1:9092}
acks=all
enable.idempotence=${KAFKA_ENABLE_IDEMPOTENCE:true}
linger.ms=${KAFKA_LINGER_MS:0}
```

A file named `kafka-consumer.properties` or `kafka-producer.properties` in the `resources` folder
takes the place of its template (`.yml` and `.yaml` are read too, nested keys joined by periods).
`kafka.consumer.properties` and `kafka.producer.properties` name another location, or several
separated by commas, of which the first that leads to a file is read; a location that is named and
leads to no file stops the start.

**The keys are Kafka's property names**, the ones that the engines' templates and the Python
pack's hold. The extension gives the client the keys of this table, each as the client's option.
**A key that is not in the table stops the start by its name**, since the client would not be given
it: `Kafka client template key 'ssl.truststore.location' is not served by this pack's Kafka client
for a consumer`. A value that cannot be read is refused the same way, by its key's name and never
by its text.

| Key | For | What it sets |
|-----|-----|--------------|
| `bootstrap.servers` | all | The servers, `host:port` separated by commas. Required. |
| `client.id` | all | The client's name. Default `mercury-minimalist-kafka`. |
| `security.protocol` | all | `PLAINTEXT` (the default), `SSL`, `SASL_PLAINTEXT` or `SASL_SSL`. |
| `sasl.mechanism`, `sasl.username`, `sasl.password` | all | The login of a SASL protocol: `PLAIN`, `SCRAM-SHA-256` or `SCRAM-SHA-512`, with a user id and a password. |
| `ssl.ca.location`, `ssl.certificate.location`, `ssl.key.location`, `ssl.key.password` | all | PEM files of a TLS protocol - the authorities, the client's certificate, its key - and the key's passphrase. |
| `enable.ssl.certificate.verification` | all | `false` switches the verification of the server's certificate off. |
| `ssl.endpoint.identification.algorithm` | all | `https` (the default), or `none`: the certificate is verified and the name in it is not compared with the server's. |
| `request.timeout.ms`, `socket.connection.setup.timeout.ms`, `retry.backoff.ms`, `metadata.max.age.ms`, `connections.max.idle.ms` | all | The client's waits, in milliseconds. |
| `group.protocol` | consumer | [Below](#group-protocol). |
| `auto.offset.reset` | consumer | Where a group without a committed offset begins: `earliest`, `latest` (the default without the key), or `none`, which fails such a group. |
| `session.timeout.ms`, `heartbeat.interval.ms` | consumer | The session of the classic protocol. Refused with `group.protocol=consumer`. |
| `partition.assignment.strategy` | consumer | `roundrobin` only, the assignor of the classic protocol that is served. Refused with `group.protocol=consumer`. |
| `max.poll.interval.ms` | consumer | The group's rebalance timeout ([above](#delivery)). |
| `allow.auto.create.topics` | consumer | `true` lets a binding ask the broker to create its topic. Default `false`. |
| `isolation.level` | consumer | `read_uncommitted` or `read_committed`. |
| `fetch.min.bytes`, `fetch.max.bytes`, `max.partition.fetch.bytes`, `fetch.max.wait.ms` | consumer | How much a fetch reads and how long it waits. |
| `enable.auto.commit` | consumer | `false` only: a binding commits an offset after its function has returned. |
| `acks` | producer | `all` (the default), `-1`, `1` or `0`. |
| `enable.idempotence` | producer | Default `true` with `acks=all` and `false` with less. `true` with less than `acks=all` is refused. |
| `compression.type` | producer | `none`, `gzip`, `snappy`, `lz4` or `zstd`. |
| `linger.ms`, `batch.size`, `retries` | producer | The producer's batches, and how often it tries a request again. |
| `delivery.timeout.ms` | producer | How long a record waits for the broker's acknowledgement ([above](#outbound)). Default `120000`. |
| `partitioner` | producer | `murmur2_random` only, which is also the default: a key is hashed as a Java client hashes it. |

A template written for a Java client needs a look before it is used here:

| A Java client's template | This client |
|--------------------------|-------------|
| `key.serializer`, `value.serializer`, `key.deserializer`, `value.deserializer`, `partitioner.class`, `sasl.jaas.config`, `sasl.login.callback.handler.class`, `sasl.client.callback.handler.class` | Left out, with a line for each: `Ignoring JVM-only Kafka template key 'sasl.jaas.config' (this pack's client has no such setting)`. |
| The user id and the password inside `sasl.jaas.config` | `sasl.username` and `sasl.password`. |
| A trust store (`ssl.truststore.location`) and a key store | `ssl.ca.location`, `ssl.certificate.location` and `ssl.key.location`, PEM files. The Java keys are refused by name, and the application does not start. |

A credential belongs in an environment variable that the template names
(`sasl.password=${KAFKA_PASSWORD}`); the extension writes no value of a template to the log.

On top of the template, a binding's consumer gets its `group.id`, a manual commit
(`enable.auto.commit=false`) and its `max.poll.interval.ms`.

### The consumer group protocol {#group-protocol}

`group.protocol` is `classic`, `consumer` (the rebalance protocol of KIP-848) or `auto`, the
default. This client has no question it could ask the cluster first, so `auto` starts with
`consumer`, and a binding whose broker refuses it rejoins once with `classic`:

```text
group.protocol=auto resolved to classic for topic 'ask-person' - the broker does not support the consumer rebalance protocol (...); rejoining with the classic protocol
```

A template that also sets `session.timeout.ms`, `heartbeat.interval.ms` or
`partition.assignment.strategy`, which the consumer protocol does not allow, resolves `auto` to
`classic` with a warning that names the keys. With `group.protocol=consumer` written out, each of
the three is refused by name.

## Health {#health}

`kafka.health` speaks the health contract of the engines
([guide](config-logging-actuators.md)): `type=info` answers the service and the cluster's address,
`type=health` asks the cluster for its metadata.

```yaml
mandatory.health.dependencies: 'kafka.health'
```

- A cluster that answers is up: `{"status": "Kafka cluster is reachable", "topics": 3, ...}`.
- A cluster that does not answer within `kafka.health.timeout` is down, status 503:
  `Kafka cluster is not reachable - <the client's reason>`. The probe is one request that is not
  tried again. So is a configuration that no client can be built from: `Kafka client
  configuration is unusable - ...`.
- Until the cluster has answered once, and for `kafka.health.startup.grace` after the start at
  most, the function answers at once with `Kafka client is starting up` and asks the cluster
  aside, so the first health check does not wait for a connection.

The probe joins no group and needs no grant on a topic. It reads how the cluster is reached from
the consumer's template, or from the producer's in an application that only produces:
`bootstrap.servers`, `client.id` and the keys that begin with `security.`, `sasl.` and `ssl.`.

## Settings {#settings}

| Key | Meaning | Default |
|-----|---------|---------|
| `yaml.kafka.flow.adapter` | The location of the adapter file: `classpath:` the resources folder, `file:` an absolute path. Without it no consumer starts. | (none) |
| `kafka.consumer.enabled` | A switch: `false` starts no consumer. | `true` |
| `kafka.producer.enabled` | A switch: `false` starts no producer; `simple.kafka.notification` then answers that it is disabled, and a binding with a `dlq-topic` stops the start. | `true` |
| `kafka.consumer.properties` | The location of the consumer's template. | `classpath:/kafka-consumer.properties` |
| `kafka.producer.properties` | The location of the producer's template. | `classpath:/kafka-producer.properties` |
| `kafka.flow.max.retries` | The attempts after the first for a record whose function fails. | `3` |
| `kafka.flow.retry.backoff.ms` | The pause between two attempts, in milliseconds. | `500` |
| `kafka.dlq.timeout.ms` | How long a dead-letter write may wait for the broker, in milliseconds. | `10000` |
| `kafka.health.timeout` | How long the health probe waits for the cluster, a duration. | `5s` |
| `kafka.health.startup.grace` | How long after the start the health function answers without waiting, a duration. | `30s` |

A value that cannot be read stops the start by its key's name.

## Stopping {#stopping}

When the application stops, each binding stops reading - the record in work gets ten seconds to
finish - and its consumer leaves its group at once, so its partitions move to the members that
stay. The producer then waits ten seconds at most for the records that are on their way.

```text
Kafka flow consumer for ask-person closed - left group inbox-dashboard
Kafka producer closed - buffered records delivered
```

A record that was in work and not committed comes again, to this application or to another member
of its group.

## What the log holds {#log}

The extension writes a topic, a group, a route, an offset, a status and the client's reason for a
failure. It writes **no value of a record, no header of a record and no value of a template**; a
function's own error text is in its trace record, as for any function, and in no line of the
adapter.

The client writes no line of its own. What it reports reaches the log as a line of the extension,
through the application's logger and in the application's format, where the
[log filter](log-masking.md) reaches it. The reason at the end of a line is the client's: what the
call that failed says, and the cause that is nearest to the fault.

A cluster that cannot be reached is found out with every attempt. A line of one kind is therefore
written once in 30 seconds, and the next one says how many it stands for:

```text
Kafka flow consumer for ask-person cannot reach the cluster (failure #6); trying again in 30000 ms - Cannot connect to any broker. - Connection to 127.0.0.1:9092 failed. - connect ECONNREFUSED 127.0.0.1:9092 (4 more of this kind in the last 30 s)
```

An application that starts before its cluster says so for each binding, and says when that is
over:

```text
Kafka flow consumer for ask-person cannot reach the cluster (failure #1); trying again in 1000 ms - Cannot connect to any broker. - Connection to 127.0.0.1:9092 failed. - connect ECONNREFUSED 127.0.0.1:9092
Kafka flow consumer for ask-person reached the cluster
```

A binding whose cluster does not have its topic says so once, asks for the topic every second and
joins its group when the topic is there. It creates no topic, unless the template sets
`allow.auto.create.topics=true`:

```text
Kafka flow consumer for ask-person does not find its topic; it asks for it every 1000 ms - Unknown topic ask-person. - This server does not host this topic-partition.
Kafka flow consumer for ask-person found its topic
```

When the broker goes away under a binding that reads, the client tries for some seconds and gives
up. The binding then closes its consumer, and a new one joins after the pause:

```text
Kafka flow consumer for ask-person caught an error (failure #1); pausing 1000 ms before it continues - fetch failed 4 times. - Connection to 127.0.0.1:9092 failed. - connect ECONNREFUSED 127.0.0.1:9092
```

Each time a binding joins its group it has a new consumer, so it also joins a cluster that came
back without what it knew - its topics and its groups - without a restart. The pauses begin again
at one second once a binding has read for longer than thirty seconds.

## Differences from the engines {#differences}

| The engines | This pack |
|-------------|-----------|
| A binding names a flow (`flow`, `flow://`) or a function (`task://`). | A function only. A `flow` binding and a `flow://` target are refused by name. |
| A `task://` function receives the record's value as its body and the record's headers as its headers. | The function's body is the dataset - `header`, `metadata`, `body` - that an engine's flow receives. |
| `topic-pattern`, `partition`, `auto-commit`, `max-poll-records`, `schema.enabled` and the Schema Registry, field-level encryption, the header-name keys (`trace.id.header`, `correlation.id.header`, `traceparent.header`, per binding and as `kafka.*` settings), and a `subject` header on a publish. | Not served by version 1, and each is refused by name when the application starts, or when the event is published. |
| A body selector that is not in dot-bracket form loads and never matches. | It is refused when the application starts. |
| `ttl` takes `s`, `m`, `h`, `d` in either letter case. | The pack's one rule for a duration: `ms`, `s`, `m`, `h`, `d` in lower case. |
| A regular expression is Java's. | It is JavaScript's, read with the `u` flag; in the Python pack it is Python's. The classes for a digit and a word character are those of ASCII, as in Java; the class for a space, `\s`, is JavaScript's and takes every Unicode space. |
| The Java engine asks the cluster whether it offers the consumer protocol. | `auto` tries it and falls back once, as the Rust engine does. |
| A template takes every key of the Java client, or of the Rust engine's client. | The keys that this pack's client is given ([above](#templates)); any other is refused by name. |

### Differences from the Python pack {#python}

The two packs read the same adapter file, route a record to the same function, hand over the same
dataset, publish the same record and decide a delivery the same way: the shared vector file holds
that. What differs follows from the client. The Python pack's client is a native library; this
pack's is written in JavaScript, so that an application installs no native library and the pack's
dependencies hold no installer for one.

| The Python pack | This pack |
|-----------------|-----------|
| A template is handed to the client as written, and the client refuses what it does not know. | The extension gives the client the keys of [its table](#templates) and refuses any other by name. |
| Every SASL mechanism and every assignor of its client. | `PLAIN`, `SCRAM-SHA-256` and `SCRAM-SHA-512`; the round-robin assignor. |
| A record that is published while the cluster cannot be reached waits in the client's queue. | The publish asks for the topic's partitions first: a cluster that does not answer is status 503 with the reason ([above](#outbound)). |
| `max.poll.interval.ms` is the time a binding may take for one record before its client leaves the group. | The client heartbeats beside the function, and the key is the group's rebalance timeout ([above](#delivery)). |
| The client reaches the cluster by itself and writes lines of its own. | The extension tries again after a pause, and every line is its own ([above](#log)). |
| A whole number of any size in a decoded body is an `int`. | Past 2^53 - 1 it is a `BigInt` ([above](#dataset)). |

## Limits of version 1 {#limits}

- **One record at a time for a binding.** A function that takes long holds its topic's
  partitions for that time. More throughput is more instances of the application in the same
  group, which Kafka shares the partitions between.
- **At least once.** A function sees a record again after a stop before the commit, and after a
  rebalance that takes the partition while the record is in work.
- **A topic that is created after the application started** is found within a few seconds, and
  with the template's `auto.offset.reset=earliest` its records are read from the first on
  ([what the log holds](#log)).
- **A delivery that failed by its deadline is not known to be lost.** The client may still write
  the record when the broker is back ([above](#outbound)).
- **The security settings were not run against a secured cluster.** The extension was run against
  a local broker without authentication: the round trip, the retries and the dead letter, a broker
  that is down and comes back without what it knew, an application that starts before its broker,
  and a broker without the consumer protocol. The SASL and TLS keys are tested as the options the
  client is given, and no further. `OAUTHBEARER` and `GSSAPI` are not served.
- **The health probe verifies the server's certificate** whatever
  `enable.ssl.certificate.verification` says: the probe takes the keys named [above](#health), and
  that key is none of them.
- **Of the compression codecs, `gzip` and `zstd` were run against a broker.** `snappy` and `lz4`
  are the client's own and were not: the local broker carries neither library.

## Run its tests against a broker {#live}

`test/minimalist-kafka.test.mjs` runs without a broker: the shared vectors, the runtime against a
stand-in for the client, and the client itself against a port that refuses. One test needs a
broker and is skipped without one:

```bash
npm run build
KAFKA_TEST_SERVERS=127.0.0.1:9092 node --test test/minimalist-kafka.test.mjs
```

The `kafka-standalone` helper of the mercury-composable repository is such a broker. The test
uses topics and groups of its own run.

## Related {#related}

- [Minimalist Kafka](https://accenture.github.io/mercury-composable/guides/minimalist-kafka/) in
  the engines' guides - the Java and Rust twins: flows, the Schema Registry, a topic pattern,
  partition pinning, auto-commit.
- [Configuration, Logging & Actuators](config-logging-actuators.md) - the health contract and
  `mandatory.health.dependencies`.
- [Configuration reference](configuration-reference.md) - how a YAML file, a duration and a switch
  are read.
- [Function Writing Patterns](function-patterns.md) - a function, its trace and its answers.
