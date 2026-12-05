import { createServer } from 'node:http';
import { TextDecoder } from 'node:util';
import { EdgeError, errorBody, identifier, integer } from '../wire/values.js';

const MAX_BODY = 64 * 1024;
const MAX_URL = 2_048;
const decoder = new TextDecoder('utf-8', { fatal: true });

function bodyError(code, message, status = 400) {
  return new EdgeError(code, message, status);
}

function readBody(req) {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw bodyError('media_type', 'Send application/json', 415);
  }
  if (Number(req.headers['content-length']) > MAX_BODY) {
    throw bodyError('too_large', 'Request body exceeds 64 KiB', 413);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= MAX_BODY) {
        chunks.push(chunk);
      } else {
        chunks.length = 0;
        reject(bodyError('too_large', 'Request body exceeds 64 KiB', 413));
      }
    });
    req.once('error', reject);
    req.once('end', () => {
      if (size > MAX_BODY) {
        return;
      }
      try {
        resolve(JSON.parse(decoder.decode(Buffer.concat(chunks))));
      } catch {
        reject(bodyError('invalid_json', 'Request is not valid UTF-8 JSON'));
      }
    });
  });
}

function writeJson(res, status, result, head = false) {
  const body = JSON.stringify(result);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(head ? undefined : body);
}

function numberParam(value, key, max) {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw bodyError('invalid_query', `${key} must be a decimal integer`);
  }
  return integer(Number(value), key, key === 'limit' ? 1 : 0, max);
}

function eventFilter(params) {
  const result = { after: 0, limit: 50 };
  const seen = new Set();
  for (const [key, value] of params) {
    if (seen.has(key)) {
      throw bodyError('invalid_query', `Duplicate query parameter ${key}`);
    }
    seen.add(key);
    switch (key) {
      case 'after':
        result.after = numberParam(value, key, Number.MAX_SAFE_INTEGER);
        break;
      case 'limit':
        result.limit = numberParam(value, key, 200);
        break;
      case 'zone':
      case 'device':
      case 'session':
      case 'kind':
        result[key] = identifier(value, key);
        break;
      default:
        throw bodyError('invalid_query', `Unknown query parameter ${key}`);
    }
  }
  return result;
}

function handoffFilter(params) {
  const filter = {};
  for (const [key, value] of params) {
    if (Object.hasOwn(filter, key)) {
      throw bodyError('invalid_query', `Duplicate query parameter ${key}`);
    }
    if (key === 'from' || key === 'to') {
      filter[key] = numberParam(value, key, Number.MAX_SAFE_INTEGER);
    } else if (key === 'zone') {
      filter.zone = identifier(value, key);
    } else {
      throw bodyError('invalid_query', `Unknown query parameter ${key}`);
    }
  }
  return filter;
}

const routes = [
  ['GET', /^\/v1\/zones$/, (edge, ctx) => edge.zones(ctx.principal)],
  ['GET', /^\/v1\/zones\/([^/]+)$/, (edge, ctx, id) => edge.zone(ctx.principal, id)],
  ['GET', /^\/v1\/devices\/([^/]+)$/, (edge, ctx, id) => edge.device(ctx.principal, id)],
  ['GET', /^\/v1\/sessions\/([^/]+)$/, (edge, ctx, id) => edge.session(ctx.principal, id)],
  ['GET', /^\/v1\/groups$/, (edge, ctx) => edge.groups(ctx.principal)],
  ['GET', /^\/v1\/groups\/([^/]+)$/, (edge, ctx, id) => edge.group(ctx.principal, id)],
  ['GET', /^\/v1\/events$/, (edge, ctx) => edge.events(ctx.principal, eventFilter(ctx.url.searchParams))],
  ['GET', /^\/v1\/handoff$/, (edge, ctx) => edge.handoff(ctx.principal, handoffFilter(ctx.url.searchParams))],
  ['POST', /^\/v1\/devices\/([^/]+)\/pair$/, (edge, ctx, id) => edge.pair(ctx.principal, id, ctx.key, ctx.body)],
  ['POST', /^\/v1\/devices\/([^/]+)\/frames$/, (edge, ctx, id) => edge.report(ctx.principal, id, ctx.body)],
  ['POST', /^\/v1\/devices\/([^/]+)\/batch$/, (edge, ctx, id) => edge.reportBatch(ctx.principal, id, ctx.body)],
  ['POST', /^\/v1\/devices\/([^/]+)\/poll$/, (edge, ctx, id) => edge.poll(ctx.principal, id, ctx.body)],
  ['POST', /^\/v1\/zones\/([^/]+)\/sessions$/, (edge, ctx, id) => edge.begin(ctx.principal, id, ctx.key, ctx.body)],
  ['POST', /^\/v1\/sessions\/([^/]+)\/stop$/, (edge, ctx, id) => edge.end(ctx.principal, id, ctx.key, ctx.body)],
  ['POST', /^\/v1\/groups$/, (edge, ctx) => edge.assignGroup(ctx.principal, ctx.key, ctx.body)],
  ['POST', /^\/v1\/groups\/([^/]+)\/retry$/, (edge, ctx, id) => edge.retry(ctx.principal, id, ctx.key, ctx.body)],
  ['POST', /^\/v1\/zones\/([^/]+)\/maintenance$/, (edge, ctx, id) => edge.maintenance(ctx.principal, id, ctx.key, ctx.body)],
  ['POST', /^\/v1\/zones\/([^/]+)\/holds\/([^/]+)\/ack$/, (edge, ctx, id, incident) =>
    edge.acknowledgeIncident(ctx.principal, id, incident, ctx.key, ctx.body)],
  ['POST', /^\/v1\/zones\/([^/]+)\/holds\/([^/]+)\/clear$/, (edge, ctx, id, incident) =>
    edge.clearIncident(ctx.principal, id, incident, ctx.key, ctx.body)],
];

function parseUrl(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_URL || !raw.startsWith('/') ||
      raw.startsWith('//') || raw.includes('\\') || raw.includes('#')) {
    throw bodyError('invalid_url', 'Expected a local path and optional query');
  }
  const url = new URL(raw, 'http://localhost');
  if (raw.split('?')[0] !== url.pathname) {
    throw bodyError('invalid_url', 'Use a canonical route path');
  }
  return url;
}

async function dispatch(edge, authenticate, req, res) {
  const head = req.method === 'HEAD';
  const method = head ? 'GET' : req.method;
  const url = parseUrl(req.url);
  if (url.pathname === '/health' && method === 'GET' && !url.search) {
    writeJson(res, 200, { status: 'ok' }, head);
    return;
  }
  const principal = authenticate(req.headers.authorization);
  if (!principal) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    throw bodyError('unauthorized', 'Valid bearer credentials are required', 401);
  }
  const candidates = [];
  for (const [verb, pattern, execute] of routes) {
    const match = pattern.exec(url.pathname);
    if (match) {
      candidates.push({ verb, match, execute });
    }
  }
  const route = candidates.find(item => item.verb === method);
  if (!route) {
    if (candidates.length) {
      res.setHeader('Allow',
        candidates.map(item => item.verb === 'GET' ? 'GET, HEAD' : item.verb).join(', '));
      throw bodyError('method_not_allowed', 'This route does not support the requested method', 405);
    }
    throw bodyError('not_found', 'Unknown route', 404);
  }
  if (url.search && !['/v1/events', '/v1/handoff'].includes(url.pathname)) {
    throw bodyError('invalid_query', 'This route does not take query parameters');
  }
  const ids = route.match.slice(1).map(id => identifier(id, 'path identifier'));
  const context = { principal, url, key: req.headers['idempotency-key'] };
  if (method === 'POST') {
    context.body = await readBody(req);
  }
  const result = route.execute(edge, context, ...ids);
  writeJson(res, 200, result, head);
}

export function createHttpServer(edge, authenticate, onError = console.error) {
  return createServer({
    requestTimeout: 5_000,
    headersTimeout: 5_000,
    keepAliveTimeout: 2_000,
    maxHeaderSize: 16_384,
  }, (req, res) => {
    dispatch(edge, authenticate, req, res).catch(error => {
      if (res.destroyed || req.aborted) {
        return;
      }
      if (!(error instanceof EdgeError)) {
        onError(error);
      }
      const visible = error instanceof EdgeError
        ? error
        : bodyError('internal', 'The gateway could not complete this request', 500);
      req.resume();
      writeJson(res, visible.status, errorBody(visible), req.method === 'HEAD');
    });
  });
}
