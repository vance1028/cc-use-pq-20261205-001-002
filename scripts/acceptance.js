import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpServer } from '../src/edge/http.js';
import { ExhibitEdge } from '../src/edge/service.js';
import { DeviceSpool } from '../src/node/spool.js';
import { Uplink } from '../src/node/uplink.js';
import { VirtualPlayback } from '../src/node/playback.js';
import { EdgeStore } from '../src/store/database.js';
import { readCredentials, readLayout } from '../src/wire/config.js';

const layout = readLayout(JSON.parse(await readFile(new URL('../samples/layout.json', import.meta.url), 'utf8')));
const temp = await mkdtemp(join(tmpdir(), 'exhibit-acceptance-'));
const secret = () => randomBytes(25).toString('base64url');
const supervisor = { id: 'venue-lead', role: 'supervisor', token: secret() };
const credentials = {
  operators: [supervisor],
  devices: Object.fromEntries([...layout.devices.keys()].map(id => [id, secret()])),
};
let store;
let server;
let now = 1_000_000;
let origin;
let request = 0;
const clients = new Map();

async function closeServer() {
  if (server?.listening) {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  if (store) {
    store.close();
    store = null;
  }
}

async function openServer() {
  store = new EdgeStore(join(temp, 'venue.sqlite'), layout.fingerprint);
  const edge = new ExhibitEdge(layout, store, () => now);
  edge.tick();
  server = createHttpServer(edge, readCredentials(credentials, layout));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
}

async function operator(path, body) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${supervisor.token}`,
      'content-type': 'application/json',
      'idempotency-key': `floor-${++request}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}

async function pair(id) {
  const identity = layout.devices.get(id);
  const assigned = (await operator(`/v1/devices/${id}/pair`, {
    expectedGeneration: 0, boot: 'first-power-on',
  })).value;
  const spool = new DeviceSpool(join(temp, `${id}.sqlite`), identity);
  clients.set(id, spool);
  spool.bind({ generation: assigned.generation, boot: assigned.boot });
  return spool;
}

function link(id) {
  return new Uplink(origin, clients.get(id), credentials.devices[id]);
}

async function sample(id, data) {
  clients.get(id).sample(now, data);
  const sent = await link(id).flush();
  assert.equal(sent.confirmed, 1);
}

try {
  await openServer();
  const controller = new VirtualPlayback(await pair('reef-panel'));
  await pair('reef-count');
  await pair('reef-door');
  await sample('reef-count', { count: 2 });
  await sample('reef-door', { closed: true });
  assert.equal((await link('reef-panel').controlOnce(controller, () => now)).status, 'observed');
  const created = (await operator('/v1/zones/reef/sessions', { guests: 2, durationMs: 1_800, program: 'coral' })).value;
  assert.equal(created.phase, 'starting');
  assert.equal((await link('reef-panel').controlOnce(controller, () => now)).status, 'applied');
  const running = await operator(`/v1/sessions/${created.id}`);
  assert.equal(running.phase, 'running');
  now += 650;
  await sample('reef-door', { closed: false });
  const stopping = await operator(`/v1/sessions/${created.id}`);
  assert.equal(stopping.stop.reason, 'guard_open');
  assert.equal(stopping.phase, 'stopping');
  await closeServer();
  await openServer();
  assert.equal((await link('reef-panel').controlOnce(controller, () => now)).status, 'applied');
  const ended = await operator(`/v1/sessions/${created.id}`);
  assert.equal(ended.outcome, 'stopped');
  assert.equal(ended.command.resolution, 'idle_confirmed');
  const zone = await operator('/v1/zones/reef');
  assert.deepEqual(zone.reasons, ['guard_open']);
  now += 1;
  const summary = await operator(`/v1/handoff?from=1000000&to=${now}&zone=reef`);
  assert.equal(summary.totals.completedGuests, 2);
  assert.equal(summary.totals.certifiedRunMs, 650);
  const events = await operator(`/v1/events?session=${created.id}&limit=40`);
  assert.equal(events.events.at(-1).kind, 'session_ended');
  console.log(JSON.stringify({
    zone: zone.id,
    confirmedStartup: running.phase,
    stopReason: stopping.stop.reason,
    recoveredOutcome: ended.outcome,
    remainingAdmissionBlock: zone.reasons,
    confirmedGuests: summary.totals.completedGuests,
    certifiedRunMs: summary.totals.certifiedRunMs,
    reconciledEvents: events.events.length,
  }));
} finally {
  await closeServer();
  for (const spool of clients.values()) {
    spool.close();
  }
  await rm(temp, { recursive: true, force: true });
}
