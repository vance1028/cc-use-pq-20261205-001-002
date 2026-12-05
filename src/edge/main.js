import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { EdgeStore } from '../store/database.js';
import { readCredentials, readLayout } from '../wire/config.js';
import { integer } from '../wire/values.js';
import { ExhibitEdge } from './service.js';
import { createHttpServer } from './http.js';

function options(args) {
  const { values } = parseArgs({
    args,
    options: {
      layout: { type: 'string' },
      credentials: { type: 'string' },
      database: { type: 'string' },
      port: { type: 'string', default: '9400' },
      'tick-ms': { type: 'string', default: '100' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    return null;
  }
  for (const key of ['layout', 'credentials', 'database']) {
    if (!values[key]) {
      throw new Error(`--${key} is required`);
    }
  }
  return {
    layout: values.layout,
    credentials: values.credentials,
    database: values.database,
    port: integer(Number(values.port), 'port', 0, 65_535),
    tickMs: integer(Number(values['tick-ms']), 'tick-ms', 10, 1_000),
  };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function run(args) {
  const settings = options(args);
  if (!settings) {
    console.log('exhibit-edge --layout FILE --credentials FILE --database FILE [--port NUMBER] [--tick-ms NUMBER]');
    return;
  }
  const [layoutFile, credentials] = await Promise.all([readJson(settings.layout), readJson(settings.credentials)]);
  const layout = readLayout(layoutFile);
  const authenticate = readCredentials(credentials, layout);
  if ([...layout.zones.values()].some(zone => settings.tickMs >= Math.min(
    zone.freshMs, zone.stopTimeoutMs, zone.startTimeoutMs,
  ))) {
    throw new Error('The clock tick must be shorter than the freshness and command timeout settings');
  }
  const store = new EdgeStore(settings.database, layout.fingerprint);
  const edge = new ExhibitEdge(layout, store);
  const server = createHttpServer(edge, authenticate);
  let timer;
  let closing = false;
  function close(exitCode) {
    if (closing) {
      return;
    }
    closing = true;
    clearInterval(timer);
    process.off('SIGTERM', terminate);
    process.off('SIGINT', terminate);
    server.close(() => {
      store.close();
      process.exitCode = exitCode;
    });
  }
  function terminate() {
    close(0);
  }
  function tick() {
    try {
      edge.tick();
    } catch (error) {
      if (error.code !== 'store_busy') {
        console.error(error);
        close(1);
      }
    }
  }
  try {
    edge.tick();
    server.listen(settings.port, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    store.close();
    throw error;
  }
  process.on('SIGTERM', terminate);
  process.on('SIGINT', terminate);
  timer = setInterval(tick, settings.tickMs);
  console.log(JSON.stringify({ address: server.address(), venue: layout.venue }));
}

run(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
