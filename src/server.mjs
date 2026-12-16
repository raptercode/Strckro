import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { clientBucket } from './client-address.mjs';
import { StateStore, TOOLS, SecretVault, appendAudit, validateTool, InputError } from './core.mjs';
import { callHostHelper } from './helper-client.mjs';
import { METRIC_INTERVAL_MS, METRIC_RETENTION_DAYS, collectHostMetrics } from './metrics.mjs';
import { hashPassword } from './auth.mjs';
import { classifyStatement, driverAvailability, runDatabaseQuery } from './db-query.mjs';
import { DATABASE_PROVIDERS, probeDatabaseConnection, publicDatabaseConnection, validateDatabaseConnectionInput, validateOrganizationId } from './db-connectors.mjs';
import { migrateAccessState, publicUser, visibleOrganizations, permissionsFor, resolveProjectOrganization, databaseAccess } from './access.mjs';
import { AccessError, handleAccessApi } from './access-api.mjs';
import { authorizeRequest } from './authorization.mjs';
import { handleCredentialsApi } from './credentials.mjs';
import { requestContext } from './request-context.mjs';
import { createCliAuth, authorizeCliRequest } from './cli-auth.mjs';
import { acquireMaintenanceLease, MaintenanceLockError } from '../scripts/maintenance-lock.mjs';
import { passwordFromEnvironment } from '../scripts/password-config.mjs';
import { createAuthRoutes } from './routes/auth.mjs';
import { createMailRoutes } from './routes/mail.mjs';
import { createProjectsRoutes } from './routes/projects.mjs';
import { createSettingsRoutes } from './routes/settings.mjs';
import { createTunnelRoutes } from './routes/tunnel.mjs';
import { installedSoftwareVersion, probeHostTools, demoInstall } from './host-tools.mjs';
import { sendCaughtError, NotFoundError, assertRequestAuthorization, readJson, sendJson } from './http.mjs';
import { serveStatic } from './ui-response.mjs';
import { here } from './paths.mjs';
export { resolveProjectPort, preparePythonRelease, preparePhpRelease, prepareGoRelease, prepareNativeRelease, generateCandidatePrisma, copyCandidateSource, healthCheckCandidate, installCandidateDependencies, candidateRuntimeEnvironment, redactBuildOutput } from './candidate-runtime.mjs';
export { cloneInSandbox, safeGitSyncFailure, detectProjectRuntime } from './git-source.mjs';
export { probeHostTools } from './host-tools.mjs';

export async function createApplication(options = {}) {
  const mode = options.mode ?? process.env.HOSTMGR_MODE ?? 'demo';
  let closing = false;
  const acquireHostLease = options.acquireMaintenanceLease ?? (() => acquireMaintenanceLease(options.maintenanceLock));
  const withHostLease = async (operation) => {
    if (mode !== 'host') return operation();
    const lease = await acquireHostLease();
    try {
      lease.assertHeld();
      const result = await operation();
      lease.assertHeld();
      return result;
    } finally { await lease.release(); }
  };
  const explicitPassword = options.password;
  const legacyPassword = explicitPassword ?? passwordFromEnvironment(process.env) ?? null;
  if (legacyPassword != null && legacyPassword.length < 12) throw new Error('HOSTMGR_ADMIN_PASSWORD must be at least 12 characters.');
  const secureCookie = options.secureCookie ?? process.env.HOSTMGR_SECURE_COOKIE === 'true';
  // Shared secret Nginx stamps on proxied requests; without it no forwarded address is believed.
  const proxyToken = options.proxyToken ?? process.env.HOSTMGR_PROXY_TOKEN;
  const vaultKey = options.secretKey ?? process.env.HOSTMGR_SECRET_KEY;
  const vault = vaultKey ? new SecretVault(vaultKey) : null;
  const webhookAllowPrivate = options.webhookAllowPrivate ?? ['1', 'true', 'yes'].includes(String(process.env.HOSTMGR_WEBHOOK_ALLOW_PRIVATE ?? '').toLowerCase());
  const projectRoot = options.projectRoot ?? process.env.HOSTMGR_PROJECT_ROOT ?? (mode === 'demo' ? join(here, '..', 'data', 'projects') : '/var/lib/hostmgr/projects');
  const toolProbe = options.toolProbe ?? probeHostTools;
  const databaseQuery = options.databaseQuery ?? runDatabaseQuery;
  const databaseDrivers = options.databaseDrivers ?? driverAvailability;
  // Installing a driver requires a service restart anyway, so probe once.
  let databaseDriverStatus = null;
  const statePath = options.dataPath ?? process.env.HOSTMGR_DATABASE_PATH ?? process.env.HOSTMGR_DATA_PATH ?? join(here, '..', 'data', 'state.sqlite');
  const store = new StateStore(statePath);
  if (!['demo', 'host'].includes(mode)) throw new Error('HOSTMGR_MODE must be demo or host.');
  await store.load();
  const cliAuth = createCliAuth({ store, readJson, sendJson, proxyToken });
  store.beforeMutation = (state) => assertRequestAuthorization(state);
  if (!store.snapshot().owner && explicitPassword) {
    const seeded = hashPassword(explicitPassword);
    await store.update((state) => {
      state.owner = {
        email: options.ownerEmail ?? 'owner@local.test',
        password: seeded,
        createdAt: new Date().toISOString()
      };
      migrateAccessState(state);
    });
  }
  const invitationAttempts = new Map();
  const autoSyncIntervalMs = options.autoSyncIntervalMs ?? 5 * 60 * 1000;
  const autoSyncPollingEnabled = options.autoSyncPollingEnabled !== false;
  let autoSyncTimer = null;
  const metricsIntervalMs = options.metricsIntervalMs ?? METRIC_INTERVAL_MS;
  const metricsEnabled = options.metricsEnabled !== false;
  let metricsTimer = null;

  async function captureMetricSample() {
    return withHostLease(async () => {
      const sample = await collectHostMetrics();
      store.recordMetricSample(sample);
      store.pruneMetricSamples(Date.now() - METRIC_RETENTION_DAYS * 24 * 60 * 60 * 1000);
      return sample;
    });
  }

  const auth = createAuthRoutes({ mode, store, secureCookie, proxyToken, legacyPassword, isClosing: () => closing });
  const { getSession, requireSession } = auth;
  const mail = createMailRoutes({ options, mode, store, statePath, secureCookie, proxyToken, vault, requireSession });
  const tunnel = createTunnelRoutes({ options, mode, store, vault, requireSession });
  const projects = createProjectsRoutes({ tunnel, options, webhookAllowPrivate, mode, store, projectRoot, toolProbe, vault, requireSession, withHostLease, isClosing: () => closing, revokeSmtpCredentialOnHost: mail.revokeSmtpCredentialOnHost });
  const settings = createSettingsRoutes({ options, webhookAllowPrivate, mode, store, toolProbe, vault, requireSession, withHostLease, softwareVersion: options.softwareVersion ?? await installedSoftwareVersion() });

  if (metricsEnabled) {
    captureMetricSample().catch(() => {});
    metricsTimer = setInterval(() => { captureMetricSample().catch(() => {}); }, metricsIntervalMs);
    if (typeof metricsTimer.unref === 'function') metricsTimer.unref();
  }

  if (autoSyncPollingEnabled) {
    autoSyncTimer = setInterval(() => { void projects.pollProjectSources(); }, autoSyncIntervalMs);
    if (typeof autoSyncTimer.unref === 'function') autoSyncTimer.unref();
  }

  const server = createServer((request, response) => requestContext.run({ store }, async () => {
    let maintenanceLease;
    try {
      if (mode === 'host' && !['GET', 'HEAD'].includes(request.method)) {
        maintenanceLease = await acquireHostLease();
      }
      const url = new URL(request.url, 'http://hostmgr.local');
      if (request.method === 'GET' && !url.pathname.startsWith('/api/') && url.searchParams.has('password')) {
        url.searchParams.delete('password');
        response.writeHead(303, { Location: `${url.pathname}${url.search}${url.hash}`, 'Cache-Control': 'no-store' });
        return response.end();
      }
      if (request.method === 'GET' && url.pathname === '/api/health') return sendJson(response, 200, { status: 'ok', mode, node: process.version });
      if (await projects.webhook(request, response, url) !== false) return;
      if (await settings.monitor(request, response, url) !== false) return;
      if (await auth.publicRequest(request, response, url) !== false) return;
      if (url.pathname.startsWith('/api/webmail/')) return await mail.handleWebmail(request, response, url);
      if (await cliAuth.publicRequest(request, response, url.pathname)) return;
      const invitationAccept = request.method === 'POST' && url.pathname === '/api/invitations/accept';
      if (invitationAccept) {
        const ip = clientBucket(request, proxyToken);
        const now = Date.now();
        for (const [key, value] of invitationAttempts) if (value.resetAt <= now) invitationAttempts.delete(key);
        const attempt = invitationAttempts.get(ip) ?? { count: 0, resetAt: now + 15 * 60 * 1000 };
        if (attempt.count >= 20) return sendJson(response, 429, { error: 'Too many invitation attempts. Try again later.' });
        attempt.count += 1;
        invitationAttempts.set(ip, attempt);
      }
      if (url.pathname.startsWith('/api/') && !invitationAccept) {
        const session = requireSession(request, response, !['GET', 'HEAD'].includes(request.method));
        if (!session) return;
        const context = requestContext.getStore();
        context.user = session.user;
        context.cliTokenId = session.cliTokenId;
        const bodyRoutes = ['/api/projects/sync', '/api/git/branches', '/api/projects/runtime-detect', '/api/monitor-tokens', '/api/notification-hooks'];
        const credentialRoute = /^\/api\/credentials(?:\/|$)/.test(url.pathname);
        const body = credentialRoute && request.method === 'GET'
          ? { organizationId: url.searchParams.get('organizationId') || undefined }
          : (credentialRoute || (request.method === 'POST' && bodyRoutes.includes(url.pathname))) ? await readJson(request) : {};
        if (!getSession(request)) return sendJson(response, 401, { error: 'Session permissions changed. Sign in again.' });
        if (session.cliTokenId) authorizeCliRequest(store.snapshot(), session.cliTokenId, url.pathname, request.method, body);
        const access = authorizeRequest({ state: store.snapshot(), user: session.user, path: url.pathname, method: request.method, body });
        const mutationSlug = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})(?:\/|$)/)?.[1];
        if (!['GET', 'HEAD'].includes(request.method) && projects.isRestarting(url.pathname === '/api/projects/sync' ? body.slug : mutationSlug || body.slug)) throw new InputError('โปรเจคกำลัง Restart กรุณารอให้เสร็จก่อน');
        context.authorization = { path: url.pathname, method: request.method, body };
        context.organizationId = access?.organizationId ?? access?.organization?.id;
        if (url.pathname === '/api/projects/sync' && access?.organization) {
          body.organizationId = access.organization.id;
          body.organization = access.organization.name;
        }
      }
      if (await cliAuth.authenticatedRequest({ request, response, path: url.pathname, user: requestContext.getStore().user, cliTokenId: requestContext.getStore().cliTokenId })) return;
      if (request.method === 'GET' && url.pathname === '/api/access' && requestContext.getStore().cliTokenId) {
        const snapshot = store.snapshot();
        const user = requestContext.getStore().user;
        const token = snapshot.cliTokens.find(item => item.id === requestContext.getStore().cliTokenId);
        const organizationId = token.projectSlug && resolveProjectOrganization(snapshot, snapshot.projects.find(item => item.slug === token.projectSlug))?.id;
        const organizations = visibleOrganizations(snapshot, user).filter(org => !token.projectSlug || org.id === organizationId).map(org => ({ ...org, permissions: permissionsFor(snapshot, user, org.id).filter(scope => token.scopes.includes(scope)) }));
        return sendJson(response, 200, { user: publicUser(user), organizations });
      }
      if (await handleAccessApi({ request, response, path: url.pathname, store, user: requestContext.getStore().user, readJson, sendJson })) return;
      if (await handleCredentialsApi({ request, response, url, store, user: requestContext.getStore().user, vault, readJson, sendJson })) return;
      if (await auth.request(request, response, url) !== false) return;
      if (await settings.request(request, response, url) !== false) return;
      if (await projects.request(request, response, url) !== false) return;
      if (await tunnel.request(request, response, url) !== false) return;
      if (request.method === 'GET' && url.pathname === '/api/databases') {
        if (!requireSession(request, response)) return;
        databaseDriverStatus ??= await databaseDrivers();
        return sendJson(response, 200, {
          providers: Object.values(DATABASE_PROVIDERS),
          connections: visibleDatabaseConnections(),
          vaultReady: Boolean(vault),
          drivers: databaseDriverStatus
        });
      }
      if (request.method === 'POST' && url.pathname === '/api/databases') return await handleDatabaseCreate(request, response);
      const databaseCheckMatch = url.pathname.match(/^\/api\/databases\/([a-f0-9-]{36})\/check$/i);
      if (request.method === 'POST' && databaseCheckMatch) return await handleDatabaseCheck(request, response, databaseCheckMatch[1]);
      const databaseQueryMatch = url.pathname.match(/^\/api\/databases\/([a-f0-9-]{36})\/query$/i);
      if (request.method === 'POST' && databaseQueryMatch) return await handleDatabaseQuery(request, response, databaseQueryMatch[1]);
      const databaseClassifyMatch = url.pathname.match(/^\/api\/databases\/([a-f0-9-]{36})\/classify$/i);
      if (request.method === 'POST' && databaseClassifyMatch) return await handleDatabaseClassify(request, response, databaseClassifyMatch[1]);
      const databaseMatch = url.pathname.match(/^\/api\/databases\/([a-f0-9-]{36})$/i);
      if (request.method === 'PATCH' && databaseMatch) return await handleDatabaseUpdate(request, response, databaseMatch[1]);
      if (request.method === 'DELETE' && databaseMatch) return await handleDatabaseDelete(request, response, databaseMatch[1]);
      const toolMatch = url.pathname.match(/^\/api\/tools\/(nginx|certbot|git|docker|go|python|mail)\/install$/);
      if (request.method === 'POST' && toolMatch) return await handleInstall(request, response, toolMatch[1]);
      const manualToolMatch = url.pathname.match(/^\/api\/tools\/(mail)\/manual-verify$/);
      if (request.method === 'POST' && manualToolMatch) return await handleManualToolVerify(request, response, manualToolMatch[1]);
      if (await mail.request(request, response, url) !== false) return;
      if (url.pathname.startsWith('/api/')) return sendJson(response, 404, { error: 'API endpoint not found.' });
      return await serveStatic(url.pathname, response, url.searchParams, request.headers);
    } catch (error) {
      if (error instanceof MaintenanceLockError) return sendJson(response, 503, { error: error.message });
      return sendCaughtError(response, error);
    } finally {
      await maintenanceLease?.release();
    }
  }));

  async function handleDatabaseCreate(request, response) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured. Set HOSTMGR_SECRET_KEY before saving database connectors.');
    const input = validateDatabaseConnectionInput(await readJson(request));
    const created = {
      id: randomUUID(),
      name: input.name,
      provider: input.provider,
      host: input.host,
      port: input.port,
      database: input.database,
      username: input.username,
      tls: input.tls,
      organizationId: input.organizationId,
      encryptedSecret: input.password ? vault.encrypt(input.password) : null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastCheckedAt: null,
      lastStatus: null
    };
    await store.update((state) => {
      if (state.databaseConnections.some((item) => item.name === created.name)) throw new InputError('A database connection with this name already exists.');
      if (created.organizationId && !state.organizations.some((item) => item.id === created.organizationId)) throw new InputError('Organization was not found.');
      state.databaseConnections.push(created);
      appendAudit(state, { action: 'database.create', outcome: 'success', actor: 'owner', target: created.name, organizationId: created.organizationId ?? undefined, detail: `${created.provider} connector saved` });
    });
    return sendJson(response, 201, { ok: true, connection: describeDatabaseConnection(store.snapshot(), created) });
  }

  // Connection plus what the signed-in account may do with it.
  function describeDatabaseConnection(state, connection) {
    const user = requestContext.getStore()?.user;
    const organization = state.organizations.find((item) => item.id === connection.organizationId);
    return { ...publicDatabaseConnection(connection), organizationName: organization?.name ?? null, access: databaseAccess(state, user, connection) };
  }

  function visibleDatabaseConnections() {
    const state = store.snapshot();
    return state.databaseConnections.map((connection) => describeDatabaseConnection(state, connection)).filter((connection) => connection.access.read);
  }

  async function handleDatabaseUpdate(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const body = await readJson(request);
    if (Object.hasOwn(body, 'tls') && typeof body.tls !== 'boolean') throw new InputError('TLS must be true or false.');
    const settings = Object.fromEntries(
      ['name', 'provider', 'host', 'port', 'database', 'username', 'tls', 'password']
        .filter((key) => Object.hasOwn(body, key))
        .map((key) => [key, body[key]])
    );
    const editsSettings = Object.keys(settings).length > 0;
    const editsAccess = Object.hasOwn(body, 'organizationId');
    if (!editsSettings && !editsAccess) throw new InputError('No database connection changes were supplied.');
    let updated;
    await store.update((state) => {
      const target = state.databaseConnections.find((item) => item.id === id);
      if (!target) throw new NotFoundError('Database connection was not found.');
      const organizationId = editsAccess ? validateOrganizationId(body.organizationId) : target.organizationId;
      const organization = editsAccess && organizationId ? state.organizations.find((item) => item.id === organizationId) : null;
      if (editsAccess && organizationId && !organization) throw new InputError('Organization was not found.');
      if (editsSettings) {
        const { password, ...connection } = validateDatabaseConnectionInput({
          ...publicDatabaseConnection(target),
          ...settings,
          organizationId
        });
        if (state.databaseConnections.some((item) => item.id !== id && item.name === connection.name)) {
          throw new InputError('A database connection with this name already exists.');
        }
        if (password && !vault) throw new InputError('Credential vault is not configured. Set HOSTMGR_SECRET_KEY before saving database connectors.');
        if (target.host !== connection.host || target.port !== connection.port) {
          target.lastCheckedAt = null;
          target.lastStatus = null;
        }
        Object.assign(target, connection);
        if (Object.hasOwn(settings, 'password')) target.encryptedSecret = password ? vault.encrypt(password) : null;
        appendAudit(state, { action: 'database.update', outcome: 'success', actor: 'owner', target: target.name, organizationId: organizationId ?? undefined, detail: `${target.provider} connector updated` });
      }
      if (editsAccess) {
        target.organizationId = organizationId;
        appendAudit(state, { action: 'database.access', outcome: 'success', actor: 'owner', target: target.name, organizationId: organizationId ?? undefined, detail: organization ? `Connection shared with organization ${organization.name}` : 'Connection limited to Masters' });
      }
      target.updatedAt = new Date().toISOString();
      updated = target;
    });
    return sendJson(response, 200, { ok: true, connection: describeDatabaseConnection(store.snapshot(), updated) });
  }

  // Tells the console, before anything runs, whether a statement reads or
  // writes and whether this account may run it.
  async function handleDatabaseClassify(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const state = store.snapshot();
    const connection = state.databaseConnections.find((item) => item.id === id);
    if (!connection) throw new NotFoundError('Database connection was not found.');
    const body = await readJson(request);
    const access = databaseAccess(state, requestContext.getStore()?.user, connection);
    const verdict = classifyStatement(connection.provider, typeof body.statement === 'string' ? body.statement.slice(0, 20_000) : '');
    const allowed = verdict.kind === 'read' ? access.read : verdict.kind === 'write' ? access.write : false;
    return sendJson(response, 200, { ok: true, ...verdict, allowed, access });
  }

  async function handleDatabaseCheck(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const connection = store.snapshot().databaseConnections.find((item) => item.id === id);
    if (!connection) throw new NotFoundError('Database connection was not found.');
    const secret = connection.encryptedSecret && vault ? vault.decrypt(connection.encryptedSecret) : '';
    try {
      const result = await probeDatabaseConnection(connection, secret);
      await store.update((state) => {
        const target = state.databaseConnections.find((item) => item.id === id);
        if (!target || target.host !== connection.host || target.port !== connection.port) return;
        target.lastCheckedAt = new Date().toISOString();
        target.lastStatus = 'reachable';
      });
      return sendJson(response, 200, { ok: true, result });
    } catch (error) {
      await store.update((state) => {
        const target = state.databaseConnections.find((item) => item.id === id);
        if (!target || target.host !== connection.host || target.port !== connection.port) return;
        target.lastCheckedAt = new Date().toISOString();
        target.lastStatus = 'unreachable';
      });
      if (error instanceof InputError) throw error;
      throw new InputError(error.message || 'Database probe failed.');
    }
  }

  async function handleDatabaseQuery(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const connection = store.snapshot().databaseConnections.find((item) => item.id === id);
    if (!connection) throw new NotFoundError('Database connection was not found.');
    const body = await readJson(request);
    const verdict = classifyStatement(connection.provider, body.statement);
    const write = verdict.kind !== 'read';
    // The query text can contain secrets, so the audit trail records only metadata.
    const audit = (outcome, detail) => store.update((state) => appendAudit(state, { action: write ? 'database.write' : 'database.query', outcome, actor: 'owner', target: connection.name, organizationId: connection.organizationId ?? undefined, detail }));
    // Checked against the account as it is now, not as it was at sign-in.
    const access = databaseAccess(store.snapshot(), requestContext.getStore()?.user, connection);
    if (!access.read) throw new NotFoundError('Database connection was not found.');
    if (verdict.kind === 'write' && !access.write) {
      await audit('denied', `${connection.provider} write command (${verdict.keyword}) refused: account has read-only access`);
      throw new AccessError('Your access to this database is read-only. This statement changes data.');
    }
    const secret = connection.encryptedSecret && vault ? vault.decrypt(connection.encryptedSecret) : '';
    let result;
    try {
      result = await databaseQuery({ connection, secret, statement: body.statement, allowWrite: access.write && body.allowWrite === true });
    } catch (error) {
      if (error instanceof InputError) throw error;
      const message = String(error?.message || 'Database query failed.').slice(0, 300);
      await audit('failed', `${connection.provider} ${write ? 'write command' : 'read query'} failed`);
      throw new InputError(message);
    }
    await audit('success', `${connection.provider} ${write ? 'write command' : 'read query'} returned ${result.rowCount} row(s) in ${result.durationMs} ms`);
    return sendJson(response, 200, { ok: true, mode: write ? 'write' : 'read', result });
  }

  async function handleDatabaseDelete(request, response, id) {
    if (!requireSession(request, response, true)) return;
    await store.update((state) => {
      const target = state.databaseConnections.find((item) => item.id === id);
      if (!target) throw new NotFoundError('Database connection was not found.');
      state.databaseConnections = state.databaseConnections.filter((item) => item.id !== id);
      appendAudit(state, { action: 'database.delete', outcome: 'success', actor: 'owner', target: target.name, detail: 'Database connector removed' });
    });
    return sendJson(response, 200, { ok: true });
  }

  async function handleInstall(request, response, tool) {
    const session = requireSession(request, response, true);
    if (!session) return;
    validateTool(tool);
    if (TOOLS[tool].installable === false) throw new InputError(`${TOOLS[tool].label} is installed by the Strckro installer. Re-run the installer or update the Portal.`);
    const body = await readJson(request);
    if (body.confirm !== true) throw new InputError('Explicit confirmation is required.');
    if (tool === 'mail') mail.requireMailOptIn();
    const result = mode === 'demo' ? demoInstall(tool) : await hostInstall(tool);
    await store.update((state) => {
      const item = state.tools[tool];
      item.status = 'Installed';
      item.version = result.version;
      item.simulated = mode === 'demo';
      item.updatedAt = new Date().toISOString();
      appendAudit(state, { action: 'tool.install', outcome: 'success', actor: 'owner', target: tool, detail: result.detail });
    });
    return sendJson(response, 200, { ok: true, tool: store.snapshot().tools[tool], result });
  }

  async function handleManualToolVerify(request, response, tool) {
    const session = requireSession(request, response, true);
    if (!session) return;
    validateTool(tool);
    const body = await readJson(request);
    if (body.confirm !== true) throw new InputError('Explicit confirmation is required.');
    if (mode !== 'host') throw new InputError('Manual SSH certification is available only on a real host installation.');
    const [observed] = await toolProbe([store.snapshot().tools[tool]]);
    if (observed?.status !== 'Installed') {
      if (tool === 'pnpm') throw new InputError('Portal could not verify pnpm at /usr/local/bin/pnpm. Install it from Setup or over SSH before deploying a pnpm project.');
      throw new InputError(`Portal could not verify ${TOOLS[tool].label}. Install it over SSH first: sudo apt-get update && sudo apt-get install -y --no-install-recommends ${TOOLS[tool].package}`);
    }
    await store.update((state) => {
      const item = state.tools[tool];
      item.status = 'Installed';
      item.version = observed.version ?? 'Installed';
      item.simulated = false;
      item.updatedAt = new Date().toISOString();
      appendAudit(state, { action: 'tool.manual_verify', outcome: 'success', actor: 'owner', target: tool, detail: `Verified SSH/manual installation: ${observed.version ?? TOOLS[tool].package}` });
    });
    return sendJson(response, 200, { ok: true, tool: store.snapshot().tools[tool], result: { version: observed.version ?? 'Installed', detail: `Verified existing host installation: ${tool}` } });
  }

  async function hostInstall(tool) {
    const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    if (!socketPath) throw new InputError('Host installer is not configured. Re-run the Strckro installer.');
    const result = await callHostHelper(socketPath, { operation: 'install-tool', tool });
    if (!result.ok) throw new InputError(result.error || 'Privileged helper rejected the operation.');
    return { version: result.version ?? 'Installed', detail: `Installed through allowlisted helper: ${tool}` };
  }

  await projects.recoverDeploymentQueue();
  return {
    server,
    store,
    mailStore: mail.mailStore,
    close: () => new Promise((resolve, reject) => {
      closing = true;
      if (metricsTimer) {
        clearInterval(metricsTimer);
        metricsTimer = null;
      }
      if (autoSyncTimer) {
        clearInterval(autoSyncTimer);
        autoSyncTimer = null;
      }
      auth.close();
      server.close((error) => error ? reject(error) : resolve());
    })
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await createApplication();
  const port = Number(process.env.PORT ?? 3000);
  const bindAddress = process.env.HOSTMGR_BIND_ADDRESS ?? '0.0.0.0';
  const mode = process.env.HOSTMGR_MODE ?? 'demo';
  app.server.listen(port, bindAddress, () => {
    console.log(`Modern Host Manager listening on http://127.0.0.1:${port} (${mode})`);
  });
}
