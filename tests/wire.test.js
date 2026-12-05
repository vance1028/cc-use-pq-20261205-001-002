import test from 'node:test';
import assert from 'node:assert/strict';
import { readLayout } from '../src/wire/config.js';
import { EdgeError } from '../src/wire/values.js';
import { device, layoutData, observer, operator, rig, supervisor } from './site-support.js';

const code = value => ({ code: value });

test('layout validation prevents ambiguous device identity and duplicate roles', () => {
  const duplicate = layoutData();
  duplicate.zones[1].devices[1].id = duplicate.zones[0].devices[1].id;
  assert.throws(() => readLayout(duplicate), /duplicate id reef-count/);
  const role = layoutData();
  role.zones[0].devices[0].role = 'guard';
  assert.throws(() => readLayout(role), /duplicate role guard/);
  const settings = layoutData();
  settings.zones[0].retryMs = settings.zones[0].startTimeoutMs;
  assert.throws(() => readLayout(settings), /retryMs/);
  const unknown = layoutData();
  unknown.zones[0].expectedOccupancy = 5;
  assert.throws(() => readLayout(unknown), /unknown field/);
});

test('device sequence rejects holes and replays the same normalized payload after restart', t => {
  const h = rig(t, { disk: true });
  h.pair('reef-count');
  const body = { generation: 1, boot: 'boot-1', seq: 2, observedAt: h.now, kind: 'sample', data: { count: 2 } };
  assert.throws(() => h.edge.report(device('reef-count'), 'reef-count', body), error => {
    assert.ok(error instanceof EdgeError);
    assert.equal(error.code, 'sequence_expected');
    assert.equal(error.details.expected, 1);
    return true;
  });
  const first = { ...body, seq: 1 };
  const accepted = h.edge.report(device('reef-count'), 'reef-count', first);
  assert.equal(accepted.replay, false);
  h.reopen();
  const replay = h.edge.report(device('reef-count'), 'reef-count', { ...first, data: { count: 2 } });
  assert.deepEqual(replay, { replay: true, value: accepted.value });
  assert.throws(() => h.edge.report(device('reef-count'), 'reef-count', { ...first, data: { count: 3 } }),
    code('identity_conflict'));
  const cursor = h.edge.device(observer, 'reef-count');
  assert.equal(cursor.nextSequence, 2);
  assert.equal(cursor.sample.count, 2);
  assert.equal(h.edge.events(observer, { after: 0, limit: 20, device: 'reef-count', kind: 'frame_sample' }).events.length, 1);
});

test('binding compare-and-swap fences old frames and reused boot IDs', t => {
  const h = rig(t);
  assert.throws(() => h.edge.pair(operator, 'reef-count', 'pair', { expectedGeneration: 0, boot: 'one' }),
    code('forbidden'));
  const first = h.pair('reef-count', 0, 'one').value;
  h.frame('reef-count', { count: 2 });
  const replacement = h.pair('reef-count', first.generation, 'two').value;
  assert.equal(replacement.generation, 2);
  assert.equal(replacement.nextSequence, 1);
  assert.equal(replacement.status, 'awaiting_sample');
  assert.throws(() => h.pair('reef-count', 1, 'three'), code('generation_changed'));
  assert.throws(() => h.pair('reef-count', 2, 'one'), code('boot_reused'));
  assert.throws(() => h.frame('reef-count', { count: 4 }, { generation: 1, boot: 'one', seq: 2 }),
    code('wrong_binding'));
  const newFrame = h.frame('reef-count', { count: 1 });
  assert.equal(newFrame.value.generation, 2);
  assert.equal(h.edge.device(observer, 'reef-count').sample.count, 1);
  assert.throws(() => h.edge.device(device('reef-door'), 'reef-count'), code('forbidden'));
});

test('clock and role validation preserve sequence and historical frames cannot energize a zone', t => {
  const h = rig(t);
  h.pair('reef-count');
  assert.throws(() => h.frame('reef-count', { count: 2 }, { at: h.now + 41 }), code('clock_ahead'));
  assert.throws(() => h.frame('reef-count', { closed: true }), code('invalid_input'));
  assert.throws(() => h.frame('reef-count', { commandId: 'cmd-1', result: 'applied' }, { kind: 'ack' }),
    code('invalid_input'));
  const historical = h.frame('reef-count', { count: 2 }, { at: h.now - 90_001 });
  assert.equal(historical.value.usable, false);
  assert.equal(h.edge.device(observer, 'reef-count').sample, null);
  assert.equal(h.edge.device(observer, 'reef-count').nextSequence, 2);
  h.frame('reef-count', { count: 2 }, { at: h.now + 35 });
  assert.equal(h.edge.device(observer, 'reef-count').sample.at, h.now);
  assert.throws(() => h.frame('reef-count', { count: 1 }), code('clock_reversed'));
  assert.equal(h.edge.device(observer, 'reef-count').nextSequence, 3);
});

test('batch continues around invalid frames and lists each per-frame decision', t => {
  const h = rig(t);
  const paired = h.edge.pair(supervisor, 'reef-door', 'door-pair', { boot: 'one', expectedGeneration: 0 }).value;
  const base = { generation: paired.generation, boot: paired.boot, seq: 1, observedAt: h.now, kind: 'sample' };
  const valid = { ...base, data: { closed: true } };
  const result = h.edge.reportBatch(device('reef-door'), 'reef-door', { frames: [
    { ...valid, seq: 2 },
    { ...base, data: { closed: 'yes' } },
    valid,
    { ...valid, seq: 2, data: { closed: false } },
    valid,
  ] }).results;
  assert.deepEqual(result.map(item => item.status), [409, 400, 200, 200, 200]);
  assert.equal(result[0].error.code, 'sequence_expected');
  assert.equal(result[1].error.code, 'invalid_input');
  assert.equal(result[3].value.seq, 2);
  assert.equal(result[4].replay, true);
  assert.equal(h.edge.device(observer, 'reef-door').sample.closed, false);
});

test('persisted clock prevents a restarted gateway from restoring stale samples', t => {
  const h = rig(t, { disk: true });
  h.fresh();
  h.advance(2_500);
  h.edge.tick();
  h.reopen();
  h.advance(-1_000);
  const state = h.edge.zone(observer, 'reef');
  assert.equal(state.signals.occupancy.status, 'stale');
  assert.equal(h.edge.zones(observer).now, 102_500);
  assert.throws(() => h.begin(), code('admission_blocked'));
});
