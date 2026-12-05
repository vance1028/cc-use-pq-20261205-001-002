import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readCredentials, readLayout } from '../src/wire/config.js';
import { EdgeStore } from '../src/store/database.js';
import { ExhibitEdge } from '../src/edge/service.js';
import { createHttpServer } from '../src/edge/http.js';

export const supervisor = { role: 'supervisor', id: 'supervisor' };
export const operator = { role: 'operator', id: 'operator' };
export const observer = { role: 'observer', id: 'observer' };
export const staff = [supervisor, operator, observer];
export const device = id => ({ id, role: 'device' });
export const staffAction = { reason: '巡场确认' };

export function layoutData() {
  return JSON.parse(readFileSync(new URL('../samples/layout.json', import.meta.url), 'utf8'));
}

export function rig(t, { mutableLayout = layoutData(), disk = false } = {}) {
  const layout = readLayout(mutableLayout);
  const temp = disk ? mkdtempSync(join(tmpdir(), 'exhibit-test-')) : null;
  const path = temp ? join(temp, 'venue.sqlite') : ':memory:';
  let clock = 100_000;
  let store = new EdgeStore(path, layout.fingerprint);
  let edge = new ExhibitEdge(layout, store, () => clock);
  t.after(() => {
    store.close();
    if (temp) {
      rmSync(temp, { recursive: true, force: true });
    }
  });
  let key = 0;
  const nextKey = () => `action-${++key}`;
  function pair(id, generation = 0, boot = `boot-${generation + 1}`) {
    return edge.pair(supervisor, id, nextKey(), { expectedGeneration: generation, boot });
  }
  function frame(id, data, { at = clock, kind = 'sample', seq, generation, boot } = {}) {
    const state = edge.device(device(id), id);
    const report = {
      generation: generation ?? state.generation,
      boot: boot ?? state.boot,
      seq: seq ?? state.nextSequence,
      observedAt: at,
      kind,
      data,
    };
    return edge.report(device(id), id, report);
  }
  function fresh(zone = 'reef', guests = 2) {
    for (const suffix of ['panel', 'count', 'door']) {
      if (!edge.device(supervisor, `${zone}-${suffix}`).generation) {
        pair(`${zone}-${suffix}`);
      }
    }
    frame(`${zone}-panel`, { mode: 'idle', commandId: null });
    frame(`${zone}-count`, { count: guests });
    frame(`${zone}-door`, { closed: true });
  }
  function begin(zone = 'reef', guests = 2, durationMs = 5_000, requestId = nextKey()) {
    return edge.begin(operator, zone, requestId, { program: 'coral', guests, durationMs }).value;
  }
  function poll(id = 'reef-panel') {
    const { generation, boot } = edge.device(device(id), id);
    return edge.poll(device(id), id, { generation, boot }).command;
  }
  function ack(command, data = {}) {
    return frame('reef-panel', { commandId: command.id, result: 'applied', ...data }, { kind: 'ack' });
  }
  return {
    layout, path, nextKey, pair, frame, fresh, begin, poll, ack,
    get now() { return clock; },
    get edge() { return edge; },
    advance: ms => { clock += ms; },
    reopen() {
      if (!temp) {
        throw new Error('Cannot reopen in-memory storage');
      }
      store.close();
      store = new EdgeStore(path, layout.fingerprint);
      edge = new ExhibitEdge(layout, store, () => clock);
      return edge;
    },
  };
}

export async function httpRig(t, h) {
  const makeToken = () => randomBytes(24).toString('base64url');
  const credentials = {
    operators: staff.map(person => ({ ...person, token: makeToken() })),
    devices: Object.fromEntries([...h.layout.devices.keys()].map(id => [id, makeToken()])),
  };
  const errors = [];
  const server = createHttpServer(h.edge, readCredentials(credentials, h.layout), error => errors.push(error));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(path, { actor = 'operator', body, key, method, headers = {} } = {}) {
    const secret = credentials.operators.find(person => person.id === actor)?.token ?? credentials.devices[actor];
    const response = await fetch(origin + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(secret && { authorization: `Bearer ${secret}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(key && { 'idempotency-key': key }),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return {
      status: response.status,
      headers: response.headers,
      data: method === 'HEAD' ? null : await response.json(),
    };
  }
  return { call, origin, credentials, errors };
}
