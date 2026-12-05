import { timingSafeEqual } from 'node:crypto';
import {
  boolean, digest, identifier, integer, invalid, label, list, oneOf, requiredKeys, token, uniqueIndex,
} from './values.js';

export const ROLES = ['controller', 'occupancy', 'guard'];

function deviceEntry(device, path) {
  requiredKeys(device, ['id', 'role'], [], path);
  return {
    id: identifier(device.id, `${path}.id`),
    role: oneOf(device.role, `${path}.role`, ROLES),
  };
}

function zoneEntry(zone, index) {
  const path = `config.zones[${index}]`;
  requiredKeys(zone, [
    'id', 'name', 'capacity', 'freshMs', 'startTimeoutMs', 'stopTimeoutMs', 'retryMs',
    'maxRunMs', 'requiresEmptyMaintenanceRelease', 'devices',
  ], [], path);
  const devices = list(zone.devices, `${path}.devices`, ROLES.length, ROLES.length)
    .map((device, i) => deviceEntry(device, `${path}.devices[${i}]`));
  uniqueIndex(devices, 'role', `${path}.devices`);
  const startTimeoutMs = integer(zone.startTimeoutMs, `${path}.startTimeoutMs`, 20, 300_000);
  const stopTimeoutMs = integer(zone.stopTimeoutMs, `${path}.stopTimeoutMs`, 20, 300_000);
  return {
    id: identifier(zone.id, `${path}.id`),
    name: label(zone.name, `${path}.name`),
    capacity: integer(zone.capacity, `${path}.capacity`, 1, 100),
    freshMs: integer(zone.freshMs, `${path}.freshMs`, 20, 300_000),
    startTimeoutMs,
    stopTimeoutMs,
    retryMs: integer(zone.retryMs, `${path}.retryMs`, 10, Math.min(startTimeoutMs, stopTimeoutMs) - 1),
    maxRunMs: integer(zone.maxRunMs, `${path}.maxRunMs`, 100, 7_200_000),
    requiresEmptyMaintenanceRelease: boolean(zone.requiresEmptyMaintenanceRelease, `${path}.requiresEmptyMaintenanceRelease`),
    devices,
  };
}

export function readLayout(value) {
  requiredKeys(value, ['venue', 'zones', 'futureSkewMs', 'historyMs'], [], 'config');
  const entries = list(value.zones, 'config.zones', 1, 32).map(zoneEntry);
  const venue = label(value.venue, 'config.venue');
  const zones = uniqueIndex(entries, 'id', 'config.zones');
  const devices = uniqueIndex(entries.flatMap(zone => zone.devices.map(device => ({
    ...device,
    zone: zone.id,
  }))), 'id', 'config.zones.devices');
  const futureSkewMs = integer(value.futureSkewMs, 'config.futureSkewMs', 0, 60_000);
  const historyMs = integer(value.historyMs, 'config.historyMs', 1_000, 86_400_000);
  return {
    venue, zones, devices, futureSkewMs, historyMs,
    fingerprint: digest({ venue, zones: entries, futureSkewMs, historyMs }),
  };
}

export function readCredentials(value, layout) {
  requiredKeys(value, ['operators', 'devices'], [], 'credentials');
  if (!value.devices || typeof value.devices !== 'object' || Array.isArray(value.devices)) {
    invalid('credentials.devices', 'expected an object keyed by device ID');
  }
  requiredKeys(value.devices, [...layout.devices.keys()], [], 'credentials.devices');
  const byFingerprint = new Map();
  const add = (secret, path, principal) => {
    const fingerprint = digest(token(secret, path));
    if (byFingerprint.has(fingerprint)) {
      invalid(path, 'token must be unique across identities');
    }
    byFingerprint.set(fingerprint, principal);
  };
  const staff = list(value.operators, 'credentials.operators', 1, 64).map((operator, index) => {
    const path = `credentials.operators[${index}]`;
    requiredKeys(operator, ['id', 'role', 'token'], [], path);
    const principal = {
      id: identifier(operator.id, `${path}.id`),
      role: oneOf(operator.role, `${path}.role`, ['operator', 'supervisor', 'observer']),
    };
    add(operator.token, `${path}.token`, principal);
    return principal;
  });
  uniqueIndex(staff, 'id', 'credentials.operators');
  if (!staff.some(person => person.role === 'supervisor')) {
    invalid('credentials.operators', 'at least one supervisor is required');
  }
  for (const [id, secret] of Object.entries(value.devices)) {
    add(secret, `credentials.devices.${id}`, { id, role: 'device' });
  }
  const entries = [...byFingerprint].map(([fingerprint, principal]) => [
    Buffer.from(fingerprint, 'hex'), Object.freeze(principal),
  ]);
  return authorization => {
    const match = typeof authorization === 'string' && /^Bearer ([A-Za-z0-9_-]{24,128})$/.exec(authorization);
    if (!match) {
      return null;
    }
    const input = Buffer.from(digest(match[1]), 'hex');
    let result = null;
    for (const [hash, principal] of entries) {
      if (timingSafeEqual(input, hash)) {
        result = principal;
      }
    }
    return result;
  };
}
