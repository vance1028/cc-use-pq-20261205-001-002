import test from 'node:test';
import assert from 'node:assert/strict';
import { device, httpRig, observer, operator, rig, supervisor } from './site-support.js';

const code = value => ({ code: value });

function groupsRig(t, options) {
  const h = rig(t, options);
  function freshAll(guests = { reef: 2, village: 3 }) {
    for (const [zone, count] of Object.entries(guests)) {
      h.fresh(zone, count);
    }
  }
  function group(rooms = [['reef', 2], ['village', 3]], { latest = 4_000, durationMs = 5_000 } = {}) {
    return h.edge.assignGroup(operator, h.nextKey(), {
      program: 'coral', durationMs, latestStartAt: h.now + latest,
      coordinator: 'guide-1', zones: rooms.map(([zone, guests]) => ({ zone, guests })), idleReleaseMs: 500,
    }).value;
  }
  function roster(id) {
    return h.edge.group(observer, id);
  }
  function poll(zone) {
    const id = `${zone}-panel`;
    const { generation, boot } = h.edge.device(device(id), id);
    return h.edge.poll(device(id), id, { generation, boot }).command;
  }
  function ack(zone, command, data = {}) {
    return h.frame(`${zone}-panel`, { commandId: command.id, result: 'applied', ...data }, { kind: 'ack' }).value;
  }
  return { ...h, freshAll, group, roster, poll, ack };
}

test('ready cabins stay reserved until the whole grouping can be handed over', t => {
  const h = groupsRig(t);
  h.freshAll();
  const group = h.group();
  const view = h.roster(group.id);
  assert.equal(view.status, 'opening');
  assert.equal(h.edge.session(observer, view.zones[0].session).phase, 'starting');
  assert.equal(h.edge.zone(observer, 'reef').group, group.id);
  assert.equal(h.edge.zone(observer, 'village').group, group.id);
  assert.throws(() => h.begin('reef', 2), error => {
    assert.deepEqual(error.details.reasons, ['group_reserved']);
    return true;
  });
  assert.ok(h.edge.zone(observer, 'reef').reasons.includes('group_reserved'));
});

test('an unready cabin withholds every grouped start from its controllers', t => {
  const h = groupsRig(t);
  h.freshAll();
  h.frame('reef-count', { count: 0 });
  const group = h.group();
  const view = h.roster(group.id);
  assert.equal(view.status, 'active');
  assert.deepEqual(view.waitingOn.map(item => item.zone), ['reef']);
  assert.deepEqual(view.waitingOn[0].missing, ['guest_count_mismatch']);
  assert.equal(h.poll('reef'), null);
  assert.equal(h.poll('village'), null);
  assert.throws(() => h.group(), code('group_zone_busy'));
  assert.throws(() => h.begin('reef', 2), code('admission_blocked'));
});

test('a grouping opens once only after both cabins confirm on their own devices', t => {
  const h = groupsRig(t);
  h.freshAll();
  const group = h.group();
  const view = h.roster(group.id);
  const reef = view.zones.find(entry => entry.zone === 'reef');
  const village = view.zones.find(entry => entry.zone === 'village');
  const reefStart = h.poll('reef');
  h.ack('reef', reefStart);
  h.frame('reef-panel', { mode: 'running', commandId: reefStart.id });
  assert.equal(h.edge.session(observer, reef.session).phase, 'starting');
  assert.equal(h.edge.session(observer, reef.session).startedAt, null);
  assert.equal(h.roster(group.id).status, 'opening');
  assert.equal(h.poll('village').id, village.commandId, 'both starts are handed over together');
  h.ack('village', { id: village.commandId });
  h.frame('village-panel', { mode: 'running', commandId: village.commandId });
  const opened = h.roster(group.id);
  assert.equal(opened.status, 'opened');
  for (const entry of opened.zones) {
    const session = h.edge.session(observer, entry.session);
    assert.equal(session.phase, 'running');
    assert.ok(session.startedAt > 0);
  }
});

test('a cabin whose controller acted early is still alone when its partner opens a door', t => {
  const h = groupsRig(t);
  h.freshAll();
  h.frame('reef-count', { count: 0 });
  h.frame('village-count', { count: 0 });
  const group = h.group();
  h.frame('reef-count', { count: 2 });
  h.frame('village-count', { count: 3 });
  assert.equal(h.roster(group.id).status, 'opening');
  const reef = h.roster(group.id).zones.find(entry => entry.zone === 'reef');
  const start = h.poll('reef');
  h.ack('reef', start);
  h.frame('reef-panel', { mode: 'running', commandId: start.id });
  h.frame('village-door', { closed: false });
  h.edge.tick();
  const failed = h.roster(group.id);
  assert.equal(failed.status, 'ended');
  assert.equal(failed.reason, 'group_guard_open');
  const session = h.edge.session(observer, reef.session);
  assert.equal(session.startedAt, null, 'the faster cabin must not become a public session');
  assert.ok(['stopping', 'ended'].includes(session.phase));
  assert.equal(h.edge.zone(observer, 'reef').currentSession?.phase !== 'running', true);
  assert.ok(['release', 'release_pending'].includes(failed.zones.find(entry => entry.zone === 'reef').state));
});

test('missing the deadline keeps cabins that may have acted aside for confirmation', t => {
  const h = groupsRig(t);
  h.freshAll();
  const view = h.roster(h.group([['reef', 2], ['village', 3]], { latest: 500 }).id);
  const group = view.id;
  assert.equal(h.roster(group).status, 'opening');
  for (const zone of ['reef', 'village']) {
    const polled = h.poll(zone);
    assert.ok(polled, `${zone} should already hold its grouped start`);
    h.ack(zone, polled);
  }
  h.advance(600);
  h.edge.tick();
  const reef = { commandId: h.roster(group).zones.find(entry => entry.zone === 'reef').commandId };
  const village = { commandId: h.roster(group).zones.find(entry => entry.zone === 'village').commandId };
  const stops = new Map();
  for (const zone of ['reef', 'village']) {
    stops.set(zone, h.poll(zone));
  }
  for (const [zone, stop] of stops) {
    assert.equal(stop.action, 'stop');
    h.ack(zone, stop);
  }
  const failed = h.roster(group);
  assert.equal(failed.status, 'ended');
  assert.equal(failed.reason, 'group_deadline');
  assert.deepEqual(failed.pendingConfirmation.map(entry => entry.zone).sort(), ['reef', 'village']);
  assert.equal(failed.canRetry, false);
  for (const entry of failed.zones) {
    assert.equal(h.edge.session(observer, entry.session).phase, 'stopping');
    assert.equal(h.edge.session(observer, entry.session).startedAt, null);
  }
  for (const [zone, stop] of stops) {
    h.frame(`${zone}-panel`, { mode: 'idle', commandId: stop.id });
  }
  h.advance(600);
  h.edge.tick();
  const settled = h.roster(group);
  assert.equal(settled.pendingConfirmation.length, 0);
  assert.deepEqual(settled.released.map(entry => entry.zone).sort(), ['reef', 'village']);
  assert.equal(h.edge.zone(observer, 'reef').group, null);
  assert.equal(h.edge.zone(observer, 'village').group, null);
});

test('cabins that never reached a controller are handed back immediately at the deadline', t => {
  const h = groupsRig(t);
  h.freshAll();
  h.frame('reef-count', { count: 0 });
  const group = h.group([['reef', 2], ['village', 3]], { latest: 2_000 });
  h.frame('village-count', { count: 0 });
  h.advance(2_500);
  h.edge.tick();
  const failed = h.roster(group.id);
  assert.equal(failed.status, 'ended');
  assert.equal(failed.reason, 'group_deadline');
  assert.deepEqual(failed.zones.map(entry => entry.state), ['released', 'released']);
  for (const entry of failed.zones) {
    assert.equal(h.edge.session(observer, entry.session).outcome, 'cancelled_before_delivery');
    assert.equal(h.edge.zone(observer, entry.zone).group, null);
  }
});

test('a cabin still under confirmation blocks retrying the rest of the grouping', t => {
  const h = groupsRig(t);
  h.freshAll();
  const group = h.group([['reef', 2], ['village', 3]], { latest: 4_000 });
  assert.equal(h.roster(group.id).status, 'opening');
  const starts = new Map(['reef', 'village'].map(zone => [zone, h.poll(zone)]));
  for (const [zone, start] of starts) {
    h.ack(zone, start, { result: 'rejected', reason: '设备状态不可确认' });
  }
  h.edge.tick();
  const failed = h.roster(group.id);
  assert.equal(failed.status, 'ended');
  assert.equal(failed.reason, 'group_start_rejected');
  assert.equal(failed.zones.every(entry => entry.state !== 'released'), true);
  // A rejected start still needs a confirmed idle return before the cabin can be reused.
  const stops = new Map(['reef', 'village'].map(zone => [zone, h.poll(zone)]));
  for (const [zone, stop] of stops) {
    assert.equal(stop.action, 'stop');
    h.ack(zone, stop, { result: 'rejected', reason: '设备状态不可确认' });
  }
  h.edge.tick();
  const held = h.roster(group.id);
  assert.equal(held.zones.every(entry => entry.state === 'release_pending'), true);
  assert.equal(held.canRetry, false);
  assert.throws(() => h.edge.retry(operator, group.id, h.nextKey(), { idleReleaseMs: 500 }),
    code('group_zone_busy'));
});

test('retrying surviving cabins starts a new round under the same agreed deadline', t => {
  const h = groupsRig(t);
  h.freshAll();
  h.frame('village-door', { closed: false });
  const group = h.group([['reef', 2], ['village', 3]], { latest: 2_000 });
  const failed = h.roster(group.id);
  assert.equal(failed.status, 'ended');
  assert.equal(failed.reason, 'group_zone_unready');
  assert.equal(failed.canRetry, true);
  h.frame('village-door', { closed: true });
  const retried = h.edge.retry(operator, group.id, h.nextKey(), { idleReleaseMs: 500 }).value;
  assert.ok(['active', 'opening'].includes(retried.status));
  assert.equal(retried.cycle, 2);
  assert.equal(retried.latestStartAt, group.latestStartAt);
  for (const entry of retried.zones) {
    assert.equal(h.edge.session(observer, entry.session).group, group.id);
    assert.notEqual(entry.session, failed.zones.find(item => item.zone === entry.zone).session);
  }
});

let reopenEdge;
test('an old grouping instruction and its retry never reach the same cabin together', t => {
  const h = groupsRig(t, { disk: true });
  h.freshAll();
  h.frame('village-door', { closed: false });
  const first = h.group([['reef', 2], ['village', 3]], { latest: 2_000 });
  assert.equal(h.roster(first.id).status, 'ended');
  h.frame('village-door', { closed: true });
  h.edge.tick();
  const retried = h.edge.retry(operator, first.id, h.nextKey(), { idleReleaseMs: 500 }).value;
  const view = h.roster(retried.id);
  assert.equal(view.cycle, 2);
  for (const entry of view.zones) {
    assert.equal(h.edge.zone(observer, entry.zone).group, retried.id);
    assert.equal(h.edge.session(observer, entry.session).phase, 'starting');
  }
  assert.ok(view.zones.length >= 2);
  const saved = new Map(view.zones.map(entry => [entry.zone, entry.session]));
  reopenEdge = h.reopen();
  const reopened = reopenEdge.group(observer, retried.id);
  assert.equal(reopened.cycle, 2);
  for (const entry of reopened.zones) {
    assert.equal(reopenEdge.zone(observer, entry.zone).group, retried.id);
    assert.equal(saved.get(entry.zone), entry.session);
    assert.equal(reopenEdge.session(observer, entry.session).phase, 'starting');
  }
  const occupied = reopenEdge.zones(observer).zones.filter(zone => zone.group === retried.id);
  assert.equal(occupied.length, reopened.zones.length);
  assert.throws(() => reopenEdge.begin(operator, 'reef', h.nextKey(), {
    program: 'coral', guests: 2, durationMs: 5_000,
  }), code('admission_blocked'));
});

test('handoff counts grouped assignments, openings and abandonments', t => {
  const h = groupsRig(t);
  const from = h.now;
  h.freshAll();
  const group = h.group();
  for (const zone of ['reef', 'village']) {
    const start = h.poll(zone);
    h.ack(zone, start);
    h.frame(`${zone}-panel`, { mode: 'running', commandId: start.id });
  }
  assert.equal(h.roster(group.id).status, 'opened');
  h.advance(1);
  const report = h.edge.handoff(observer, { from, to: h.now + 1, zone: 'reef' });
  assert.equal(report.totals.groupsAssigned, 1);
  assert.equal(report.totals.groupsOpened, 1);
  assert.equal(report.totals.requested, 1);
  assert.equal(report.zones[0].summary.requested, 1);
});

test('an ungrouped cabin can still be opened by another guide', t => {
  const h = groupsRig(t);
  h.freshAll();
  h.frame('reef-count', { count: 0 });
  h.frame('village-count', { count: 0 });
  const pair = h.group([['reef', 2], ['village', 3]], { latest: 4_000 });
  assert.equal(h.roster(pair.id).status, 'active');
  for (const zone of ['reef', 'village']) {
    assert.throws(() => h.begin(zone, zone === 'reef' ? 2 : 3), code('admission_blocked'));
  }
  h.frame('reef-count', { count: 2 });
  h.frame('village-count', { count: 3 });
  h.edge.tick();
  assert.equal(h.roster(pair.id).status, 'opening');
  for (const zone of ['reef', 'village']) {
    const start = h.poll(zone);
    h.ack(zone, start);
    h.frame(`${zone}-panel`, { mode: 'running', commandId: start.id });
  }
  assert.equal(h.roster(pair.id).status, 'opened');
  for (const zone of ['reef', 'village']) {
    assert.equal(h.edge.zone(observer, zone).group, null);
  }
});

test('restarting keeps grouped starts reserved until the whole grouping is ready', t => {
  const h = groupsRig(t, { disk: true });
  h.freshAll();
  h.frame('reef-count', { count: 0 });
  const group = h.group();
  assert.equal(h.roster(group.id).status, 'active');
  assert.equal(h.poll('village'), null);
  const reopenedEdge = h.reopen();
  const reopened = reopenedEdge.group(observer, group.id);
  assert.equal(reopened.status, 'active');
  assert.equal(reopenedEdge.zone(observer, 'reef').currentSession.phase, 'starting');
  assert.equal(h.poll('village'), null);
  const villageSession = reopened.zones.find(entry => entry.zone === 'village').session;
  assert.equal(reopenedEdge.session(observer, villageSession).command.reserved, true);
  h.frame('reef-count', { count: 2 });
  reopenedEdge.tick();
  const opening = reopenedEdge.group(observer, group.id);
  assert.equal(opening.status, 'opening');
  assert.ok(h.poll('village'));
});

test('a grouping refuses a cabin a single guide already committed', t => {
  const h = groupsRig(t);
  h.freshAll();
  assert.equal(h.begin('reef', 2).phase, 'starting');
  assert.throws(() => h.group(), code('group_zone_busy'));
});

test('a finished grouping frees its cabins for ordinary single bookings', t => {
  const h = groupsRig(t);
  h.freshAll();
  const group = h.group();
  for (const zone of ['reef', 'village']) {
    const start = h.poll(zone);
    h.ack(zone, start);
    h.frame(`${zone}-panel`, { mode: 'running', commandId: start.id });
  }
  assert.equal(h.roster(group.id).status, 'opened');
  for (const zone of ['reef', 'village']) {
    const session = h.edge.zone(observer, zone).currentSession;
    h.edge.end(operator, session.id, h.nextKey(), { reason: '整场结束' });
    const stop = h.poll(zone);
    h.ack(zone, stop);
    h.frame(`${zone}-panel`, { mode: 'idle', commandId: stop.id });
  }
  h.frame('reef-count', { count: 0 });
  h.frame('village-count', { count: 0 });
  assert.equal(h.edge.zone(observer, 'reef').group, null);
  assert.equal(h.roster(group.id).status, 'opened');
  h.frame('reef-count', { count: 1 });
  h.frame('village-door', { closed: true });
  assert.equal(h.begin('reef', 1).phase, 'starting');
});

test('group routes share a path across methods and stay inside staff scope', async t => {
  const h = groupsRig(t);
  h.freshAll();
  const { call, errors } = await httpRig(t, h);
  assert.equal((await call('/v1/groups?unknown=x')).data.error.code, 'invalid_query');
  assert.equal((await call('/v1/groups', { actor: 'reef-panel' })).status, 403);
  assert.equal((await call('/v1/groups', { actor: 'observer' })).status, 200);
  assert.equal((await call('/v1/groups/missing', { actor: 'observer' })).status, 404);
  const body = {
    program: 'coral', durationMs: 5_000, latestStartAt: h.now + 4_000,
    coordinator: 'guide-1', idleReleaseMs: 500,
    zones: [{ zone: 'reef', guests: 2 }, { zone: 'village', guests: 3 }],
  };
  const created = await call('/v1/groups', { actor: 'observer', key: 'g1', body });
  assert.equal(created.status, 403);
  assert.equal((await call('/v1/groups/group-1/retry', { actor: 'reef-panel', key: 'd', body: { idleReleaseMs: 500 } })).status, 403);
  const wrong = await call('/v1/groups', { body: { ...body, zones: [] } });
  assert.equal(wrong.status, 400);
  h.freshAll();
  body.latestStartAt = h.now + 4_000;
  const assigned = await call('/v1/groups', { actor: 'operator', key: 'g2', body });
  assert.equal(assigned.status, 200);
  const view = assigned.data.value;
  assert.ok(['active', 'opening', 'opened'].includes(view.status), view.status);
  const routed = await call(`/v1/groups/${view.id}`, { actor: 'observer' });
  assert.equal(routed.data.id, view.id);
  assert.equal(routed.data.program, 'coral');
  const retried = await call(`/v1/groups/${view.id}/retry`, {
    actor: 'operator', key: 'g3', body: { idleReleaseMs: 500 },
  });
  assert.equal(retried.status, 409);
  assert.ok(['group_zone_busy', 'group_opened'].includes(retried.data.error.code));
  assert.deepEqual(errors, []);
});
