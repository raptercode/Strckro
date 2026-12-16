import { createHash, randomBytes } from 'node:crypto';
import { clientBucket } from '../client-address.mjs';
import { createFailureWindow } from '../failure-window.mjs';
import { appendAudit, validatePasswordChange, InputError } from '../core.mjs';
import { callHostHelper } from '../helper-client.mjs';
import { GateFullError, createGate, hashPassword, validateOwnerBootstrap, validateOwnerLogin, verifyPassword, verifyPasswordAsync } from '../auth.mjs';
import { migrateAccessState, publicUser, visibleOrganizations } from '../access.mjs';
import { requestContext } from '../request-context.mjs';
import { cliIdentity } from '../cli-auth.mjs';
import { readJson, sendJson, constantEqual } from '../http.mjs';
import { sessionIdHash, validStoredSession, sessionCookie, expiredCookie, SESSION_TTL_SECONDS, ABSENT_ACCOUNT_PASSWORD } from '../session-cookie.mjs';

export function createAuthRoutes({ mode, store, secureCookie, proxyToken, legacyPassword, isClosing }) {
  const sessions = new Map((store.snapshot().sessions ?? [])
    .filter((session) => validStoredSession(session))
    .map((session) => [session.idHash, session]));
  // Failed sign-ins are counted per visitor address and per account, so a guesser who
  // rotates addresses is still bounded on the account. The failed installer password at
  // first-run bootstrap is counted per address plus one shared cap. Every window is 15 minutes.
  const loginFailures = createFailureWindow();
  const LOGIN_LIMIT_PER_ADDRESS = 5;
  const LOGIN_LIMIT_PER_ACCOUNT = 10;
  const BOOTSTRAP_LIMIT_PER_ADDRESS = 5;
  // High enough that a handful of addresses cannot hold the installer out of its own first-run
  // bootstrap, low enough that guessing the installer password stays a dictionary of thousands a day.
  const BOOTSTRAP_LIMIT_ALL = 200;
  const KNOWN_LOGIN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const KNOWN_LOGIN_MAX = 10_000;
  const PASSWORD_CHECKS_AT_ONCE = 2;
  const PASSWORD_CHECKS_WAITING = 64;
  const PASSWORD_CHECKS_RESERVED = 16;
  async function newSession(user) {
    const id = randomBytes(32).toString('base64url');
    const csrf = randomBytes(32).toString('base64url');
    const idHash = sessionIdHash(id);
    const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;
    const record = { idHash, csrf, expiresAt, userId: user.id, authVersion: user.authVersion };
    await store.update((state) => {
      state.sessions = (state.sessions ?? []).filter((session) => validStoredSession(session));
      state.sessions.push(record);
    });
    sessions.set(idHash, record);
    return { id, csrf };
  }

  // This runs for every /api request, before anything is known about the caller, so it
  // must stay cheap for strangers: no state is cloned, and a request that presents no
  // credential this process recognises is answered without reading state at all. The
  // user handed back is a copy; nothing downstream may reach the live state through it.
  function getSession(request) {
    if (request.headers.authorization !== undefined) {
      const match = request.headers.authorization.match(/^Bearer (\S+)$/i);
      const identity = match ? store.read((state) => cliIdentity(state, match[1])) : null;
      return identity && { ...identity, user: structuredClone(identity.user) };
    }
    const cookie = request.headers.cookie ?? '';
    const id = cookie.split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith('hostmgr_session='))?.slice('hostmgr_session='.length);
    const idHash = id && sessionIdHash(id);
    const session = idHash && sessions.get(idHash);
    if (!session) return null;
    const user = store.read((state) => {
      const account = state.users.find((item) => item.id === session.userId);
      const valid = session.expiresAt >= Date.now() && account && account.status === 'active' && account.authVersion === session.authVersion && state.sessions.some((item) => item.idHash === idHash);
      return valid ? structuredClone(account) : null;
    });
    if (!user) {
      sessions.delete(idHash);
      return null;
    }
    return { id, idHash, ...session, user };
  }

  function requireSession(request, response, csrf = false) {
    const session = getSession(request);
    if (!session) {
      sendJson(response, 401, { error: 'Authentication required.' });
      return null;
    }
    if (csrf && !session.cliTokenId && !constantEqual(request.headers['x-csrf-token'], session.csrf)) {
      sendJson(response, 403, { error: 'Invalid CSRF token.' });
      return null;
    }
    return session;
  }

  async function handleBootstrap(request, response) {
    if (store.read((state) => state.owner)) throw new InputError('Owner account already exists.');
    // Whoever knows the installer password becomes the owner, so guessing it is throttled.
    const address = `bootstrap:${clientBucket(request, proxyToken)}`;
    const refused = () => loginFailures.blocked(address, BOOTSTRAP_LIMIT_PER_ADDRESS) || loginFailures.blocked('bootstrap:*', BOOTSTRAP_LIMIT_ALL);
    const tooMany = () => sendJson(response, 429, { error: 'Too many attempts. Try again later.' });
    if (refused()) return tooMany();
    const requireCurrentPassword = Boolean(legacyPassword);
    const bootstrap = validateOwnerBootstrap(await readJson(request), { requireCurrentPassword });
    // Reading the body was an await, so a burst could have passed the check above together.
    // Check again here: nothing awaits between this and the failure being counted below.
    if (refused()) return tooMany();
    if (requireCurrentPassword && !constantEqual(bootstrap.currentPassword, legacyPassword)) {
      loginFailures.fail(address);
      loginFailures.fail('bootstrap:*');
      await store.update((state) => appendAudit(state, { action: 'auth.bootstrap_failed', outcome: 'denied', actor: 'anonymous', detail: 'Invalid installer password' }));
      return sendJson(response, 401, { error: 'Invalid installer password.' });
    }
    const password = hashPassword(bootstrap.password);
    await store.update((state) => {
      state.owner = { email: bootstrap.email, password, createdAt: new Date().toISOString() };
      migrateAccessState(state);
      requestContext.getStore().user = state.users.find((item) => item.id === state.legacyOwnerId);
      appendAudit(state, { action: 'auth.bootstrap', outcome: 'success', actor: 'owner', target: bootstrap.email, detail: 'Owner account created' });
    });
    legacyPassword = bootstrap.password;
    if (mode === 'host') {
      const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
      if (socketPath) {
        const result = await callHostHelper(socketPath, { operation: 'set-admin-password', password: bootstrap.password });
        if (!result.ok) throw new InputError('Owner was created, but the host password file could not be updated.');
      }
    }
    const user = store.snapshot().users.find((item) => item.id === store.snapshot().legacyOwnerId);
    const session = await newSession(user);
    response.setHeader('Set-Cookie', sessionCookie(session.id, secureCookie));
    return sendJson(response, 200, { ok: true, csrfToken: session.csrf, mode, owner: publicUser(user), user: publicUser(user), organizations: visibleOrganizations(store.snapshot(), user) });
  }

  // (account, visitor bucket) pairs that have signed in, so a stranger who locks an account by
  // failing against it cannot also keep its owner out from where the owner already signs in.
  // Memory only: a restart forgets them, and the owner is then like any other visitor.
  const knownLogins = new Map();
  const rememberLogin = (key) => {
    knownLogins.delete(key);
    knownLogins.set(key, Date.now() + KNOWN_LOGIN_TTL_MS);
    while (knownLogins.size > KNOWN_LOGIN_MAX) knownLogins.delete(knownLogins.keys().next().value);
  };
  const isKnownLogin = (key) => {
    const expires = knownLogins.get(key);
    if (expires !== undefined && expires <= Date.now()) knownLogins.delete(key);
    return expires !== undefined && expires > Date.now();
  };
  // Each wrong sign-in used to be one whole-state write. They are throttled by address and account, but
  // many addresses add up, so at most one entry is written a second. Failures inside that second are
  // counted and written together as one entry when it ends, so none goes unrecorded even if the burst stops.
  const failedLoginAudit = { at: 0, pending: 0, timer: null };
  async function writeFailedLoginAudit({ rethrow }) {
    clearTimeout(failedLoginAudit.timer);
    failedLoginAudit.timer = null;
    const count = failedLoginAudit.pending;
    if (!count || isClosing()) return;
    failedLoginAudit.pending = 0;
    failedLoginAudit.at = Date.now();
    const detail = count === 1 && rethrow ? 'Invalid credentials' : `${count} further failed sign-in${count === 1 ? '' : 's'} since the previous entry, counted here instead of recorded one by one`;
    try { await store.update((state) => appendAudit(state, { action: 'auth.login_failed', outcome: 'denied', actor: 'anonymous', detail })); }
    catch (error) {
      failedLoginAudit.pending += count;
      if (rethrow) throw error;
    }
  }
  async function auditFailedLogin() {
    failedLoginAudit.pending += 1;
    const wait = failedLoginAudit.at + 1000 - Date.now();
    // A clock that stepped backwards makes `wait` larger than a second; write at once rather than stay silent.
    if (wait > 0 && wait <= 1000) {
      if (!failedLoginAudit.timer) {
        failedLoginAudit.timer = setTimeout(() => { void writeFailedLoginAudit({ rethrow: false }); }, wait + 25);
        failedLoginAudit.timer.unref?.();
      }
      return;
    }
    await writeFailedLoginAudit({ rethrow: true });
  }
  // Password checks run a couple at a time on the thread pool; the rest wait briefly or are refused.
  // A visitor already known for the account has a few places held back for them, so a flood that fills
  // the ordinary queue does not keep the owner out.
  const passwordChecks = createGate(PASSWORD_CHECKS_AT_ONCE, PASSWORD_CHECKS_WAITING, PASSWORD_CHECKS_RESERVED);
  async function handleLogin(request, response) {
    const address = `login:${clientBucket(request, proxyToken)}`;
    const refused = () => sendJson(response, 429, { error: 'Too many login attempts. Try again later.' });
    if (loginFailures.blocked(address, LOGIN_LIMIT_PER_ADDRESS)) return refused();
    if (!store.read((state) => state.owner)) return sendJson(response, 409, { error: 'Owner bootstrap is required.', bootstrapRequired: true });
    const body = validateOwnerLogin(await readJson(request));
    // The account key is a hash of whatever email was typed, whether or not it exists, so
    // being refused reveals nothing about which accounts there are.
    const account = `account:${createHash('sha256').update(body.email).digest('hex')}`;
    const knownVisitor = isKnownLogin(`${account}|${address}`);
    // Nothing awaits between this check and the reservation below, so a burst whose bodies
    // arrive together cannot all pass at count zero (the check above came before an await).
    if (loginFailures.blocked(address, LOGIN_LIMIT_PER_ADDRESS) || (!knownVisitor && loginFailures.blocked(account, LOGIN_LIMIT_PER_ACCOUNT))) return refused();
    // Read before reserving, so nothing is left counted if the read throws.
    const owner = store.read((state) => {
      const found = state.users.find((item) => item.email.toLowerCase() === body.email && item.status === 'active');
      return found ? structuredClone(found) : null;
    });
    // Count the attempt now and give it back if it succeeds, so attempts still being checked count too.
    loginFailures.fail(address);
    loginFailures.fail(account);
    let verified;
    try {
      // An unknown or inactive account still pays for one password hash, so response time
      // does not tell a stranger which emails have an account.
      verified = await passwordChecks(() => verifyPasswordAsync(body.password, owner ? owner.password : ABSENT_ACCOUNT_PASSWORD), { trusted: knownVisitor });
    } catch (error) {
      loginFailures.forgive(address);
      loginFailures.forgive(account);
      if (error instanceof GateFullError) return sendJson(response, 429, { error: 'The server is busy. Try again in a moment.' });
      throw error;
    }
    if (!owner || !verified) {
      await auditFailedLogin();
      return sendJson(response, 401, { error: 'Invalid credentials.' });
    }
    // This attempt was no failure. Earlier failures from the address stay on record, so a member who
    // signs in successfully between guesses at other accounts does not reset their own counter.
    loginFailures.forgive(address);
    loginFailures.clear(account);
    rememberLogin(`${account}|${address}`);
    requestContext.getStore().user = owner;
    const session = await newSession(owner);
    response.setHeader('Set-Cookie', sessionCookie(session.id, secureCookie));
    await store.update((state) => appendAudit(state, { action: 'auth.login', outcome: 'success', actor: 'owner', target: owner.email, detail: 'Owner session created' }));
    return sendJson(response, 200, { ok: true, csrfToken: session.csrf, mode, owner: publicUser(owner), user: publicUser(owner), organizations: visibleOrganizations(store.snapshot(), owner) });
  }

  async function handlePasswordChange(request, response) {
    if (!requireSession(request, response, true)) return;
    const owner = requestContext.getStore().user;
    if (!owner) throw new InputError('Owner account is not configured.');
    const change = validatePasswordChange(await readJson(request));
    if (!verifyPassword(change.currentPassword, owner.password)) throw new InputError('Current password is incorrect.');
    if (mode === 'host' && owner.id === store.snapshot().legacyOwnerId) {
      const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
      if (!socketPath) throw new InputError('Password management is not configured. Re-run the Strckro installer.');
      const result = await callHostHelper(socketPath, { operation: 'set-admin-password', password: change.newPassword });
      if (!result.ok) throw new InputError('Password could not be updated.');
    }
    const password = hashPassword(change.newPassword);
    if (owner.id === store.snapshot().legacyOwnerId) legacyPassword = change.newPassword;
    await store.update((state) => {
      const user = state.users.find((item) => item.id === owner.id);
      user.password = password;
      user.authVersion += 1;
      if (owner.id === state.legacyOwnerId) state.owner = { ...state.owner, password, updatedAt: new Date().toISOString() };
      state.sessions = state.sessions.filter((item) => item.userId !== owner.id);
      appendAudit(state, { action: 'auth.password_changed', outcome: 'success', actor: 'owner', detail: 'Owner password changed; existing sessions were invalidated' });
    });
    requestContext.getStore().user = store.snapshot().users.find((item) => item.id === owner.id);
    const renewed = await newSession(requestContext.getStore().user);
    response.setHeader('Set-Cookie', sessionCookie(renewed.id, secureCookie));
    return sendJson(response, 200, { ok: true, csrfToken: renewed.csrf });
  }

  async function publicRequest(request, response, url) {
    if (request.method === 'GET' && url.pathname === '/api/session') {
      if (request.headers.authorization !== undefined) return sendJson(response, 403, { error: 'Use /api/access with CLI bearer tokens.' });
      const session = getSession(request);
      // Every page load asks this before sign-in, so it must not clone the state.
      const { hasOwner, organizations } = store.read((state) => ({ hasOwner: Boolean(state.owner), organizations: visibleOrganizations(state, session?.user) }));
      return sendJson(response, 200, {
        authenticated: Boolean(session),
        csrfToken: session?.csrf ?? null,
        mode,
        bootstrapRequired: !hasOwner,
        bootstrapRequiresInstallerPassword: !hasOwner && Boolean(legacyPassword),
        owner: publicUser(session?.user),
        user: publicUser(session?.user),
        organizations
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/bootstrap') return await handleBootstrap(request, response);
    if (request.method === 'POST' && url.pathname === '/api/login') return await handleLogin(request, response);
    return false;
  }
  async function request(request, response, url) {
    if (request.method === 'POST' && url.pathname === '/api/settings/password') return await handlePasswordChange(request, response);
    if (request.method === 'POST' && url.pathname === '/api/logout') {
      const session = requireSession(request, response, true);
      if (!session) return;
      sessions.delete(session.idHash);
      await store.update((state) => { state.sessions = (state.sessions ?? []).filter((entry) => entry.idHash !== session.idHash); });
      response.setHeader('Set-Cookie', expiredCookie(secureCookie));
      return sendJson(response, 200, { ok: true });
    }
    return false;
  }
  function close() {
    clearTimeout(failedLoginAudit.timer);
    failedLoginAudit.timer = null;
  }

  return { publicRequest, request, getSession, requireSession, close };
}
