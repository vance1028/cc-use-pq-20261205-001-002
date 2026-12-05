import { performance } from 'node:perf_hooks';
import { conflict, EdgeError, integer, token } from '../wire/values.js';

function loopback(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use a loopback HTTP gateway origin');
  }
  return url.origin;
}

export class Uplink {
  constructor(origin, spool, credential, { timeoutMs = 2_500, fetchImpl = fetch } = {}) {
    this.origin = loopback(origin);
    this.spool = spool;
    this.credential = token(credential, 'node credential');
    this.timeoutMs = integer(timeoutMs, 'timeoutMs', 10, 30_000);
    this.fetch = fetchImpl;
  }

  async send(route, body) {
    const response = await this.fetch(`${this.origin}/v1/devices/${this.spool.id}/${route}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${this.credential}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const result = await response.json();
    if (!response.ok) {
      throw new EdgeError(
        result.error?.code ?? 'upstream_error', result.error?.message ?? 'Gateway request failed',
        response.status, result.error?.details,
      );
    }
    return result;
  }

  async flush(limit) {
    const { binding, frames } = this.spool.pending(limit);
    if (!frames.length) {
      return { sent: 0, confirmed: 0, replayed: 0, blocked: null };
    }
    const result = await this.send('batch', { frames });
    if (!Array.isArray(result.results) || result.results.length !== frames.length) {
      conflict('incomplete_response', 'Gateway response does not match the submitted batch');
    }
    let confirmed = 0;
    let replayed = 0;
    let blocked = null;
    for (const [index, response] of result.results.entries()) {
      if (response?.status !== 200) {
        blocked = { seq: frames[index].seq, error: response?.error ?? null };
        break;
      }
      if (response.value?.seq !== frames[index].seq || response.value?.generation !== binding.generation) {
        conflict('incorrect_receipt', 'Gateway acknowledged a different frame or generation');
      }
      confirmed += 1;
      replayed += Number(response.replay === true);
    }
    if (confirmed) {
      this.spool.confirm(binding, frames[confirmed - 1].seq);
    }
    return { sent: frames.length, confirmed, replayed, blocked };
  }

  async controlOnce(player, clock = Date.now) {
    player.watchdog(clock());
    const before = await this.flush();
    if (before.blocked || this.spool.pending(1).frames.length) {
      return { before, status: 'awaiting_upload', after: null };
    }
    const binding = this.spool.pending(1).binding;
    if (!binding) {
      conflict('node_unbound', 'Pair the controller before polling');
    }
    const sent = performance.now();
    const result = await this.send('poll', binding);
    const observedAt = clock();
    const latestServerTime = integer(result.now, 'poll.now') + Math.ceil(performance.now() - sent);
    const applied = result.command
      ? player.apply(result.command, { observedAt, latestServerTime })
      : { status: 'observed', sample: player.observe(observedAt) };
    const after = await this.flush();
    return { before, ...applied, after };
  }
}
