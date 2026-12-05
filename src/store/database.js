import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { conflict, EdgeError } from '../wire/values.js';

const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS metadata (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS entity (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (kind, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS receipt (
    scope TEXT NOT NULL,
    request_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    PRIMARY KEY (scope, request_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS counter (
    kind TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS event (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    at INTEGER NOT NULL,
    zone TEXT,
    device TEXT,
    session TEXT,
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS event_zone ON event (zone, id);
  CREATE INDEX IF NOT EXISTS event_device ON event (device, id);
  CREATE INDEX IF NOT EXISTS event_session ON event (session, id);
  CREATE INDEX IF NOT EXISTS event_at ON event (at, id);
`;

class Transaction {
  constructor(statements, write) {
    this.statements = statements;
    this.write = write;
  }

  get(kind, id) {
    const row = this.statements.get.get(kind, id);
    return row ? JSON.parse(row.payload) : null;
  }

  list(kind) {
    return this.statements.list.all(kind).map(row => JSON.parse(row.payload));
  }

  put(kind, id, payload) {
    this.assertWritable();
    this.statements.put.run(kind, id, JSON.stringify(payload));
  }

  allocate(kind) {
    this.assertWritable();
    return `${kind}-${this.statements.allocate.get(kind).value}`;
  }

  record(kind, at, data) {
    this.assertWritable();
    const result = this.statements.record.run(
      kind, at, data.zone ?? null, data.device ?? null, data.session ?? null, JSON.stringify(data),
    );
    return Number(result.lastInsertRowid);
  }

  clock(realTime, { persist = false } = {}) {
    const row = this.statements.clock.get();
    const logical = Math.max(realTime, Number(row.value));
    if (persist && logical !== Number(row.value)) {
      this.assertWritable();
      this.statements.setClock.run(String(logical));
    }
    return logical;
  }

  once(scope, requestId, fingerprint, action) {
    this.assertWritable();
    const previous = this.statements.receipt.get(scope, requestId);
    if (previous) {
      if (previous.digest !== fingerprint) {
        conflict('identity_conflict', 'An existing request used this identity with a different payload');
      }
      return { replay: true, value: JSON.parse(previous.payload) };
    }
    const value = action();
    this.statements.remember.run(scope, requestId, fingerprint, JSON.stringify(value));
    return { replay: false, value };
  }

  timeline({ after, limit, zone, device, session, kind }) {
    const params = { after };
    const clauses = ['id > :after'];
    for (const [field, value] of Object.entries({ zone, device, session, kind })) {
      if (value !== undefined) {
        params[field] = value;
        clauses.push(`${field} = :${field}`);
      }
    }
    const rows = this.statements.timeline(clauses, { ...params, limit: limit + 1 });
    const events = rows.slice(0, limit).map(row => ({
      id: row.id, kind: row.kind, at: row.at, data: JSON.parse(row.payload),
    }));
    return {
      events,
      hasMore: rows.length > limit,
      nextAfter: events.at(-1)?.id ?? after,
    };
  }

  shiftEvents(from, to, zone, kind, after) {
    const params = { from, to, kind, after, limit: 512 };
    let clause = '';
    if (zone !== undefined) {
      params.zone = zone;
      clause = ' AND zone = :zone';
    }
    return this.statements.shift(clause, params).map(row => ({
      id: row.id, zone: row.zone, session: row.session, at: row.at, data: JSON.parse(row.payload),
    }));
  }

  eventWatermark() {
    return this.statements.watermark.get().watermark;
  }

  assertWritable() {
    if (!this.write) {
      throw new Error('State updates require a write transaction');
    }
  }
}

function statements(db) {
  return {
    get: db.prepare('SELECT payload FROM entity WHERE kind = ? AND id = ?'),
    list: db.prepare('SELECT payload FROM entity WHERE kind = ? ORDER BY id'),
    put: db.prepare(`
      INSERT INTO entity VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET payload = excluded.payload
    `),
    allocate: db.prepare(`
      INSERT INTO counter VALUES (?, 1) ON CONFLICT (kind) DO UPDATE SET value = value + 1 RETURNING value
    `),
    record: db.prepare('INSERT INTO event (kind, at, zone, device, session, payload) VALUES (?, ?, ?, ?, ?, ?)'),
    clock: db.prepare("SELECT value FROM metadata WHERE name = 'clock'"),
    setClock: db.prepare("UPDATE metadata SET value = ? WHERE name = 'clock'"),
    receipt: db.prepare('SELECT digest, payload FROM receipt WHERE scope = ? AND request_id = ?'),
    remember: db.prepare('INSERT INTO receipt VALUES (?, ?, ?, ?)'),
    timeline: (clauses, params) => db.prepare(`
      SELECT id, kind, at, payload FROM event WHERE ${clauses.join(' AND ')} ORDER BY id LIMIT :limit
    `).all(params),
    shift: (clause, params) => db.prepare(`
      SELECT id, at, zone, session, payload FROM event
      WHERE at >= :from AND at < :to AND kind = :kind AND id > :after${clause}
      ORDER BY id LIMIT :limit
    `).all(params),
    watermark: db.prepare('SELECT coalesce(max(id), 0) AS watermark FROM event'),
  };
}

function isBusy(error) {
  return error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255);
}

export class EdgeStore {
  constructor(path, fingerprint) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.active = false;
    try {
      this.db.exec('PRAGMA busy_timeout = 2500; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.transaction(true, () => {
        const version = this.db.prepare('PRAGMA user_version').get().user_version;
        if (version !== 0 && version !== SCHEMA_VERSION) {
          conflict('unsupported_schema', `Database layout version ${version} is unsupported`);
        }
        this.db.exec(SCHEMA);
        const put = this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?, ?)');
        put.run('layout', fingerprint);
        put.run('clock', '0');
        const saved = this.db.prepare("SELECT value FROM metadata WHERE name = 'layout'").get();
        if (saved.value !== fingerprint) {
          conflict('layout_changed', 'This database belongs to a different exhibit layout');
        }
        if (version === 0) {
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        }
      });
      this.statements = statements(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction(write, operation) {
    if (this.active) {
      throw new Error('Nested store transactions are not supported');
    }
    try {
      this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      this.active = true;
      const result = operation(new Transaction(this.statements, write));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.active) {
        try {
          this.db.exec('ROLLBACK');
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Transaction and rollback both failed');
        }
      }
      if (isBusy(error)) {
        throw new EdgeError('store_busy', 'The venue database is busy; retry the same operation', 503);
      }
      throw error;
    } finally {
      this.active = false;
    }
  }

  read(operation) {
    return this.transaction(false, operation);
  }

  write(operation) {
    return this.transaction(true, operation);
  }

  close() {
    this.db.close();
  }
}
