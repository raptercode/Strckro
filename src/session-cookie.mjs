import { createHash, randomBytes } from 'node:crypto';
import { hashPassword } from './auth.mjs';

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
// Hashed once at load with the same cost as a real password; see handleLogin.
export const ABSENT_ACCOUNT_PASSWORD = hashPassword(randomBytes(18).toString('base64'));

export function sessionIdHash(value) {
  return createHash('sha256').update(value).digest('base64url');
}

export function validStoredSession(session) {
  return Boolean(session
    && typeof session.idHash === 'string' && /^[A-Za-z0-9_-]{43}$/.test(session.idHash)
    && typeof session.csrf === 'string' && /^[A-Za-z0-9_-]{43}$/.test(session.csrf)
    && Number.isFinite(session.expiresAt) && session.expiresAt > Date.now());
}

export function sessionCookie(value, secure) {
  return `hostmgr_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SECONDS}${secure ? '; Secure' : ''}`;
}

export function expiredCookie(secure) {
  return `hostmgr_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}
