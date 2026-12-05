import test from 'node:test';
import assert from 'node:assert/strict';
import { EdgeStore } from '../src/store/database.js';
import { readLayout } from '../src/wire/config.js';
import { layoutData, observer, operator, rig, staffAction, supervisor } from './site-support.js';

const code = value => ({ code: value });

function running(h) {
  h.fresh();
  const session = h.begin();
  const command = h.poll();
  h.ack(command);
  h.frame('reef-panel', { mode: 'running', commandId: command.id });
  return { session, command };
}

test('readiness separates missing sensors from unsafe values and enforces matching group size', t => {
  const h = rig(t);
  assert.deepEqual(h.edge.zone(observer, 'reef').reasons, [
    'controller_unpaired', 'occupancy_unpaired', 'guard_unpaired',
  ]);
  h.fresh('reef', 5);
  const crowded = h.edge.zone(observer, 'reef');
  assert.deepEqual(crowded.reasons, ['over_capacity']);
  assert.throws(() => h.begin('reef', 5), code('session_limits'));
  h.frame('reef-count', { count: 3 });
  h.frame('reef-door', { closed: false });
  assert.throws(() => h.begin(), error => {
    assert.deepEqual(error.details.reasons, ['guard_open', 'guest_count_mismatch']);
    return true;
  });
  h.frame('reef-door', { closed: true });
  assert.ok(h.edge.zone(observer, 'reef').canOpen);
  assert.equal(h.begin('reef', 3).phase, 'starting');
  assert.throws(() => h.begin('reef', 3), code('admission_blocked'));
});

test('a staff retry returns the original result, even when another operation has ended the session', t => {
  const h = rig(t);
  h.fresh();
  const initial = h.begin('reef', 2, 5_000, 'start-booking');
  const cancelled = h.edge.end(operator, initial.id, 'stop-booking', staffAction);
  assert.equal(cancelled.value.outcome, 'cancelled_before_delivery');
  const repeated = h.begin('reef', 2, 5_000, 'start-booking');
  assert.deepEqual(repeated, initial);
  assert.throws(() => h.begin('reef', 2, 5_001, 'start-booking'), code('identity_conflict'));
  const events = h.edge.events(observer, { after: 0, limit: 20, session: initial.id }).events;
  assert.deepEqual(events.map(event => event.kind), [
    'session_requested', 'command_created', 'session_starting', 'command_closed', 'session_ended',
  ]);
  assert.equal(events.at(-1).data.certifiedRunMs, 0);
  assert.equal(h.poll(), null);
  assert.equal(h.edge.zone(observer, 'reef').currentSession, null);
});

test('a running observation can precede acknowledgement but neither alone completes startup', t => {
  const h = rig(t);
  h.fresh();
  const session = h.begin();
  const command = h.poll();
  h.frame('reef-panel', { mode: 'running', commandId: command.id });
  assert.equal(h.edge.session(observer, session.id).phase, 'starting');
  h.ack(command);
  const state = h.edge.session(observer, session.id);
  assert.equal(state.phase, 'running');
  assert.equal(state.startedBy, command.id);
  assert.equal(state.runDueAt, h.now + 5_000);
  assert.equal(state.command.status, 'applied');
  assert.equal(state.command.resolution, 'running_confirmed');
  assert.equal(h.poll(), null);
});

test('guard change fences the outstanding start and settlement needs independent idle evidence', t => {
  const h = rig(t, { disk: true });
  const { session, command } = running(h);
  h.advance(125);
  h.frame('reef-door', { closed: false });
  h.reopen();
  let state = h.edge.session(observer, session.id);
  assert.equal(state.phase, 'stopping');
  assert.equal(state.stop.reason, 'guard_open');
  const stop = h.poll();
  assert.equal(stop.action, 'stop');
  assert.ok(stop.ordinal > command.ordinal);
  assert.equal(h.poll(), null);
  h.advance(250);
  assert.deepEqual(h.poll(), { ...stop, attempt: 2 });
  assert.equal(h.ack(command).value.ack.status, 'repeated');
  h.ack(stop);
  assert.equal(h.edge.session(observer, session.id).phase, 'stopping');
  h.frame('reef-panel', { mode: 'idle', commandId: null });
  assert.equal(h.edge.session(observer, session.id).phase, 'stopping');
  h.frame('reef-panel', { mode: 'idle', commandId: stop.id });
  state = h.edge.session(observer, session.id);
  assert.equal(state.phase, 'ended');
  assert.equal(state.outcome, 'stopped');
  assert.equal(state.command.attempts, 2);
  assert.deepEqual(h.edge.zone(observer, 'reef').reasons, ['guard_open']);
});

test('stop timeout preserves uncertainty through restart and supervisor requires fresh post-fence evidence', t => {
  const h = rig(t, { disk: true });
  const { session } = running(h);
  h.advance(50);
  h.edge.end(operator, session.id, h.nextKey(), staffAction);
  const command = h.poll();
  h.advance(5_999);
  h.frame('reef-panel', { mode: 'idle', commandId: command.id });
  h.frame('reef-door', { closed: true });
  h.frame('reef-count', { count: 0 });
  h.advance(1);
  h.edge.tick();
  h.reopen();
  const held = h.edge.zone(observer, 'reef').incident;
  assert.equal(held.reason, 'stop_confirmation_timeout');
  assert.equal(h.ack(command).value.ack.status, 'late');
  assert.equal(h.edge.session(observer, session.id).outcome, 'unconfirmed');
  assert.throws(() => h.edge.clearIncident(supervisor, 'reef', held.id, h.nextKey(), staffAction),
    code('hold_unacknowledged'));
  h.edge.acknowledgeIncident(operator, 'reef', held.id, h.nextKey(), staffAction);
  assert.throws(() => h.edge.clearIncident(operator, 'reef', held.id, h.nextKey(), staffAction),
    code('forbidden'));
  assert.throws(() => h.edge.clearIncident(supervisor, 'reef', held.id, h.nextKey(), staffAction), error => {
    assert.ok(error.details.reasons.includes('idle_evidence_predates_fence'));
    return true;
  });
  h.advance(1);
  h.frame('reef-panel', { mode: 'idle', commandId: command.id });
  const cleared = h.edge.clearIncident(supervisor, 'reef', held.id, h.nextKey(), staffAction).value;
  assert.equal(cleared.cleared.actor, 'supervisor');
  assert.equal(h.edge.zone(observer, 'reef').incident, null);
  assert.deepEqual(h.edge.zone(observer, 'reef').reasons, ['no_guests_present']);
});

test('maintenance interrupts a delivered start, preserves zone isolation and requires empty release', t => {
  const h = rig(t);
  h.fresh();
  h.fresh('village', 5);
  const session = h.begin();
  const start = h.poll();
  assert.throws(() => h.pair('reef-panel', 1), code('controller_in_use'));
  h.edge.maintenance(supervisor, 'reef', h.nextKey(), { enabled: true, reason: '计划检修' });
  const stop = h.poll();
  assert.equal(stop.action, 'stop');
  assert.equal(h.ack(start).value.ack.status, 'late');
  h.ack(stop);
  h.frame('reef-panel', { mode: 'idle', commandId: stop.id });
  assert.equal(h.edge.session(observer, session.id).outcome, 'start_interrupted');
  assert.equal(h.begin('village', 5).phase, 'starting');
  assert.throws(() => h.edge.maintenance(supervisor, 'reef', h.nextKey(), { enabled: false, reason: '检修完成' }),
    code('maintenance_release_blocked'));
  h.frame('reef-count', { count: 0 });
  const release = h.edge.maintenance(supervisor, 'reef', h.nextKey(), { enabled: false, reason: '检修完成' });
  assert.equal(release.value.enabled, false);
  assert.equal(h.edge.zone(observer, 'reef').maintenance, null);
});

test('rejected and unissued acknowledgements have distinct effects on stream and session', t => {
  const h = rig(t);
  h.fresh();
  const session = h.begin();
  assert.throws(() => h.ack({ id: session.commandId }), code('command_not_delivered'));
  assert.equal(h.edge.device(observer, 'reef-panel').nextSequence, 2);
  const command = h.poll();
  h.ack(command, { result: 'rejected', reason: '节目存储不可读' });
  const stop = h.poll();
  assert.equal(stop.action, 'stop');
  assert.throws(() => h.ack(command), code('ack_conflict'));
  h.ack(stop, { result: 'rejected', reason: '设备状态不可确认' });
  const zone = h.edge.zone(observer, 'reef');
  assert.equal(zone.incident.reason, 'stop_rejected');
  assert.equal(zone.lastSession.outcome, 'unconfirmed');
});

test('handoff uses transition timestamps and distinguishes cancelled, certified and open sessions', t => {
  const h = rig(t);
  const { session } = running(h);
  const startAt = h.now;
  h.advance(400);
  h.edge.end(operator, session.id, h.nextKey(), staffAction);
  const stop = h.poll();
  h.advance(100);
  h.ack(stop);
  h.frame('reef-panel', { mode: 'idle', commandId: stop.id });
  const cancelled = h.begin();
  h.edge.end(operator, cancelled.id, h.nextKey(), staffAction);
  const current = h.begin();
  h.advance(1);
  const shift = h.edge.handoff(observer, { from: startAt, to: h.now, zone: 'reef' });
  assert.equal(shift.zones.length, 1);
  assert.equal(shift.zones[0].current.session, current.id);
  assert.equal(shift.totals.requested, 3);
  assert.equal(shift.totals.stopped, 1);
  assert.equal(shift.totals.cancelledBeforeDelivery, 1);
  assert.equal(shift.totals.completedGuests, 2);
  assert.equal(shift.totals.certifiedRunMs, 400);
  assert.ok(shift.eventThrough > 0);
  const halfOpen = h.edge.handoff(observer, { from: startAt, to: h.now - 1 });
  assert.equal(halfOpen.totals.requested, 1);
  assert.equal(halfOpen.totals.completedGuests, 0);
  assert.equal(halfOpen.zones.length, 2);
  assert.throws(() => h.edge.handoff(observer, { from: h.now, to: h.now + 1 }), code('window_open'));
});

test('a second store rejects a modified layout and another writer observes existing commitments', t => {
  const h = rig(t, { disk: true });
  h.fresh();
  const request = h.begin();
  const changed = layoutData();
  changed.zones[0].capacity = 6;
  assert.throws(() => new EdgeStore(h.path, readLayout(changed).fingerprint), code('layout_changed'));
  h.reopen();
  assert.equal(h.edge.zone(observer, 'reef').currentSession.id, request.id);
  assert.throws(() => h.begin(), code('admission_blocked'));
});
