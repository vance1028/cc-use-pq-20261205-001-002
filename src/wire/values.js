import { createHash } from 'node:crypto';

export class EdgeError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function invalid(path, expectation) {
  throw new EdgeError('invalid_input', `${path}: ${expectation}`);
}

export function requiredKeys(value, required, optional, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(path, 'expected an object');
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      invalid(`${path}.${key}`, 'required');
    }
  }
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      invalid(`${path}.${key}`, 'unknown field');
    }
  }
  return value;
}

export function list(value, path, min, max) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    invalid(path, `expected an array of ${min} to ${max} elements`);
  }
  return value;
}

export function integer(value, path, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    invalid(path, `expected an integer from ${min} to ${max}`);
  }
  return value;
}

export function oneOf(value, path, choices) {
  if (!choices.includes(value)) {
    invalid(path, `expected one of ${choices.join(', ')}`);
  }
  return value;
}

export function identifier(value, path) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)) {
    invalid(path, 'expected an identifier of 1 to 64 characters');
  }
  return value;
}

export function label(value, path) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\u0000-\u001f]/.test(value)) {
    invalid(path, 'expected a single line of 1 to 160 characters');
  }
  return value.trim();
}

export function boolean(value, path) {
  if (typeof value !== 'boolean') {
    invalid(path, 'expected a boolean');
  }
  return value;
}

export function token(value, path) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(value)) {
    invalid(path, 'expected a token of 24 to 128 URL-safe characters');
  }
  return value;
}

export function uniqueIndex(items, key, path) {
  const index = new Map();
  for (const value of items) {
    if (index.has(value[key])) {
      invalid(path, `duplicate ${key} ${value[key]}`);
    }
    index.set(value[key], value);
  }
  return index;
}

function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, canonical(value[key])]),
    );
  }
  return value;
}

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function absent(entity, id) {
  throw new EdgeError('not_found', `Unknown ${entity} ${id}`, 404);
}

export function conflict(code, message, details) {
  throw new EdgeError(code, message, 409, details);
}

export function errorBody(error) {
  const body = { error: { code: error.code, message: error.message } };
  if (error.details !== undefined) {
    body.error.details = error.details;
  }
  return body;
}
