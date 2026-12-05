import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeFrame, decodePoll, MAX_BATCH } from '../wire/protocol.js';
import { conflict, identifier, integer, oneOf } from '../wire/values.js';
import { ROLES } from '../wire/config.js';

const schema = `
  CREATE TABLE IF NOT EXISTS node_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pending (
    seq INTEGER PRIMARY KEY,
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
`;

class NodeTransaction {
  constructor(sql, state, role, capacity) {
    this.sql = sql;
    this.state = state;
    this.role = role;
    this.capacity = capacity;
  }

  binding() {
    const binding = this.state.binding;
    if (!binding) {
      conflict('node_unbound', 'Pair this node before recording or sending observations');
    }
    return binding;
  }

  room(count) {
    if (this.sql.count.get().count + count > this.capacity) {
      conflict('queue_full', 'Flush pending observations before recording new ones');
    }
  }

  enqueue(kind, observedAt, data) {
    this.room(1);
    const binding = this.binding();
    const seq = this.state.nextSeq;
    const frame = decodeFrame({
      ...binding, seq, observedAt, kind, data,
    }, this.role);
    if (observedAt < this.state.observedAt) {
      conflict('node_clock_reversed', 'Wait for the observation clock to catch up');
    }
    const wire = frame.kind === 'ack' && frame.data.reason === null
      ? { ...frame, data: { commandId: frame.data.commandId, result: frame.data.result } }
      : frame;
    this.sql.enqueue.run(seq, JSON.stringify(wire));
    this.state.nextSeq += 1;
    this.state.observedAt = observedAt;
    return wire;
  }
}

function prepare(db) {
  return {
    state: db.prepare('SELECT payload FROM node_state WHERE singleton = 1'),
    save: db.prepare('INSERT INTO node_state VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET payload = excluded.payload'),
    count: db.prepare('SELECT count(*) AS count FROM pending'),
    enqueue: db.prepare('INSERT INTO pending VALUES (?, ?)'),
    batch: db.prepare('SELECT payload FROM pending ORDER BY seq LIMIT ?'),
    discard: db.prepare('DELETE FROM pending WHERE seq <= ?'),
    reset: db.prepare('DELETE FROM pending'),
  };
}

function mediaState() {
  return { mode: 'idle', commandId: null, runningUntil: null, ordinal: 0, lastCommand: null };
}

export class DeviceSpool {
  constructor(path, { id, role, capacity = 256 }) {
    this.id = identifier(id, 'node.id');
    this.role = oneOf(role, 'node.role', ROLES);
    this.capacity = integer(capacity, 'node.capacity', 2, 8_192);
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout = 2500; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.db.exec(schema);
      this.sql = prepare(this.db);
      this.write(() => {});
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  readState() {
    const stored = this.sql.state.get();
    if (!stored) {
      return {
        id: this.id,
        role: this.role,
        binding: null,
        nextSeq: 1,
        acknowledged: 0,
        observedAt: 0,
        media: this.role === 'controller' ? mediaState() : null,
      };
    }
    const state = JSON.parse(stored.payload);
    if (state.id !== this.id || state.role !== this.role) {
      conflict('node_identity_changed', 'This spool belongs to a different device identity');
    }
    return state;
  }

  write(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.readState();
      const result = fn(new NodeTransaction(this.sql, state, this.role, this.capacity));
      this.sql.save.run(JSON.stringify(state));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  bind(input, { discardPending = false } = {}) {
    const binding = decodePoll(input);
    return this.write(tx => {
      const old = tx.state.binding;
      if (old && binding.generation === old.generation && binding.boot === old.boot) {
        return { binding, changed: false, discarded: 0 };
      }
      if (old && binding.generation <= old.generation) {
        conflict('binding_not_newer', 'A replacement binding must have a higher generation');
      }
      const discarded = tx.sql.count.get().count;
      if (discarded && !discardPending) {
        conflict('pending_frames', 'Confirm disposal of unflushed observations before rebinding', { discarded });
      }
      if (tx.state.media?.mode === 'running') {
        conflict('media_running', 'Let local playback stop before rebinding the controller');
      }
      tx.sql.reset.run();
      tx.state.binding = binding;
      tx.state.nextSeq = 1;
      tx.state.acknowledged = 0;
      tx.state.observedAt = 0;
      if (tx.state.media) {
        tx.state.media = mediaState();
      }
      return { binding, changed: true, discarded };
    });
  }

  sample(observedAt, data) {
    if (this.role === 'controller') {
      conflict('controller_state_managed', 'Controller observations are generated by playback state');
    }
    return this.write(tx => tx.enqueue('sample', observedAt, data));
  }

  pending(limit = MAX_BATCH) {
    integer(limit, 'limit', 1, MAX_BATCH);
    this.db.exec('BEGIN');
    try {
      const state = this.readState();
      const result = {
        binding: state.binding,
        frames: this.sql.batch.all(limit).map(row => JSON.parse(row.payload)),
      };
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  confirm(binding, through) {
    integer(through, 'confirmed sequence', 1);
    return this.write(tx => {
      const current = tx.binding();
      if (current.generation !== binding.generation || current.boot !== binding.boot) {
        conflict('node_rebound', 'Send receipts cannot advance a replacement stream');
      }
      if (through >= tx.state.nextSeq) {
        conflict('invalid_receipt', 'Gateway confirmed an observation that was never queued');
      }
      if (through > tx.state.acknowledged) {
        tx.sql.discard.run(through);
        tx.state.acknowledged = through;
      }
      return tx.state.acknowledged;
    });
  }

  status() {
    return this.write(tx => ({
      id: this.id,
      role: this.role,
      binding: tx.state.binding,
      nextSeq: tx.state.nextSeq,
      acknowledged: tx.state.acknowledged,
      queued: tx.sql.count.get().count,
      playback: tx.state.media ? {
        mode: tx.state.media.mode,
        commandId: tx.state.media.commandId,
        runningUntil: tx.state.media.runningUntil,
      } : null,
    }));
  }

  close() {
    this.db.close();
  }
}
