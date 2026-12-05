import {
  boolean, identifier, integer, invalid, label, list, oneOf, requiredKeys,
} from './values.js';

export const MAX_BATCH = 64;

export function decodeBatch(value) {
  requiredKeys(value, ['frames'], [], 'batch');
  return list(value.frames, 'batch.frames', 1, MAX_BATCH);
}

function observation(value, role) {
  switch (role) {
    case 'guard':
      requiredKeys(value, ['closed'], [], 'frame.data');
      return { closed: boolean(value.closed, 'frame.data.closed') };
    case 'occupancy':
      requiredKeys(value, ['count'], [], 'frame.data');
      return { count: integer(value.count, 'frame.data.count', 0, 1_000) };
    case 'controller': {
      requiredKeys(value, ['mode', 'commandId'], [], 'frame.data');
      const mode = oneOf(value.mode, 'frame.data.mode', ['idle', 'running', 'fault']);
      const commandId = value.commandId === null ? null : identifier(value.commandId, 'frame.data.commandId');
      if (mode === 'running' && commandId === null) {
        invalid('frame.data.commandId', 'running mode requires command identity');
      }
      return { mode, commandId };
    }
    default:
      invalid('frame.data', 'device role has no observation format');
  }
}

function commandAck(value) {
  requiredKeys(value, ['commandId', 'result'], ['reason'], 'frame.data');
  const result = oneOf(value.result, 'frame.data.result', ['applied', 'rejected']);
  const reason = Object.hasOwn(value, 'reason') ? label(value.reason, 'frame.data.reason') : null;
  if (result === 'rejected' && reason === null) {
    invalid('frame.data.reason', 'rejection requires a reason');
  }
  if (result === 'applied' && reason !== null) {
    invalid('frame.data.reason', 'applied commands cannot carry a rejection reason');
  }
  return {
    commandId: identifier(value.commandId, 'frame.data.commandId'),
    result,
    reason,
  };
}

export function decodeFrame(value, role) {
  requiredKeys(value, ['generation', 'boot', 'seq', 'observedAt', 'kind', 'data'], [], 'frame');
  const kinds = role === 'controller' ? ['sample', 'ack'] : ['sample'];
  const kind = oneOf(value.kind, 'frame.kind', kinds);
  return {
    generation: integer(value.generation, 'frame.generation', 1),
    boot: identifier(value.boot, 'frame.boot'),
    seq: integer(value.seq, 'frame.seq', 1),
    observedAt: integer(value.observedAt, 'frame.observedAt'),
    kind,
    data: kind === 'sample' ? observation(value.data, role) : commandAck(value.data),
  };
}

export function decodePoll(value) {
  requiredKeys(value, ['generation', 'boot'], [], 'poll');
  return {
    generation: integer(value.generation, 'poll.generation', 1),
    boot: identifier(value.boot, 'poll.boot'),
  };
}

export function decodePair(value) {
  requiredKeys(value, ['expectedGeneration', 'boot'], [], 'pair');
  return {
    expectedGeneration: integer(value.expectedGeneration, 'pair.expectedGeneration'),
    boot: identifier(value.boot, 'pair.boot'),
  };
}

export function decodeStart(value) {
  requiredKeys(value, ['program', 'guests', 'durationMs'], [], 'start');
  return {
    program: identifier(value.program, 'start.program'),
    guests: integer(value.guests, 'start.guests', 1, 100),
    durationMs: integer(value.durationMs, 'start.durationMs', 1, 7_200_000),
  };
}

function groupZone(value, index) {
  const path = `group.zones[${index}]`;
  requiredKeys(value, ['zone', 'guests'], [], path);
  return {
    zone: identifier(value.zone, `${path}.zone`),
    guests: integer(value.guests, `${path}.guests`, 1, 100),
  };
}

export function decodeGroup(value) {
  requiredKeys(value, [
    'program', 'durationMs', 'latestStartAt', 'coordinator', 'zones', 'idleReleaseMs',
  ], [], 'group');
  return {
    program: identifier(value.program, 'group.program'),
    durationMs: integer(value.durationMs, 'group.durationMs', 1, 7_200_000),
    latestStartAt: integer(value.latestStartAt, 'group.latestStartAt'),
    coordinator: identifier(value.coordinator, 'group.coordinator'),
    zones: list(value.zones, 'group.zones', 2, 16).map(groupZone),
    idleReleaseMs: integer(value.idleReleaseMs, 'group.idleReleaseMs', 500, 60_000),
  };
}

export function decodeGroupRetry(value) {
  requiredKeys(value, ['idleReleaseMs'], [], 'retry');
  return { idleReleaseMs: integer(value.idleReleaseMs, 'retry.idleReleaseMs', 500, 60_000) };
}

export function decodeNote(value, path) {
  requiredKeys(value, ['reason'], [], path);
  return { reason: label(value.reason, `${path}.reason`) };
}

export function decodeMaintenance(value) {
  requiredKeys(value, ['enabled', 'reason'], [], 'maintenance');
  return {
    enabled: boolean(value.enabled, 'maintenance.enabled'),
    reason: label(value.reason, 'maintenance.reason'),
  };
}
