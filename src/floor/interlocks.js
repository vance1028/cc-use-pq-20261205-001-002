import { zoneSignals } from './devices.js';

export function signalReasons(signals, zone) {
  const problems = [];
  for (const [role, signal] of Object.entries(signals)) {
    if (signal.status !== 'fresh') {
      problems.push(`${role}_${signal.status}`);
    }
  }
  if (signals.guard.status === 'fresh' && !signals.guard.sample.closed) {
    problems.push('guard_open');
  }
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count > zone.capacity) {
    problems.push('over_capacity');
  }
  if (signals.controller.status === 'fresh' && signals.controller.sample.mode === 'fault') {
    problems.push('controller_fault');
  }
  return problems;
}

export function admissionReasons(state, signals, zone, requestedGuests, groupOccupied = false) {
  const reasons = signalReasons(signals, zone);
  if (state.maintenance) {
    reasons.push('maintenance');
  }
  if (state.incident) {
    reasons.push('safety_hold');
  }
  if (groupOccupied) {
    reasons.push('group_reserved');
  }
  if (state.current) {
    reasons.push('session_active');
  }
  if (signals.controller.status === 'fresh' && signals.controller.sample.mode !== 'idle') {
    reasons.push('controller_not_idle');
  }
  if (signals.occupancy.status === 'fresh') {
    const { count } = signals.occupancy.sample;
    if (requestedGuests !== undefined && count !== requestedGuests) {
      reasons.push('guest_count_mismatch');
    }
    if (requestedGuests === undefined && count === 0) {
      reasons.push('no_guests_present');
    }
  }
  return reasons;
}

export function operationReasons(operation, signals, zone) {
  const reasons = signalReasons(signals, zone);
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count !== operation.guests) {
    reasons.push('guest_count_changed');
  }
  if (signals.controller.generation !== operation.controllerGeneration) {
    reasons.push('controller_binding_changed');
  }
  if (signals.controller.status === 'fresh') {
    const { mode, commandId } = signals.controller.sample;
    if (operation.phase === 'running') {
      if (mode !== 'running' || commandId !== operation.startedBy) {
        reasons.push('unexpected_controller_state');
      }
    } else if (mode === 'running' && commandId !== operation.commandId) {
      reasons.push('foreign_run');
    }
  }
  return reasons;
}

export function clearReasons(state, signals, zone, now) {
  const reasons = signalReasons(signals, zone);
  if (state.current) {
    reasons.push('session_active');
  }
  const controller = signals.controller;
  if (controller.status === 'fresh') {
    if (controller.sample.mode !== 'idle') {
      reasons.push('controller_not_idle');
    }
    if (state.incident && controller.sample.at <= state.incident.openedAt) {
      reasons.push('idle_evidence_predates_hold');
    }
    if (state.incident?.fencedUntil > now) {
      reasons.push('previous_delivery_still_valid');
    } else if (state.incident && controller.sample.at < state.incident.fencedUntil) {
      reasons.push('idle_evidence_predates_fence');
    }
  }
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count !== 0 &&
      (state.incident || zone.requiresEmptyMaintenanceRelease)) {
    reasons.push('guests_present');
  }
  return reasons;
}

export function groupReadiness(zone, state, signal) {
  const problems = [];
  for (const [role, entry] of Object.entries(signal)) {
    if (entry.status !== 'fresh') {
      problems.push(`${role}_${entry.status}`);
    }
  }
  if (state.maintenance) {
    problems.push('maintenance');
  }
  if (state.incident) {
    problems.push('safety_hold');
  }
  const controller = signal.controller;
  if (controller.status === 'fresh') {
    if (controller.sample.mode === 'fault') {
      problems.push('controller_fault');
    } else if (controller.sample.mode !== 'idle') {
      // A retained playback from an earlier attempt must reach idle before a new start is issued.
      problems.push('controller_not_idle');
    }
  }
  const guard = signal.guard;
  if (guard.status === 'fresh' && !guard.sample.closed) {
    problems.push('guard_open');
  }
  const occupancy = signal.occupancy;
  if (occupancy.status === 'fresh' && occupancy.sample.count !== zone.guests) {
    problems.push('guest_count_mismatch');
  }
  return problems;
}

export function displayReadiness(tx, zone, state, now, groupOccupied = false) {
  const signals = zoneSignals(tx, zone, now);
  const reasons = admissionReasons(state, signals, zone, undefined, groupOccupied);
  return {
    canOpen: reasons.length === 0,
    reasons,
    signals,
  };
}
