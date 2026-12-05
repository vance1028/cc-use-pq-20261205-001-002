import { conflict, digest, identifier, integer, oneOf, requiredKeys } from '../wire/values.js';

function commandFields(value) {
  requiredKeys(value, [
    'id', 'session', 'generation', 'ordinal', 'action', 'expiresAt', 'attempt',
  ], ['program', 'durationMs'], 'command');
  const action = oneOf(value.action, 'command.action', ['start', 'stop']);
  const command = {
    id: identifier(value.id, 'command.id'),
    session: identifier(value.session, 'command.session'),
    generation: integer(value.generation, 'command.generation', 1),
    ordinal: integer(value.ordinal, 'command.ordinal', 1),
    action,
    expiresAt: integer(value.expiresAt, 'command.expiresAt'),
  };
  integer(value.attempt, 'command.attempt', 1);
  if (action === 'start') {
    command.program = identifier(value.program, 'command.program');
    command.durationMs = integer(value.durationMs, 'command.durationMs', 1, 7_200_000);
  } else if (Object.hasOwn(value, 'program') || Object.hasOwn(value, 'durationMs')) {
    conflict('invalid_stop', 'Stop commands cannot carry a program or run duration');
  }
  return command;
}

function advance(media, clock) {
  if (media.mode !== 'running' || clock < media.runningUntil) {
    return false;
  }
  media.mode = 'idle';
  media.runningUntil = null;
  return true;
}

function observe(tx, media, clock) {
  return tx.enqueue('sample', clock, { mode: media.mode, commandId: media.commandId });
}

// Replicates logical playback for commissioning. It has no physical actuator driver.
export class VirtualPlayback {
  constructor(spool) {
    if (spool.role !== 'controller') {
      throw new TypeError('Playback requires a controller spool');
    }
    this.spool = spool;
  }

  watchdog(clock) {
    integer(clock, 'watchdog clock');
    return this.spool.write(tx => {
      const media = tx.state.media;
      const at = Math.max(clock, media.lastTickAt ?? 0);
      media.lastTickAt = at;
      const expired = advance(media, at);
      return {
        expired,
        at,
        mode: media.mode,
        commandId: media.commandId,
        runningUntil: media.runningUntil,
      };
    });
  }

  observe(clock) {
    return this.spool.write(tx => {
      const media = tx.state.media;
      advance(media, Math.max(clock, media.lastTickAt ?? 0));
      return observe(tx, media, clock);
    });
  }

  apply(value, { observedAt, latestServerTime }) {
    const command = commandFields(value);
    integer(observedAt, 'observedAt');
    integer(latestServerTime, 'latestServerTime');
    return this.spool.write(tx => {
      if (command.generation !== tx.binding().generation) {
        return { status: 'wrong_generation' };
      }
      const media = tx.state.media;
      const advanced = advance(media, observedAt);
      if (command.ordinal < media.ordinal) {
        if (advanced) {
          observe(tx, media, observedAt);
        }
        return { status: 'superseded' };
      }
      if (command.ordinal === media.ordinal) {
        if (digest(command) !== media.lastCommand?.digest) {
          conflict('ordinal_conflict', 'A different instruction used the same command ordinal');
        }
        if (advanced) {
          observe(tx, media, observedAt);
        }
        return { status: 'duplicate', result: media.lastCommand.result };
      }
      const reason = latestServerTime >= command.expiresAt ? 'Command validity elapsed' :
        command.action === 'start' && media.mode !== 'idle' ? 'Playback is already running' : null;
      tx.room(2);
      const result = reason ? 'rejected' : 'applied';
      if (!reason) {
        media.commandId = command.id;
        if (command.action === 'start') {
          media.mode = 'running';
          media.runningUntil = observedAt + command.durationMs;
        } else {
          media.mode = 'idle';
          media.runningUntil = null;
        }
      }
      media.ordinal = command.ordinal;
      media.lastCommand = { digest: digest(command), result };
      const ack = { commandId: command.id, result };
      if (reason) {
        ack.reason = reason;
      }
      const receipt = tx.enqueue('ack', observedAt, ack);
      const sample = observe(tx, media, observedAt);
      return { status: result, receipt, sample };
    });
  }
}
