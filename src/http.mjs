import { createHash, timingSafeEqual } from 'node:crypto';
import { InputError } from './core.mjs';
import { AccessError } from './access-api.mjs';
import { authorizeRequest } from './authorization.mjs';
import { requestContext } from './request-context.mjs';
import { authorizeCliRequest } from './cli-auth.mjs';
import { DeploymentFailure } from './candidate-runtime.mjs';

export function sendCaughtError(response, error) {
  if (response.headersSent) {
    console.error(error);
    return;
  }
  if (error instanceof AccessError) return sendJson(response, error.status, { error: error.message });
  if (error instanceof InputError) return sendJson(response, 400, { error: error.message });
  if (error instanceof NotFoundError) return sendJson(response, 404, { error: error.message });
  if (error instanceof DeploymentFailure) return sendJson(response, 422, { error: error.message });
  console.error(error);
  return sendJson(response, 500, { error: publicInternalError(error) });
}

function publicInternalError(error) {
  if (!(error instanceof Error)) return 'Internal server error.';
  const message = String(error.message || '').trim();
  if (!message || message.length > 240) return 'Internal server error.';
  if (/ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|Cannot read|is not (a )?function|Unexpected token|at process\.|node:internal/i.test(message)) {
    return 'Internal server error.';
  }
  return message;
}

export class NotFoundError extends Error {}

export function assertRequestAuthorization(state) {
  const context = requestContext.getStore();
  if (!context?.authorization) return;
  const current = state.users.find((item) => item.id === context.user?.id);
  if (!current || current.status !== 'active' || current.authVersion !== context.user.authVersion) throw new AccessError('Session permissions changed. Sign in again.', 401);
  if (context.cliTokenId) authorizeCliRequest(state, context.cliTokenId, context.authorization.path, context.authorization.method, context.authorization.body);
  authorizeRequest({ state, user: current, ...context.authorization });
}

export function environmentMetadata(environment) {
  return { keys: environment?.keys ?? [], updatedAt: environment?.updatedAt ?? null,
    revision: createHash('sha256').update(JSON.stringify(environment?.encryptedContent ?? null)).digest('hex') };
}

export async function readJson(request, maxBytes = 64 * 1024) {
  if (request.parsedJsonBody !== undefined) return request.parsedJsonBody;
  const body = (await readRawBody(request, maxBytes)).toString('utf8');
  let parsed;
  try { parsed = body ? JSON.parse(body) : {}; } catch { throw new InputError('Invalid JSON body.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new InputError('JSON body must be an object.');
  const context = requestContext.getStore();
  if (context?.authorization) assertRequestAuthorization(context.store.snapshot());
  request.parsedJsonBody = parsed;
  return parsed;
}

export async function readRawBody(request, maxBytes = 64 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new InputError('Request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  response.end(payload);
}

export function constantEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
