import { conflict } from '../wire/values.js';

const AVAILABLE = new Set(['queued', 'delivered']);
const ACKNOWLEDGED = new Set(['applied', 'rejected']);

export function createCommand(tx, zone, operation, action, signal, state, now) {
  const ordinal = state.commandCounter + 1;
  const id = `cmd-${tx.record('command_created', now, {
    zone: zone.id, session: operation.id, device: signal.id,
    action, ordinal, generation: signal.generation, group: operation.group ?? null,
  })}`;
  state.commandCounter = ordinal;
  const deadlineMs = action === 'start' ? zone.startTimeoutMs : zone.stopTimeoutMs;
  const command = {
    id,
    zone: zone.id,
    session: operation.id,
    device: signal.id,
    generation: signal.generation,
    ordinal,
    action,
    status: 'queued',
    createdAt: now,
    expiresAt: now + deadlineMs,
    attempt: 0,
    firstDeliveredAt: null,
    nextDeliveryAt: now,
    acknowledgedAt: null,
    acknowledgement: null,
    resolvedAt: null,
  };
  if (action === 'start') {
    command.program = operation.program;
    command.durationMs = operation.durationMs;
  }
  if (operation.group && action === 'start') {
    // A grouped start stays out of reach of the controller until every grouped cabin is ready.
    command.group = operation.group;
    command.groupOrdinal = operation.groupOrdinal;
    command.reserved = true;
    command.releasedAt = null;
  }
  tx.put('command', id, command);
  return command;
}

export function releaseStart(tx, command, now) {
  if (!command.reserved || command.resolvedAt !== null) {
    return command;
  }
  command.reserved = false;
  command.releasedAt = now;
  tx.put('command', command.id, command);
  return command;
}

export function loadCommand(tx, operation) {
  return operation.commandId ? tx.get('command', operation.commandId) : null;
}

export function expireCommand(tx, command, now, reason) {
  if (!command || command.resolvedAt !== null) {
    return;
  }
  command.resolvedAt = now;
  command.resolution = reason;
  if (AVAILABLE.has(command.status)) {
    command.status = 'expired';
  }
  tx.put('command', command.id, command);
  tx.record('command_closed', now, {
    zone: command.zone, session: command.session, device: command.device,
    commandId: command.id, action: command.action, status: command.status, reason,
  });
}

export function deliver(tx, zone, operation, device, binding, now) {
  const command = loadCommand(tx, operation);
  if (!command || command.device !== device.id || command.generation !== binding.generation ||
      !AVAILABLE.has(command.status) || command.resolvedAt !== null || command.reserved === true ||
      now >= command.expiresAt || now < command.nextDeliveryAt) {
    return { command: null, now };
  }
  command.status = 'delivered';
  command.attempt += 1;
  command.firstDeliveredAt ??= now;
  command.nextDeliveryAt = now + zone.retryMs;
  tx.put('command', command.id, command);
  tx.record('command_delivered', now, {
    zone: command.zone, session: command.session, device: command.device, commandId: command.id,
    generation: command.generation, action: command.action, attempt: command.attempt,
  });
  const result = {
    id: command.id, session: command.session, generation: command.generation,
    ordinal: command.ordinal, action: command.action, expiresAt: command.expiresAt,
    attempt: command.attempt,
  };
  if (command.action === 'start') {
    result.program = command.program;
    result.durationMs = command.durationMs;
  }
  return { command: result, now };
}

export function acknowledge(tx, device, binding, frame, now) {
  const command = tx.get('command', frame.data.commandId);
  if (!command || command.device !== device.id || command.generation !== binding.generation) {
    conflict('command_owner', 'This command was not issued to this controller binding');
  }
  const sameResult = command.acknowledgement?.result === frame.data.result &&
    command.acknowledgement?.reason === frame.data.reason;
  if (ACKNOWLEDGED.has(command.status)) {
    if (!sameResult) {
      conflict('ack_conflict', 'The controller already reported a different result for this command');
    }
    return { status: 'repeated', commandId: command.id };
  }
  if (command.firstDeliveredAt === null) {
    conflict('command_not_delivered', 'This command was never delivered to the controller');
  }
  if (frame.observedAt < command.firstDeliveredAt) {
    conflict('ack_before_delivery', 'Acknowledgement precedes first delivery');
  }
  const live = command.resolvedAt === null && now < command.expiresAt;
  if (live) {
    command.status = frame.data.result;
    command.acknowledgedAt = now;
    command.acknowledgement = { ...frame.data, observedAt: frame.observedAt, seq: frame.seq };
    tx.put('command', command.id, command);
  }
  tx.record(live ? 'command_acknowledged' : 'command_ack_late', now, {
    zone: command.zone, session: command.session, device: command.device,
    commandId: command.id, result: frame.data.result, reason: frame.data.reason,
    observedAt: frame.observedAt,
  });
  return { status: live ? command.status : 'late', commandId: command.id };
}

export function confirmsPhysicalState(command, signal) {
  if (!command || command.status !== 'applied' || signal.status !== 'fresh' ||
      command.generation !== signal.generation) {
    return false;
  }
  const sample = signal.sample;
  const expectedMode = command.action === 'start' ? 'running' : 'idle';
  return sample.mode === expectedMode && sample.commandId === command.id &&
    sample.observedAt >= command.firstDeliveredAt;
}

export function commandView(command) {
  if (!command) {
    return null;
  }
  return {
    id: command.id,
    action: command.action,
    device: command.device,
    generation: command.generation,
    ordinal: command.ordinal,
    status: command.status,
    expiresAt: command.expiresAt,
    attempts: command.attempt,
    reserved: Boolean(command.reserved),
    group: command.group ?? null,
    groupOrdinal: command.groupOrdinal ?? null,
    firstDeliveredAt: command.firstDeliveredAt,
    acknowledgedAt: command.acknowledgedAt,
    rejectionReason: command.acknowledgement?.reason ?? null,
    resolution: command.resolution ?? null,
  };
}
