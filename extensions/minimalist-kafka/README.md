# Minimalist Kafka

The pack's opt-in Kafka extension: an application on this pack subscribes to topics and publishes to them as an
engine application does. The Node.js twin of the Java engine's `system/minimalist-kafka` and of the Rust engine's
`mercury-minimalist-kafka` crate, built for RFC-0022 in the mercury-composable repository; the Python twin is
mercury-python `extensions/minimalist-kafka`.

- **Inbound - the Kafka flow adapter.** A `kafka-flow-adapter.yaml` in the engines' grammar binds a topic to a
  function. A pack runs no flows, so a binding names its function through the routing rules
  (`default -> task://inbox.intake`). The function receives the record as the dataset an engine's flow receives -
  `header`, `metadata`, `body` - and the offset is committed after it returns, so delivery is at least once. A
  failure is retried and then written to the binding's `dlq-topic`.
- **Outbound - `simple.kafka.notification`.** An event with a `topic` header is published to that topic: the other
  headers travel as Kafka headers, the body is bytes as they are or a map or a list as JSON, and the caller is
  answered when the broker has acknowledged the record.
- **Health - `kafka.health`.** One Metadata request, for `mandatory.health.dependencies`.

Nothing connects to Kafka until an application adopts it.

## Adopt it

1. `npm install @platformatic/kafka` - a Kafka client written in JavaScript, so the installation downloads no
   native library and builds none. It needs Node.js 22.22 or later.
2. Copy `minimalist-kafka.mjs` next to your application file and import it there:

```javascript
import './minimalist-kafka.mjs';
```

3. To consume, copy `sample/kafka-flow-adapter.yaml` into the `resources` folder next to your application file,
   make the bindings yours, and name the file in `application.yml`:

```yaml
yaml.kafka.flow.adapter: 'classpath:/kafka-flow-adapter.yaml'
mandatory.health.dependencies: 'kafka.health'
```

4. Name the cluster with `KAFKA_BOOTSTRAP_SERVERS`, or with client templates of your own.

An adapter file, a setting or a template that cannot be used stops the start, and the line names what is wrong.
The client templates keep Kafka's property names; the extension gives the client the keys that the guide lists,
and a key that it does not serve stops the start by its name. The application starts whether or not the cluster
answers: each binding's consumer reaches the cluster when it is there, and the producer when a record is
published.

## What is in this folder

| File | What it is |
|------|------------|
| `minimalist-kafka.mjs` | The extension: the flow adapter, `simple.kafka.notification`, `kafka.health` |
| `sample/kafka-flow-adapter.yaml` | An adapter file to start from |
| `sample/kafka-consumer.properties`, `sample/kafka-producer.properties` | The client templates the extension uses when the `resources` folder holds none |

The pure half of the extension - the adapter file's grammar with every refusal, the routing rules, the dataset of a
record, the record of a publish, the client's settings and the outcome of one delivery - is held by
`test/vectors/minimalist-kafka-vectors.json`, the file that the Python pack holds too and that its
`scripts/generate-minimalist-kafka-vectors.py` writes, and by `test/minimalist-kafka.test.mjs`.

## Run its tests against a broker

The tests run without a broker. One test needs one and is skipped without it:

```bash
npm run build
KAFKA_TEST_SERVERS=127.0.0.1:9092 node --test test/minimalist-kafka.test.mjs
```

The `kafka-standalone` helper of the mercury-composable repository is such a broker. The test publishes two
records through `simple.kafka.notification`, reads them through a binding, sees the one its function refuses on
the dead-letter topic, and asks `kafka.health`; its topics and groups are its run's own.

## The guide

[Minimalist Kafka](../../docs/guides/minimalist-kafka.md) is the page: the adapter file and its rules, what a
function receives, retries and the dead-letter topic, the publish, the client templates and the consumer group
protocol, the health function, what the log holds, the differences from the engines and from the Python pack, and
the limits of version 1.
