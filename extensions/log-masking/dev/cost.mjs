/**
 * What the log-masking filter costs: lines per second through the pack's writer in the compact
 * format with stdout turned off, with an even mix of a plain line, a line with an address and a
 * trace record - without the filter and with the rules of the sample file.
 *
 *   node extensions/log-masking/dev/cost.mjs
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appConfig, getLogger, getLogWriter, setLogWriter } from 'mercury-composable';
import { MaskingRules, maskingWriter } from '../log-masking.mjs';

const LINES = 600000;
const sample = join(dirname(fileURLToPath(import.meta.url)), '..', 'sample', 'log-masking.yaml');

appConfig().set('log.format', 'compact');
const log = getLogger('cost');
const trace = { trace: { path: 'GET /api/profile/100', service: 'hello.world', success: true, status: 200,
  exec_time: 0.25, id: '5f0e9c1c7a2f4c0b9d0c1b2a3f4e5d6c' }, annotations: { user: 'someone@example.com', attempt: 2 } };

function run() {
  const original = process.stdout.write;
  process.stdout.write = () => true;
  try {
    const started = performance.now();
    for (let at = 0; at < LINES / 3; at += 1) {
      log.info(`Loaded PUBLIC hello.node, instances=${at}`);
      log.info('signing in someone@example.com with password=sample-word');
      log.info(trace);
    }
    return LINES / ((performance.now() - started) / 1000);
  } finally {
    process.stdout.write = original;
  }
}

const inner = getLogWriter();
const masked = maskingWriter(MaskingRules.load(`file:${sample}`), inner);
// the first run of each warms the engine
run();
setLogWriter(masked);
run();
setLogWriter(inner);
const without = run();
setLogWriter(masked);
const withRules = run();
setLogWriter(inner);
console.log(`without the filter: ${Math.round(without).toLocaleString('en-US')} lines per second`);
console.log(`with the sample rules: ${Math.round(withRules).toLocaleString('en-US')} lines per second`);
