import { absent, conflict } from '../wire/values.js';
import { clearReasons } from './interlocks.js';

export function hold(tx, zone, floor, now, reason, command = null, session = floor.current) {
  if (floor.incident) {
    if (command && command.expiresAt > floor.incident.fencedUntil) {
      floor.incident.fencedUntil = command.expiresAt;
      tx.put('incident', floor.incident.id, floor.incident);
    }
    return floor.incident;
  }
  const id = `hold-${tx.record('safety_hold_opened', now, {
    zone: zone.id, session, reason, commandId: command?.id ?? null,
  })}`;
  floor.incident = {
    id, zone: zone.id, session, reason, openedAt: now,
    commandId: command?.id ?? null,
    fencedUntil: command?.expiresAt ?? now,
    acknowledgement: null,
    cleared: null,
  };
  tx.put('incident', id, floor.incident);
  return floor.incident;
}

export function acknowledgeHold(tx, zone, floor, now, id, note, actor) {
  const incident = tx.get('incident', id);
  if (!incident || incident.zone !== zone.id) {
    absent('safety hold', id);
  }
  if (incident.cleared || floor.incident?.id !== id) {
    conflict('hold_closed', 'This safety hold is already closed');
  }
  if (incident.acknowledgement) {
    conflict('hold_acknowledged', 'This safety hold has already been acknowledged');
  }
  incident.acknowledgement = { actor, reason: note.reason, at: now };
  tx.put('incident', id, incident);
  floor.incident = incident;
  tx.record('safety_hold_acknowledged', now, {
    zone: zone.id, session: incident.session, id, actor, reason: note.reason,
  });
  return incident;
}

export function clearHold(tx, zone, floor, signals, now, note, actor) {
  if (!floor.incident) {
    conflict('no_hold', 'There is no safety hold to clear');
  }
  const incident = floor.incident;
  if (!incident.acknowledgement) {
    conflict('hold_unacknowledged', 'Acknowledge the incident before clearing the hold');
  }
  const reasons = clearReasons(floor, signals, zone, now);
  if (reasons.length) {
    conflict('release_blocked', 'The zone cannot be returned to service', { reasons });
  }
  incident.cleared = { actor, reason: note.reason, at: now };
  tx.put('incident', incident.id, incident);
  floor.incident = null;
  tx.record('safety_hold_cleared', now, {
    zone: zone.id, session: incident.session, id: incident.id, actor, reason: note.reason,
  });
  return incident;
}

export function changeMaintenance(tx, zone, floor, signals, now, input, actor) {
  if (Boolean(floor.maintenance) === input.enabled) {
    conflict('maintenance_unchanged', `Maintenance is already ${input.enabled ? 'enabled' : 'disabled'}`);
  }
  if (!input.enabled) {
    const reasons = clearReasons(floor, signals, zone, now);
    if (floor.incident) {
      reasons.push('safety_hold');
    }
    if (reasons.length) {
      conflict('maintenance_release_blocked', 'Complete maintenance release checks first', { reasons });
    }
  }
  const change = { actor, reason: input.reason, at: now };
  floor.maintenance = input.enabled ? change : null;
  tx.record(input.enabled ? 'maintenance_enabled' : 'maintenance_disabled', now, {
    zone: zone.id, session: floor.current, ...change,
  });
  return { enabled: input.enabled, ...change };
}
