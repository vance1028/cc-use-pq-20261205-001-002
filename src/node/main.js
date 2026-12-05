import { parseArgs } from 'node:util';
import { DeviceSpool } from './spool.js';
import { VirtualPlayback } from './playback.js';
import { Uplink } from './uplink.js';
import { integer } from '../wire/values.js';

const usage = `exhibit-node <bind|sample|flush|control|watchdog|status> --id ID --role ROLE --spool FILE
bind    --generation NUMBER --boot ID [--discard-pending]
sample  --data JSON [--observed-at EPOCH_MS]
flush   --origin http://127.0.0.1:9400 [--limit NUMBER]
control --origin http://127.0.0.1:9400
watchdog [--observed-at EPOCH_MS]
Credentials for flush and control are read from EXHIBIT_DEVICE_TOKEN.`;

const kinds = {
  bind: ['generation', 'boot', 'discard-pending'],
  sample: ['data', 'observed-at'],
  flush: ['origin', 'limit'],
  control: ['origin'],
  watchdog: ['observed-at'],
  status: [],
};

function argumentsFor(args) {
  const command = args[0];
  if (command === '--help' || command === undefined) {
    return null;
  }
  if (!Object.hasOwn(kinds, command)) {
    throw new Error('Unknown node operation');
  }
  const common = ['id', 'role', 'spool'];
  const options = Object.fromEntries([...common, ...kinds[command]].map(key => [
    key, { type: key === 'discard-pending' ? 'boolean' : 'string' },
  ]));
  const { values } = parseArgs({ args: args.slice(1), options });
  for (const key of common) {
    if (!values[key]) {
      throw new Error(`--${key} is required`);
    }
  }
  return { values, command };
}

function numeric(value, key, fallback) {
  if (value === undefined) {
    if (fallback === undefined) {
      throw new Error(`--${key} is required`);
    }
    return fallback;
  }
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`--${key} must be a decimal integer`);
  }
  return integer(Number(value), key);
}

async function run(args) {
  const parsed = argumentsFor(args);
  if (!parsed) {
    console.log(usage);
    return;
  }
  const { values, command } = parsed;
  const spool = new DeviceSpool(values.spool, values);
  let result;
  try {
    switch (command) {
      case 'status':
        result = spool.status();
        break;
      case 'watchdog':
        result = new VirtualPlayback(spool).watchdog(numeric(values['observed-at'], 'observed-at', Date.now()));
        break;
      case 'bind':
        result = spool.bind({
          generation: numeric(values.generation, 'generation'),
          boot: values.boot,
        }, { discardPending: values['discard-pending'] === true });
        break;
      case 'sample':
        if (values.data === undefined) {
          throw new Error('--data is required');
        }
        result = spool.sample(numeric(values['observed-at'], 'observed-at', Date.now()), JSON.parse(values.data));
        break;
      case 'flush':
      case 'control': {
        const link = new Uplink(values.origin, spool, process.env.EXHIBIT_DEVICE_TOKEN);
        result = command === 'control'
          ? await link.controlOnce(new VirtualPlayback(spool))
          : await link.flush(numeric(values.limit, 'limit', 64));
        break;
      }
    }
    console.log(JSON.stringify(result));
    if (result.blocked || result.status === 'awaiting_upload' || result.after?.blocked) {
      process.exitCode = 2;
    }
  } finally {
    spool.close();
  }
}

run(process.argv.slice(2)).catch(error => {
  console.error(JSON.stringify({ error: error.code ?? 'node_error', message: error.message }));
  process.exitCode = 1;
});
