import {
  absent, conflict, digest, EdgeError, errorBody, identifier, integer,
} from '../wire/values.js';
import {
  decodeBatch, decodeFrame, decodeGroup, decodeGroupRetry, decodeMaintenance, decodeNote,
  decodePair, decodePoll, decodeStart,
} from '../wire/protocol.js';
import { acceptFrame, deviceView, pairDevice, requireBinding, zoneSignals } from '../floor/devices.js';
import { displayReadiness } from '../floor/interlocks.js';
import { acknowledgeHold, changeMaintenance, clearHold } from '../floor/incidents.js';
import { handoffReport, readWindow } from '../floor/handoff.js';
import {
  getSession, loadFloor, reconcile, requestStop, saveFloor, sessionView, start,
} from '../floor/sessions.js';
import {
  advanceGroups, createGroup, groupOccupant, groupView, loadGroup,
  loadGroups, retryGroup,
} from '../floor/groups.js';
import { acknowledge, deliver } from '../control/outbox.js';

function requireRole(principal, roles) {
  if (!principal || !roles.includes(principal.role)) {
    throw new EdgeError('forbidden', 'This identity cannot perform the requested operation', 403);
  }
}

function getZone(layout, id) {
  const zone = layout.zones.get(id);
  if (!zone) {
    absent('zone', id);
  }
  return zone;
}

function getDevice(layout, id) {
  const device = layout.devices.get(id);
  if (!device) {
    absent('device', id);
  }
  return device;
}

function zoneResult(tx, zone, now) {
  const state = loadFloor(tx, zone);
  const group = groupOccupant(tx, zone.id);
  return {
    id: zone.id, name: zone.name, capacity: zone.capacity,
    ...displayReadiness(tx, zone, state, now, Boolean(group)),
    group: group ? group.id : null,
    maintenance: state.maintenance,
    incident: state.incident,
    currentSession: state.current ? sessionView(tx, getSession(tx, state.current)) : null,
    lastSession: state.lastSession ? sessionView(tx, getSession(tx, state.lastSession)) : null,
  };
}

function requireDevice(principal, id) {
  requireRole(principal, ['device']);
  if (principal.id !== id) {
    throw new EdgeError('forbidden', 'Use the credential assigned to this device', 403);
  }
}

const STAFF = ['operator', 'supervisor', 'observer'];
const HANDLERS = ['operator', 'supervisor'];

export class ExhibitEdge {
  constructor(layout, store, clock = Date.now) {
    this.layout = layout;
    this.store = store;
    this.clock = clock;
  }

  time(tx, persist = false) {
    return tx.clock(integer(this.clock(), 'clock', 0, Number.MAX_SAFE_INTEGER - 10_000_000), { persist });
  }

  editZone(tx, zone, now, action) {
    const state = loadFloor(tx, zone);
    reconcile(tx, zone, state, now);
    const result = action(state);
    saveFloor(tx, zone, state);
    return result;
  }

  operatorAction(principal, roles, action, target, requestId, input, operation) {
    requireRole(principal, roles);
    identifier(requestId, 'Idempotency-Key');
    const scope = `staff/${principal.role}/${principal.id}`;
    const fingerprint = digest({ action, target, input });
    return this.store.write(tx => tx.once(scope, requestId, fingerprint,
      () => operation(tx, this.time(tx, true))));
  }

  pair(principal, id, key, body) {
    const device = getDevice(this.layout, id);
    const zone = getZone(this.layout, device.zone);
    const input = decodePair(body);
    return this.operatorAction(principal, ['supervisor'], 'pair', id, key, input,
      (tx, now) => this.editZone(tx, zone, now, state => {
        if (state.current && device.role === 'controller') {
          conflict('controller_in_use', 'Resolve the current session before replacing its controller');
        }
        pairDevice(tx, device, input, now, principal.id);
        reconcile(tx, zone, state, now);
        return deviceView(tx, this.layout, id, now);
      }));
  }

  report(principal, id, body) {
    requireDevice(principal, id);
    const device = getDevice(this.layout, id);
    const frame = decodeFrame(body, device.role);
    const zone = getZone(this.layout, device.zone);
    const scope = `frames/${id}/${frame.generation}/${frame.boot}`;
    return this.store.write(tx => tx.once(scope, String(frame.seq), digest(frame), () => {
      const now = this.time(tx, true);
      const result = this.editZone(tx, zone, now, state => {
        const { usable, stream } = acceptFrame(tx, device, frame, now, this.layout);
        let ack = null;
        if (frame.kind === 'ack' && usable) {
          ack = acknowledge(tx, device, stream, frame, now);
        }
        reconcile(tx, zone, state, now);
        return { seq: frame.seq, generation: frame.generation, usable, ack };
      });
      advanceGroups(tx, this.layout, now);
      return result;
    }));
  }

  reportBatch(principal, id, body) {
    requireDevice(principal, id);
    getDevice(this.layout, id);
    const results = [];
    for (const frame of decodeBatch(body)) {
      try {
        results.push({ status: 200, ...this.report(principal, id, frame) });
      } catch (error) {
        if (!(error instanceof EdgeError) || error.status >= 500) {
          throw error;
        }
        results.push({ status: error.status, ...errorBody(error) });
      }
    }
    return { results };
  }

  poll(principal, id, body) {
    requireDevice(principal, id);
    const device = getDevice(this.layout, id);
    if (device.role !== 'controller') {
      throw new EdgeError('forbidden', 'Only a controller can fetch instructions', 403);
    }
    const zone = getZone(this.layout, device.zone);
    const input = decodePoll(body);
    return this.store.write(tx => {
      const now = this.time(tx, true);
      const binding = requireBinding(tx, device, input);
      return this.editZone(tx, zone, now, state => {
        if (!state.current) {
          return { command: null, now };
        }
        const session = getSession(tx, state.current);
        return deliver(tx, zone, session, device, binding, now);
      });
    });
  }

  begin(principal, id, key, body) {
    const zone = getZone(this.layout, id);
    const input = decodeStart(body);
    return this.operatorAction(principal, HANDLERS, 'start', id, key, input,
      (tx, now) => this.editZone(tx, zone, now, state => {
        if (groupOccupant(tx, id)) {
          conflict('admission_blocked', 'The zone is not ready for this group', { reasons: ['group_reserved'] });
        }
        return sessionView(tx, start(tx, zone, state, input, principal.id, now));
      }));
  }

  end(principal, id, key, body) {
    const input = decodeNote(body, 'stop');
    return this.operatorAction(principal, HANDLERS, 'stop', id, key, input, (tx, now) => {
      const session = getSession(tx, id);
      const zone = getZone(this.layout, session.zone);
      const result = this.editZone(tx, zone, now, state =>
        requestStop(tx, zone, state, getSession(tx, id), now, input, principal.id));
      advanceGroups(tx, this.layout, now);
      return result;
    });
  }

  assignGroup(principal, key, body) {
    const input = decodeGroup(body);
    for (const spec of input.zones) {
      getZone(this.layout, spec.zone);
    }
    return this.operatorAction(principal, HANDLERS, 'group_assign', 'groups', key, input,
      (tx, now) => {
        const group = createGroup(tx, this.layout, input, principal.id, now);
        advanceGroups(tx, this.layout, now);
        return groupView(loadGroup(tx, group.id));
      });
  }

  retry(principal, id, key, body) {
    const input = decodeGroupRetry(body);
    return this.operatorAction(principal, HANDLERS, 'group_retry', id, key, input,
      (tx, now) => {
        const group = retryGroup(tx, this.layout, loadGroup(tx, id), input, principal.id, now);
        advanceGroups(tx, this.layout, now);
        return groupView(loadGroup(tx, group.id));
      });
  }

  groups(principal) {
    requireRole(principal, STAFF);
    return this.store.read(tx => {
      const now = this.time(tx);
      return {
        venue: this.layout.venue,
        now,
        groups: loadGroups(tx).map(group => groupView(group)),
      };
    });
  }

  group(principal, id) {
    requireRole(principal, STAFF);
    return this.store.read(tx => groupView(loadGroup(tx, id)));
  }

  maintenance(principal, id, key, body) {
    const zone = getZone(this.layout, id);
    const input = decodeMaintenance(body);
    return this.operatorAction(principal, ['supervisor'], 'maintenance', id, key, input,
      (tx, now) => this.editZone(tx, zone, now, state => {
        const result = changeMaintenance(tx, zone, state, zoneSignals(tx, zone, now), now, input, principal.id);
        reconcile(tx, zone, state, now);
        advanceGroups(tx, this.layout, now);
        return { ...result, current: state.current };
      }));
  }

  acknowledgeIncident(principal, id, incidentId, key, body) {
    const zone = getZone(this.layout, id);
    const input = decodeNote(body, 'acknowledge');
    return this.operatorAction(principal, HANDLERS, 'incident_ack', `${id}/${incidentId}`, key, input,
      (tx, now) => {
        const result = this.editZone(tx, zone, now, state =>
          acknowledgeHold(tx, zone, state, now, incidentId, input, principal.id));
        advanceGroups(tx, this.layout, now);
        return result;
      });
  }

  clearIncident(principal, id, incidentId, key, body) {
    const zone = getZone(this.layout, id);
    const input = decodeNote(body, 'clear');
    return this.operatorAction(principal, ['supervisor'], 'incident_clear', `${id}/${incidentId}`, key, input,
      (tx, now) => this.editZone(tx, zone, now, state => {
        if (state.incident?.id !== incidentId) {
          conflict('hold_changed', 'Refresh the zone and identify the current safety hold');
        }
        const result = clearHold(tx, zone, state, zoneSignals(tx, zone, now), now, input, principal.id);
        advanceGroups(tx, this.layout, now);
        return result;
      }));
  }

  zones(principal) {
    requireRole(principal, STAFF);
    return this.store.read(tx => {
      const now = this.time(tx);
      return {
        venue: this.layout.venue,
        now,
        zones: [...this.layout.zones.values()].map(zone => zoneResult(tx, zone, now)),
      };
    });
  }

  zone(principal, id) {
    requireRole(principal, STAFF);
    const zone = getZone(this.layout, id);
    return this.store.read(tx => zoneResult(tx, zone, this.time(tx)));
  }

  device(principal, id) {
    if (principal?.role === 'device') {
      requireDevice(principal, id);
    } else {
      requireRole(principal, STAFF);
    }
    return this.store.read(tx => deviceView(tx, this.layout, id, this.time(tx)));
  }

  session(principal, id) {
    requireRole(principal, STAFF);
    return this.store.read(tx => sessionView(tx, getSession(tx, id)));
  }

  events(principal, filter) {
    requireRole(principal, STAFF);
    if (filter.zone !== undefined) {
      getZone(this.layout, filter.zone);
    }
    if (filter.device !== undefined) {
      getDevice(this.layout, filter.device);
    }
    return this.store.read(tx => {
      if (filter.session !== undefined) {
        getSession(tx, filter.session);
      }
      return tx.timeline(filter);
    });
  }

  handoff(principal, input) {
    requireRole(principal, STAFF);
    if (input.zone !== undefined) {
      getZone(this.layout, input.zone);
    }
    return this.store.read(tx => {
      const now = this.time(tx);
      const window = readWindow(input, now);
      return handoffReport(tx, this.layout, window, now, zone => {
        const state = loadFloor(tx, getZone(this.layout, zone));
        return {
          session: state.current,
          hold: state.incident?.id ?? null,
          acknowledged: Boolean(state.incident?.acknowledgement),
          maintenance: Boolean(state.maintenance),
        };
      });
    });
  }

  tick() {
    return this.store.write(tx => {
      const now = this.time(tx, true);
      for (const zone of this.layout.zones.values()) {
        this.editZone(tx, zone, now, () => {});
      }
      advanceGroups(tx, this.layout, now);
    });
  }
}
