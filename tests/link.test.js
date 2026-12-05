import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceSpool } from '../src/node/spool.js';
import { VirtualPlayback } from '../src/node/playback.js';
import { Uplink } from '../src/node/uplink.js';
import { httpRig, observer, rig } from './site-support.js';

function spool(t, id, role, capacity) {
  const box = new DeviceSpool(':memory:', { id, role, capacity });
  t.after(() => box.close());
  return box;
}

test('HTTP isolates operator, observer and device tokens and rejects malformed inputs', async t => {
  const h = rig(t);
  const { call, errors } = await httpRig(t, h);
  assert.equal((await call('/health', { actor: null })).data.status, 'ok');
  const unauth = await call('/v1/zones', { actor: null });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await call('/v1/zones', { actor: 'reef-panel' })).status, 403);
  const head = await call('/v1/zones', { actor: 'observer', method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get('content-length')) > 0);
  assert.equal((await call('/v1/zones?unknown=x')).data.error.code, 'invalid_query');
  const wrongMethod = await call('/v1/zones', { body: {} });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, HEAD');
  const route = '/v1/zones/reef/sessions';
  const body = { program: 'coral', guests: 2, durationMs: 5_000 };
  assert.equal((await call(route, { actor: 'observer', key: 'begin', body })).status, 403);
  const malformed = await call(route, { key: 'begin', body: '{"program":' });
  assert.equal(malformed.data.error.code, 'invalid_json');
  const large = await call(route, { body: { payload: 'z'.repeat(70 * 1024) }, key: 'large' });
  assert.equal(large.status, 413);
  assert.equal((await call(route, { body, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call(route, { body })).data.error.code, 'invalid_input');
  assert.equal((await call('/v1/events?limit=2&limit=3')).data.error.code, 'invalid_query');
  assert.deepEqual(errors, []);
});

test('response loss replays committed frames and continues with the durable accepted prefix', async t => {
  const h = rig(t, { disk: true });
  const { call, origin, credentials } = await httpRig(t, h);
  const paired = await call('/v1/devices/reef-count/pair', {
    actor: 'supervisor', key: 'pair-counter', body: { boot: 'sensor-boot', expectedGeneration: 0 },
  });
  assert.equal(paired.status, 200);
  const box = spool(t, 'reef-count', 'occupancy', 2);
  box.bind({ boot: paired.data.value.boot, generation: paired.data.value.generation });
  box.sample(h.now, { count: 1 });
  box.sample(h.now + 1, { count: 2 });
  assert.throws(() => box.sample(h.now + 2, { count: 3 }), { code: 'queue_full' });
  assert.equal(box.status().nextSeq, 3);
  let loseResponse = true;
  const link = new Uplink(origin, box, credentials.devices['reef-count'], {
    async fetchImpl(...args) {
      const response = await fetch(...args);
      if (loseResponse) {
        await response.arrayBuffer();
        loseResponse = false;
        throw new Error('transport lost response after the gateway committed');
      }
      return response;
    },
  });
  await assert.rejects(() => link.flush(1), /transport lost response/);
  assert.equal(box.status().queued, 2);
  assert.equal(h.edge.device(observer, 'reef-count').nextSequence, 2);
  const retry = await link.flush();
  assert.deepEqual(retry, { sent: 2, confirmed: 2, replayed: 1, blocked: null });
  assert.equal(box.status().acknowledged, 2);
  assert.equal(box.status().queued, 0);
  assert.equal(h.edge.device(observer, 'reef-count').sample.count, 2);
});

test('an invalid batch reply cannot delete a pending device observation', async t => {
  const box = spool(t, 'reef-door', 'guard');
  box.bind({ boot: 'boot', generation: 1 });
  box.sample(1_000, { closed: true });
  const { credentials, origin } = await httpRig(t, rig(t));
  const link = new Uplink(origin, box, credentials.devices['reef-door'], {
    fetchImpl: async () => Response.json({ results: [{ status: 200, value: { seq: 1, generation: 2 } }] }),
  });
  await assert.rejects(() => link.flush(), { code: 'incorrect_receipt' });
  assert.equal(box.status().queued, 1);
  assert.throws(() => box.bind({ boot: 'new', generation: 2 }), { code: 'pending_frames' });
  assert.equal(box.bind({ boot: 'new', generation: 2 }, { discardPending: true }).discarded, 1);
  assert.throws(() => box.confirm({ boot: 'boot', generation: 1 }, 1), { code: 'node_rebound' });
  assert.equal(box.status().nextSeq, 1);
});

test('virtual controller never restarts after seeing a higher ordinal stop', t => {
  const box = spool(t, 'reef-panel', 'controller');
  const binding = { boot: 'this-boot', generation: 2 };
  box.bind(binding);
  const player = new VirtualPlayback(box);
  const start = {
    id: 'cmd-start', session: 'session', generation: 2, ordinal: 23,
    action: 'start', expiresAt: 2_000, attempt: 1, durationMs: 700, program: 'reef',
  };
  const stop = {
    id: 'cmd-stop', session: 'session', generation: 2, ordinal: 24,
    action: 'stop', expiresAt: 2_200, attempt: 1,
  };
  assert.equal(player.apply(start, { observedAt: 1_100, latestServerTime: 1_110 }).status, 'applied');
  assert.equal(box.status().playback.runningUntil, 1_800);
  assert.equal(player.apply({ ...start, attempt: 2 }, { observedAt: 1_200, latestServerTime: 1_200 }).status, 'duplicate');
  assert.equal(box.status().queued, 2);
  assert.throws(() => box.bind({ boot: 'different', generation: 3 }, { discardPending: true }), { code: 'media_running' });
  assert.equal(player.apply(stop, { observedAt: 1_300, latestServerTime: 1_300 }).status, 'applied');
  assert.equal(player.apply(start, { observedAt: 1_400, latestServerTime: 1_400 }).status, 'superseded');
  assert.equal(box.status().playback.mode, 'idle');
  assert.equal(box.status().playback.commandId, 'cmd-stop');
  const late = { ...start, id: 'late-start', ordinal: 25 };
  assert.equal(player.apply(late, { observedAt: 1_900, latestServerTime: 2_000 }).status, 'rejected');
  assert.equal(box.pending().frames.at(-2).data.reason, 'Command validity elapsed');
});

test('event pagination has a stable exclusive cursor within authorization scope', async t => {
  const h = rig(t);
  h.fresh();
  const { call } = await httpRig(t, h);
  const first = await call('/v1/events?zone=reef&limit=3');
  assert.equal(first.status, 200);
  assert.equal(first.data.events.length, 3);
  assert.equal(first.data.hasMore, true);
  const after = first.data.nextAfter;
  h.fresh('village', 3);
  h.frame('reef-count', { count: 3 });
  const second = await call(`/v1/events?zone=reef&limit=10&after=${after}`);
  assert.equal(second.data.events.length, 4);
  assert.ok(second.data.events.every(event => event.id > after && event.data.zone === 'reef'));
  assert.equal(second.data.events.at(-1).data.data.count, 3);
  assert.equal(second.data.hasMore, false);
  assert.equal((await call('/v1/events?kind=bad%20kind')).status, 400);
  assert.equal((await call('/v1/events?session=missing')).status, 404);
  assert.equal((await call('/v1/events', { actor: 'reef-panel' })).status, 403);
});

test('virtual controller still expires playback while its offline queue is full', t => {
  const box = spool(t, 'reef-panel', 'controller', 2);
  const binding = { generation: 1, boot: 'boot' };
  box.bind(binding);
  const player = new VirtualPlayback(box);
  player.apply({
    id: 'cmd-start', session: 'session', generation: 1, ordinal: 1,
    action: 'start', expiresAt: 2_000, attempt: 1, durationMs: 700, program: 'reef',
  }, { observedAt: 1_100, latestServerTime: 1_100 });
  assert.equal(box.status().queued, 2);
  assert.equal(player.watchdog(1_799).expired, false);
  assert.equal(player.watchdog(1_800).expired, true);
  assert.equal(box.status().playback.mode, 'idle');
  assert.equal(box.status().queued, 2);
  box.confirm(binding, 2);
  assert.deepEqual(player.observe(1_801).data, { mode: 'idle', commandId: 'cmd-start' });
});
