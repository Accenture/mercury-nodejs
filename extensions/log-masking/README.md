# Log masking

An elective filter for the pack's logger: it applies the rules of a `log-masking.yaml` file to a line before the
pack's writer writes it - to a line's message, and to each text value of a structured message such as a trace
record. The Node.js twin of the Java engine's `extensions/log-masking` and of the Rust engine's
`mercury-log-masking` crate, with the same rule file (RFC-0019 in the mercury-composable repository); the Python
twin is mercury-python `extensions/log-masking`.

Nothing is filtered until an application adopts it. It is a best effort that an installation chooses, extends or
replaces: it masks what its rules match and nothing else, and the rules are the installation's.

## Adopt it

1. Copy `log-masking.mjs` next to your application file.
2. Copy `sample/log-masking.yaml` into the `resources` folder next to your application file, and make the rules
   yours. The sample is a few labelled rules to start from, and not a list of what is personal data.
3. Call `install()` in the application file, before the functions it registers:

```javascript
import { install } from './log-masking.mjs';

install();
```

The log then says `Log masking is in force: 4 rule(s) of classpath:/log-masking.yaml, max.length 8192`. A rule file
that is not there, or that holds a rule which cannot be used, stops the start by the rule's name.

## What is in this folder

| File | What it is |
|------|------------|
| `log-masking.mjs` | The extension: `MaskingRules`, `maskingWriter()`, `install()` and `uninstall()` |
| `sample/log-masking.yaml` | The sample rule file, the same in the four runtimes |
| `dev/cost.mjs` | The measurement of what the filter costs, to run against the rules of your own |

The rules are held by `test/vectors/log-masking-vectors.json`, the file that the two engines and the Python pack
hold too, and by `test/log-masking.test.mjs`.

## The guide

[Log Masking](../../docs/guides/log-masking.md) is the page: the rule file and how to write a pattern, what the
filter reads and what it does not reach, what happens when the rules cannot be used, and what it costs.
