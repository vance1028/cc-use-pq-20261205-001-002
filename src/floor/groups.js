import { absent, conflict } from '../wire/values.js';
import { zoneSignals } from './devices.js';
import { groupReadiness } from './interlocks.js';
import {
  createCommand, expireCommand, loadCommand, releaseStart,
} from '../control/outbox.js';
import { finish, loadFloor, requireStop, saveFloor, start } from './sessions.js';

const STAGING = new Set(['committed', 'ready']);
const OPENING = new Set(['opening', 'confirmed']);
const ACTING = new Set([...STAGING, ...OPENING]);
const SETTLING = new Set(['release', 'release_pending']);
const OCCUPYING = new Set([...ACTING, ...SETTLING]);

export function loadGroups(tx) {
  return tx.list('group').sort((left, right) => left.createdOrdinal - right.createdOrdinal);
}

export function loadGroup(tx, id) {
  const group = tx.get('group', id);
  if (!group) {
    absent('group', id);
  }
  return group;
}

function saveGroup(tx, group) {
  tx.put('group', group.id, group);
}

function zoneOf(layout, id) {
  const zone = layout.zones.get(id);
  if (!zone) {
    absent('zone', id);
  }
  return zone;
}

export function entryFor(group, zoneId) {
  return group.zones.find(entry => entry.zone === zoneId) ?? null;
}

/**
 * The grouping currently keeping a cabin away from other guides, if any. Cabins that have
 * finished their shared opening, or were returned, no longer belong to a live reservation.
 */
export function groupOccupant(tx, zoneId, exceptId = null) {
  for (const group of loadGroups(tx)) {
    if (group.id === exceptId) {
      continue;
    }
    const entry = entryFor(group, zoneId);
    if (entry && OCCUPYING.has(entry.role)) {
      return group;
    }
  }
  return null;
}

function inspect(tx, layout, entry, now) {
  const zone = zoneOf(layout, entry.zone);
  const state = loadFloor(tx, zone);
  return { zone, state, signals: zoneSignals(tx, zone, now) };
}

function readiness(tx, layout, entry, now) {
  const info = inspect(tx, layout, entry, now);
  return { ...info, problems: groupReadiness({ guests: entry.guests }, info.state, info.signals) };
}

function record(tx, group, kind, now, zone, data = {}) {
  tx.record(kind, now, { group: group.id, zone, ...data });
}

function setRole(tx, group, entry, role, now, extra = {}) {
  entry.role = role;
  entry.changedAt = now;
  Object.assign(entry, extra);
  group.changedAt = now;
  saveGroup(tx, group);
}

function refreshStats(group) {
  group.stats.ready = group.zones.filter(entry => entry.role === 'ready').length;
  group.stats.released = group.zones.filter(entry => entry.role === 'released').length;
  group.stats.pending = group.zones.filter(entry => SETTLING.has(entry.role)).length;
}

function settleTerminal(tx, session) {
  if (session?.terminalStop === 'pending') {
    session.terminalStop = 'settled';
    tx.put('session', session.id, session);
  }
}

function requireFreeZone(tx, zone, groupId) {
  const state = loadFloor(tx, zone);
  if (state.current) {
    conflict('group_zone_busy', 'A cabin in this grouping still holds a session', {
      zone: zone.id, reason: 'session_active',
    });
  }
  const other = groupOccupant(tx, zone.id, groupId);
  if (other) {
    conflict('group_zone_busy', 'This cabin is reserved by another grouping', {
      zone: zone.id, reason: 'group_reserved', group: other.id,
    });
  }
}

function validateSpecs(group, zone, entry) {
  if (entry.guests > zone.capacity) {
    conflict('session_limits', 'The requested group exceeds this cabin capacity', {
      zone: zone.id, maxGuests: zone.capacity,
    });
  }
  if (group.durationMs > zone.maxRunMs) {
    conflict('session_limits', 'The requested run exceeds this cabin limit', {
      zone: zone.id, maxRunMs: zone.maxRunMs,
    });
  }
}

function commitZone(tx, layout, group, entry, actor, now) {
  const zone = zoneOf(layout, entry.zone);
  const state = loadFloor(tx, zone);
  requireFreeZone(tx, zone, group.id);
  const session = start(tx, zone, state, {
    program: group.program, guests: entry.guests, durationMs: group.durationMs,
  }, actor, now, group, entry.round, { skipAdmission: true });
  entry.sessionId = session.id;
  entry.commandId = session.commandId;
  entry.readyAt = null;
  entry.problems = [];
  entry.confirmedAt = null;
  entry.floorAt = null;
  entry.releasedAt = null;
  entry.role = 'committed';
  entry.changedAt = now;
  saveFloor(tx, zone, state);
  saveGroup(tx, group);
  record(tx, group, 'group_zone_committed', now, zone.id, {
    session: session.id, commandId: session.commandId, guests: entry.guests, round: entry.round,
  });
  return session;
}

export function createGroup(tx, layout, input, actor, now) {
  if (input.latestStartAt <= now) {
    conflict('group_deadline_passed', 'Choose a latest start later than now', {
      latestStartAt: input.latestStartAt, now,
    });
  }
  const specs = [];
  const seen = new Set();
  for (const spec of input.zones) {
    if (seen.has(spec.zone)) {
      conflict('group_duplicate_zone', 'Each cabin may appear only once in a grouping', { zone: spec.zone });
    }
    seen.add(spec.zone);
    specs.push({ zone: zoneOf(layout, spec.zone), guests: spec.guests });
  }
  for (const spec of specs) {
    validateSpecs(input, spec.zone, spec);
    requireFreeZone(tx, spec.zone, null);
  }
  const id = tx.allocate('group');
  const group = {
    id,
    program: input.program,
    durationMs: input.durationMs,
    latestStartAt: input.latestStartAt,
    coordinator: input.coordinator,
    idleReleaseMs: input.idleReleaseMs,
    actor,
    status: 'active',
    cycle: 1,
    createdOrdinal: Number(/([0-9]+)$/.exec(id)[1]),
    createdAt: now,
    changedAt: now,
    openingAt: null,
    openedAt: null,
    failedAt: null,
    reason: null,
    stats: { requested: specs.length, ready: 0, released: 0, pending: 0, endedSessions: 0 },
    zones: specs.map(spec => ({
      zone: spec.zone.id, name: spec.zone.name, guests: spec.guests, round: 1,
      role: 'committed', sessionId: null, commandId: null, readyAt: null, problems: [],
      confirmedAt: null, floorAt: null, releasedAt: null, changedAt: now,
    })),
  };
  tx.put('group', id, group);
  record(tx, group, 'group_requested', now, specs[0].zone.id, {
    actor, program: group.program, durationMs: group.durationMs,
    latestStartAt: group.latestStartAt, coordinator: group.coordinator,
    cabins: specs.map(spec => spec.zone.id),
    guests: Object.fromEntries(specs.map(spec => [spec.zone.id, spec.guests])),
  });
  for (const entry of group.zones) {
    commitZone(tx, layout, group, entry, actor, now);
  }
  return group;
}

function releaseStartFor(tx, layout, entry, now) {
  const session = entry.sessionId ? tx.get('session', entry.sessionId) : null;
  if (!session || session.phase !== 'starting') {
    return null;
  }
  const zone = zoneOf(layout, entry.zone);
  const state = loadFloor(tx, zone);
  const signals = zoneSignals(tx, zone, now);
  let command = loadCommand(tx, session);
  if (!command || command.resolvedAt !== null) {
    return { session, zone, state, released: false };
  }
  if (command.reserved !== true) {
    return { session, zone, state, released: true };
  }
  if (command.generation !== signals.controller.generation) {
    // The controller was rebound during staging; the old instruction could never be honoured.
    expireCommand(tx, command, now, 'group_replaced_binding');
    command = createCommand(tx, zone, session, 'start', signals.controller, state, now);
    session.commandId = command.id;
    session.controllerGeneration = signals.controller.generation;
    tx.put('session', session.id, session);
    entry.commandId = command.id;
  }
  releaseStart(tx, command, now);
  return { session, zone, state, released: true };
}

function beginOpening(tx, layout, group, now) {
  group.status = 'opening';
  group.openingAt = now;
  group.changedAt = now;
  record(tx, group, 'group_opening', now, group.zones[0].zone, {
    program: group.program, latestStartAt: group.latestStartAt,
  });
  for (const entry of group.zones) {
    if (!STAGING.has(entry.role)) {
      continue;
    }
    const result = releaseStartFor(tx, layout, entry, now);
    if (result?.state) {
      saveFloor(tx, result.zone, result.state);
    }
    setRole(tx, group, entry, 'opening', now, { readyAt: entry.readyAt, problems: [] });
    record(tx, group, 'group_zone_opening', now, entry.zone, {
      session: entry.sessionId, commandId: entry.commandId, program: group.program,
      guests: entry.guests, durationMs: group.durationMs, delivered: Boolean(result?.released),
    });
  }
  refreshStats(group);
  saveGroup(tx, group);
}

function abandon(tx, layout, group, now, reason) {
  group.status = 'ended';
  group.failedAt = now;
  group.changedAt = now;
  group.reason = reason;
  record(tx, group, 'group_abandoned', now, group.zones[0].zone, {
    reason, program: group.program, latestStartAt: group.latestStartAt,
  });
  for (const entry of group.zones) {
    if (!ACTING.has(entry.role)) {
      continue;
    }
    const result = withdraw(tx, layout, entry, now, reason);
    if (result.settled) {
      settleTerminal(tx, result.session);
      setRole(tx, group, entry, 'released', now, {
        releasedAt: now, floorAt: now, problems: [], confirmedAt: null,
      });
      record(tx, group, 'group_zone_released', now, entry.zone, {
        session: result.session?.id ?? null, commandId: entry.commandId, reason, neverIssued: true,
      });
    } else {
      const unresolved = result.session && result.session.phase === 'stopping';
      setRole(tx, group, entry, unresolved ? 'release' : 'release_pending', now, {
        problems: [], confirmedAt: null, releasedAt: null,
        floorAt: now + group.idleReleaseMs,
      });
      record(tx, group, unresolved ? 'group_zone_left_for_confirmation' : 'group_zone_retained',
        now, entry.zone, {
        session: result.session?.id ?? null, commandId: entry.commandId, reason,
      });
    }
  }
  refreshStats(group);
  saveGroup(tx, group);
}

/**
 * Withdraw a cabin's grouped start. A start that never reached the controller is simply
 * cancelled; one that may already have acted must wait for an idle return on its own.
 */
function withdraw(tx, layout, entry, now, reason) {
  const zone = zoneOf(layout, entry.zone);
  const state = loadFloor(tx, zone);
  const session = entry.sessionId ? tx.get('session', entry.sessionId) : null;
  if (!session || session.phase === 'ended' || state.current !== session.id) {
    saveFloor(tx, zone, state);
    return { zone, state, session, settled: true };
  }
  const command = loadCommand(tx, session);
  const starting = command === null ||
    (command.action === 'start' && (command.reserved === true || command.firstDeliveredAt === null));
  if (starting) {
    finish(tx, state, session, command, now, 'cancelled_before_delivery', reason);
    settleTerminal(tx, session);
    saveFloor(tx, zone, state);
    return { zone, state, session, settled: true };
  }
  if (session.phase !== 'stopping') {
    requireStop(tx, zone, state, session, zoneSignals(tx, zone, now), now, reason);
  }
  saveFloor(tx, zone, state);
  return { zone, state, session, settled: false };
}

function openGroup(tx, layout, group, now) {
  for (const entry of group.zones) {
    if (entry.role !== 'confirmed') {
      continue;
    }
    const zone = zoneOf(layout, entry.zone);
    const state = loadFloor(tx, zone);
    const session = tx.get('session', entry.sessionId);
    const command = loadCommand(tx, session);
    session.startedAt = now;
    session.runDueAt = Math.min(now, command.acknowledgement.observedAt) + session.durationMs;
    session.startedBy = command.id;
    expireCommand(tx, command, now, 'running_confirmed');
    session.phase = 'running';
    session.changedAt = now;
    tx.put('session', session.id, session);
    saveFloor(tx, zone, state);
    tx.record('session_running', now, {
      zone: zone.id, session: session.id, commandId: session.commandId, dueAt: session.runDueAt,
    });
    setRole(tx, group, entry, 'open', now);
    record(tx, group, 'group_zone_started', now, entry.zone, { session: session.id });
  }
  group.status = 'opened';
  group.openedAt = now;
  group.changedAt = now;
  group.reason = 'group_opened';
  refreshStats(group);
  saveGroup(tx, group);
  record(tx, group, 'group_opened', now, group.zones[0].zone, {
    program: group.program, cabins: group.zones.map(entry => entry.zone),
  });
}

function settleEntry(tx, layout, group, entry, now) {
  const zone = zoneOf(layout, entry.zone);
  const state = loadFloor(tx, zone);
  if (state.incident) {
    if (entry.role === 'release') {
      setRole(tx, group, entry, 'release_pending', now, { floorAt: now + group.idleReleaseMs });
      saveFloor(tx, zone, state);
    }
    return;
  }
  if (state.current) {
    return;
  }
  if (entry.role === 'release' && now < (entry.floorAt ?? now)) {
    return;
  }
  const session = entry.sessionId ? tx.get('session', entry.sessionId) : null;
  settleTerminal(tx, session);
  setRole(tx, group, entry, 'released', now, {
    releasedAt: now, floorAt: now, problems: [],
  });
  record(tx, group, 'group_zone_released', now, entry.zone, {
    session: session?.id ?? null, commandId: entry.commandId,
  });
  refreshStats(group);
  saveGroup(tx, group);
}

function evaluateStaging(tx, layout, group, now) {
  const staged = group.zones.filter(entry => STAGING.has(entry.role));
  if (staged.length && now > group.latestStartAt) {
    abandon(tx, layout, group, now, 'group_deadline');
    return;
  }
  for (const entry of staged) {
    const info = readiness(tx, layout, entry, now);
    if (info.state.current !== entry.sessionId) {
      // Staff ended a staged session, or a safety transition replaced it.
      abandon(tx, layout, group, now, 'group_session_changed');
      return;
    }
    if (info.state.incident || info.problems.includes('guard_open') ||
        info.problems.includes('controller_fault')) {
      abandon(tx, layout, group, now, 'group_zone_unready');
      return;
    }
    const next = info.problems.length ? 'committed' : 'ready';
    entry.problems = info.problems;
    if (entry.role !== next) {
      setRole(tx, group, entry, next, now, { readyAt: next === 'ready' ? now : null });
      record(tx, group, next === 'ready' ? 'group_zone_ready' : 'group_zone_waiting', now, entry.zone, {
        session: entry.sessionId, missing: info.problems,
      });
    }
  }
  refreshStats(group);
  if (group.stats.ready === group.zones.filter(entry => STAGING.has(entry.role)).length) {
    beginOpening(tx, layout, group, now);
    return;
  }
  saveGroup(tx, group);
}

function evaluateOpening(tx, layout, group, now) {
  const opening = group.zones.filter(entry => OPENING.has(entry.role));
  if (opening.some(entry => entry.role !== 'confirmed') && now > group.latestStartAt) {
    abandon(tx, layout, group, now, 'group_deadline');
    return;
  }
  for (const entry of opening) {
    const zone = zoneOf(layout, entry.zone);
    const state = loadFloor(tx, zone);
    const signals = zoneSignals(tx, zone, now);
    const session = entry.sessionId ? tx.get('session', entry.sessionId) : null;
    if (!session || state.current !== session.id) {
      abandon(tx, layout, group, now, 'group_session_changed');
      return;
    }
    const command = loadCommand(tx, session);
    if (!command) {
      abandon(tx, layout, group, now, 'group_start_unavailable');
      return;
    }
    if (state.incident) {
      abandon(tx, layout, group, now, 'group_safety_hold');
      return;
    }
    if (state.maintenance) {
      abandon(tx, layout, group, now, 'group_maintenance');
      return;
    }
    if (signals.guard.status === 'fresh' && !signals.guard.sample.closed) {
      abandon(tx, layout, group, now, 'group_guard_open');
      return;
    }
    if (signals.controller.status === 'fresh' && signals.controller.sample.mode === 'fault') {
      abandon(tx, layout, group, now, 'group_controller_fault');
      return;
    }
    if (command.status === 'rejected') {
      abandon(tx, layout, group, now, 'group_start_rejected');
      return;
    }
    if (now >= command.expiresAt && entry.role !== 'confirmed') {
      abandon(tx, layout, group, now, 'group_start_timeout');
      return;
    }
    if (entry.role === 'opening' && confirmsGroupedStart(command, signals.controller)) {
      setRole(tx, group, entry, 'confirmed', now, { confirmedAt: now, problems: [] });
      record(tx, group, 'group_zone_confirmed', now, entry.zone, { session: session.id });
    }
  }
  refreshStats(group);
  if (group.zones.filter(entry => OPENING.has(entry.role)).every(entry => entry.role === 'confirmed')) {
    openGroup(tx, layout, group, now);
    return;
  }
  saveGroup(tx, group);
}

export function confirmsGroupedStart(command, signal) {
  if (!command || command.status !== 'applied' || signal.status !== 'fresh' ||
      command.generation !== signal.generation) {
    return false;
  }
  const sample = signal.sample;
  return sample.mode === 'running' && sample.commandId === command.id &&
    sample.observedAt >= command.firstDeliveredAt;
}

export function advanceGroup(tx, layout, group, now) {
  for (const entry of group.zones) {
    if (SETTLING.has(entry.role)) {
      settleEntry(tx, layout, group, entry, now);
    }
  }
  if (group.status === 'active') {
    evaluateStaging(tx, layout, group, now);
    return;
  }
  if (group.status === 'opening') {
    evaluateOpening(tx, layout, group, now);
    return;
  }
  refreshStats(group);
  saveGroup(tx, group);
}

export function advanceGroups(tx, layout, now) {
  for (const group of loadGroups(tx)) {
    advanceGroup(tx, layout, group, now);
  }
}

export function retryGroup(tx, layout, group, input, actor, now) {
  if (group.status === 'opened') {
    conflict('group_opened', 'This grouping already went out together; open a new grouping');
  }
  if (now >= group.latestStartAt) {
    conflict('group_expired', 'This grouping can no longer start before its latest start', {
      latestStartAt: group.latestStartAt, now,
    });
  }
  const candidates = [];
  for (const entry of group.zones) {
    if (ACTING.has(entry.role) || SETTLING.has(entry.role)) {
      conflict('group_zone_busy', 'A cabin in this grouping has not settled its previous attempt', {
        zone: entry.zone, state: entry.role,
      });
    }
    if (entry.role === 'released') {
      candidates.push(entry);
    }
  }
  if (candidates.length < 2) {
    conflict('group_short', 'Too few cabins remain for this grouping; use single sessions', {
      available: candidates.length,
    });
  }
  for (const entry of candidates) {
    const zone = zoneOf(layout, entry.zone);
    const state = loadFloor(tx, zone);
    requireFreeZone(tx, zone, group.id);
    validateSpecs(group, zone, entry);
    saveFloor(tx, zone, state);
  }
  group.idleReleaseMs = input.idleReleaseMs;
  group.cycle += 1;
  group.status = 'active';
  group.failedAt = null;
  group.reason = null;
  group.changedAt = now;
  record(tx, group, 'group_retried', now, candidates[0].zone, {
    actor, cycle: group.cycle, cabins: candidates.map(entry => entry.zone),
  });
  for (const entry of candidates) {
    commitZone(tx, layout, group, entry, actor, now);
  }
  refreshStats(group);
  saveGroup(tx, group);
  return group;
}

export function leaveGroup(tx, groupId, session, now, reason) {
  const group = tx.get('group', groupId);
  if (!group) {
    return;
  }
  group.stats.endedSessions += 1;
  group.changedAt = now;
  saveGroup(tx, group);
  tx.record('group_zone_session_ended', now, {
    group: groupId, zone: session.zone, session: session.id, reason, outcome: session.outcome,
  });
}

export function groupView(group) {
  const waitingOn = group.zones.filter(entry => STAGING.has(entry.role) && entry.role !== 'ready')
    .map(entry => ({ zone: entry.zone, name: entry.name, missing: entry.problems }));
  const opening = group.zones.filter(entry => OPENING.has(entry.role)).map(entry => ({
    zone: entry.zone, name: entry.name, confirmed: entry.role === 'confirmed', at: entry.confirmedAt,
  }));
  const released = group.zones.filter(entry => entry.role === 'released').map(entry => ({
    zone: entry.zone, name: entry.name, at: entry.releasedAt,
  }));
  const pending = group.zones.filter(entry => SETTLING.has(entry.role)).map(entry => ({
    zone: entry.zone, name: entry.name, session: entry.sessionId, availableFrom: entry.floorAt,
  }));
  const retryable = group.zones.filter(entry => entry.role === 'released');
  return {
    id: group.id,
    status: group.status,
    program: group.program,
    durationMs: group.durationMs,
    latestStartAt: group.latestStartAt,
    coordinator: group.coordinator,
    actor: group.actor,
    cycle: group.cycle,
    createdAt: group.createdAt,
    changedAt: group.changedAt,
    openingAt: group.openingAt,
    openedAt: group.openedAt,
    failedAt: group.failedAt,
    reason: group.reason,
    waitingOn,
    opening,
    released,
    pendingConfirmation: pending,
    canRetry: group.status !== 'opened' && pending.length === 0 && retryable.length >= 2,
    stats: group.stats,
    zones: group.zones.map(entry => ({
      zone: entry.zone,
      name: entry.name,
      guests: entry.guests,
      round: entry.round,
      state: entry.role,
      session: entry.sessionId,
      commandId: entry.commandId,
      readyAt: entry.readyAt,
      confirmedAt: entry.confirmedAt,
      missing: STAGING.has(entry.role) ? entry.problems : [],
      releasedAt: entry.releasedAt,
      availableFrom: SETTLING.has(entry.role) ? entry.floorAt : entry.releasedAt,
    })),
  };
}
