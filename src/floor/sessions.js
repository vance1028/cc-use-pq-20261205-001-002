import { absent, conflict } from '../wire/values.js';
import { zoneSignals } from './devices.js';
import { admissionReasons, operationReasons } from './interlocks.js';
import { hold } from './incidents.js';
import {
  commandView, confirmsPhysicalState, createCommand, expireCommand, loadCommand,
} from '../control/outbox.js';
import { leaveGroup } from './groups.js';

export function loadFloor(tx, zone) {
  return tx.get('zone', zone.id) ?? {
    current: null,
    lastSession: null,
    commandCounter: 0,
    maintenance: null,
    incident: null,
  };
}

export function saveFloor(tx, zone, state) {
  tx.put('zone', zone.id, state);
}

export function getSession(tx, id) {
  const session = tx.get('session', id);
  if (!session) {
    absent('session', id);
  }
  return session;
}

export function sessionView(tx, session) {
  return {
    ...session,
    command: commandView(loadCommand(tx, session)),
  };
}

function saveSession(tx, session) {
  tx.put('session', session.id, session);
}

function transition(tx, session, phase, now, details) {
  session.phase = phase;
  session.changedAt = now;
  saveSession(tx, session);
  tx.record(`session_${phase}`, now, {
    zone: session.zone, session: session.id, commandId: session.commandId, ...details,
  });
}

export function start(tx, zone, state, input, actor, now, group = null, groupOrdinal = 0, options = {}) {
  if (!options.skipAdmission && (input.guests > zone.capacity || input.durationMs > zone.maxRunMs)) {
    conflict('session_limits', 'The requested group or duration exceeds this zone limits', {
      maxGuests: zone.capacity, maxRunMs: zone.maxRunMs,
    });
  }
  const signals = zoneSignals(tx, zone, now);
  const reasons = options.skipAdmission
    ? []
    : admissionReasons(state, signals, zone, input.guests, options.groupOccupied ?? false);
  if (reasons.length) {
    conflict('admission_blocked', 'The zone is not ready for this group', { reasons });
  }
  const id = tx.allocate('session');
  tx.record('session_requested', now, {
    zone: zone.id, session: id, actor, program: input.program, guests: input.guests, durationMs: input.durationMs,
    group: group?.id ?? null,
    supportingSamples: Object.fromEntries(Object.entries(signals).map(([role, signal]) => [
      role, { generation: signal.generation, seq: signal.sample.seq },
    ])),
  });
  const session = {
    id, zone: zone.id, ...input, actor,
    requestedAt: now, changedAt: now, startedAt: null, endedAt: null, runDueAt: null,
    commandId: null, startedBy: null, outcome: null, stop: null,
    controllerGeneration: signals.controller.generation,
  };
  if (group) {
    session.group = group.id;
    session.groupOrdinal = groupOrdinal;
  }
  const command = createCommand(tx, zone, session, 'start', signals.controller, state, now);
  session.commandId = command.id;
  state.current = id;
  transition(tx, session, 'starting', now, { actor });
  return session;
}

export function finish(tx, state, session, command, now, outcome, reason) {
  expireCommand(tx, command, now, reason);
  session.endedAt = now;
  session.outcome = outcome;
  state.current = null;
  state.lastSession = session.id;
  const { group } = session;
  if (group) {
    // A grouped cabin keeps counting as committed until its standing return has been settled.
    // Once the grouping has gone out to guests, each cabin runs like any normal session.
    const record = tx.get('group', group);
    session.terminalStop = record?.status === 'opened' ? 'settled' : 'pending';
    leaveGroup(tx, group, session, now, reason);
  }
  const certifiedRunMs = outcome === 'stopped' ? Math.max(0, Math.min(
    now, session.runDueAt, session.stop.requestedAt,
  ) - session.startedAt) : 0;
  transition(tx, session, 'ended', now, {
    outcome, reason, startedAt: session.startedAt, guests: session.guests, certifiedRunMs,
  });
}

export function requireStop(tx, zone, state, session, signals, now, reason, actor = null) {
  const previous = loadCommand(tx, session);
  session.stop = { reason, actor, requestedAt: now, priorExpiry: previous?.expiresAt ?? null };
  if (session.phase === 'starting' && (previous === null || previous.firstDeliveredAt === null)) {
    finish(tx, state, session, previous, now, 'cancelled_before_delivery', reason);
    return;
  }
  expireCommand(tx, previous, now, reason);
  if (signals.controller.generation !== session.controllerGeneration) {
    hold(tx, zone, state, now, 'controller_binding_changed', previous);
    finish(tx, state, session, previous, now, 'unconfirmed', 'controller_binding_changed');
    return;
  }
  const command = createCommand(tx, zone, session, 'stop', signals.controller, state, now);
  session.commandId = command.id;
  transition(tx, session, 'stopping', now, { reason, actor });
}

export function requestStop(tx, zone, state, session, now, note, actor) {
  if (state.current !== session.id || session.phase === 'ended') {
    conflict('session_inactive', 'This session no longer has control of the zone');
  }
  if (session.phase === 'stopping') {
    conflict('already_stopping', 'The zone is already waiting for a stop');
  }
  requireStop(tx, zone, state, session, zoneSignals(tx, zone, now), now, note.reason, actor);
  return sessionView(tx, session);
}

function settleStop(tx, zone, state, session, command, signals, now) {
  if (confirmsPhysicalState(command, signals.controller) && now < command.expiresAt) {
    const outcome = session.startedAt === null ? 'start_interrupted' : 'stopped';
    finish(tx, state, session, command, now, outcome, 'idle_confirmed');
    return;
  }
  let reason = null;
  if (signals.controller.generation !== command.generation) {
    reason = 'controller_binding_changed';
  } else if (command.status === 'rejected') {
    reason = 'stop_rejected';
  } else if (now >= command.expiresAt) {
    reason = 'stop_confirmation_timeout';
  }
  if (reason) {
    hold(tx, zone, state, now, reason, { ...command, expiresAt: Math.max(command.expiresAt, session.stop.priorExpiry) });
    finish(tx, state, session, command, now, 'unconfirmed', reason);
  }
}

function checkIdle(tx, zone, state, signals, now) {
  if (signals.controller.status === 'fresh' && signals.controller.sample.mode === 'running') {
    hold(tx, zone, state, now, 'uncommanded_run');
  }
}

function stopReason(session, command, signals, state, zone, now) {
  if (state.maintenance) {
    return 'maintenance_enabled';
  }
  if (command?.reserved && session.phase === 'starting') {
    // A grouped start held for its peers is governed by the grouping, not the single-cabin timer.
    if (signals.controller.generation !== session.controllerGeneration) {
      return 'controller_binding_changed';
    }
    return null;
  }
  const reasons = operationReasons(session, signals, zone);
  if (reasons.length) {
    return reasons[0];
  }
  if (session.phase === 'starting') {
    if (command.status === 'rejected') {
      return 'start_rejected';
    }
    if (now >= command.expiresAt) {
      return 'start_confirmation_timeout';
    }
  } else if (now >= session.runDueAt) {
    return 'scheduled_end';
  }
  return null;
}

export function reconcile(tx, zone, state, now) {
  const signals = zoneSignals(tx, zone, now);
  if (!state.current) {
    checkIdle(tx, zone, state, signals, now);
    return;
  }
  const session = getSession(tx, state.current);
  const command = loadCommand(tx, session);
  if (session.group) {
    const group = tx.get('group', session.group);
    if (group && group.status === 'opening') {
      // The grouping confirms every cabin together before any of them counts as running.
      return;
    }
  }
  if (command?.reserved) {
    // A grouped start is still held back; the group decides when to release or abandon it.
    return;
  }
  if (session.phase === 'stopping') {
    settleStop(tx, zone, state, session, command, signals, now);
    return;
  }
  const reason = stopReason(session, command, signals, state, zone, now);
  if (reason) {
    requireStop(tx, zone, state, session, signals, now, reason);
    if (!state.current) {
      checkIdle(tx, zone, state, signals, now);
    }
    return;
  }
  if (session.phase === 'starting' && confirmsPhysicalState(command, signals.controller)) {
    session.startedAt = now;
    session.runDueAt = Math.min(now, command.acknowledgement.observedAt) + session.durationMs;
    session.startedBy = command.id;
    expireCommand(tx, command, now, 'running_confirmed');
    transition(tx, session, 'running', now, { dueAt: session.runDueAt });
    if (now >= session.runDueAt) {
      requireStop(tx, zone, state, session, signals, now, 'scheduled_end');
    }
  }
}
