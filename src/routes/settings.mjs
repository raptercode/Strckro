import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendAudit, validateNotificationHook, InputError } from '../core.mjs';
import { initialDeployment } from '../native-project.mjs';
import { softwareUpdateStatus, updateConfiguration } from '../../scripts/software-update.mjs';
import { METRIC_INTERVAL_MS, METRIC_RANGE_DAYS, METRIC_RETENTION_DAYS, collectHostMetrics, publicCurrentMetrics, publicMetricSample, validateMetricRangeDays } from '../metrics.mjs';
import { canAccess, resolveProjectOrganization } from '../access.mjs';
import { requestContext } from '../request-context.mjs';
import { findProject } from '../project-view.mjs';
import { NotFoundError, readJson, sendJson, constantEqual } from '../http.mjs';
import { doctorReport } from '../host-tools.mjs';

const MONITOR_TOKEN_PREFIX = 'dpm_';

export function createSettingsRoutes({ options, webhookAllowPrivate, mode, store, toolProbe, vault, requireSession, withHostLease, softwareVersion }) {
  const softwareUpdateConfig = updateConfiguration(options.updateConfig ?? process.env);
  const softwareUpdateFetcher = options.updateFetcher ?? fetch;
  function visibleIntegration(integration) {
    const state = store.snapshot();
    const user = requestContext.getStore()?.user;
    const organizationId = resolveProjectOrganization(state, state.projects.find((project) => project.slug === integration.projectSlug))?.id;
    return user?.role === 'master' || (canAccess(state, user, organizationId, 'webhooks.manage') && canAccess(state, user, organizationId, 'project.view'));
  }

  async function handleMetrics(request, response, url) {
    const rangeDays = validateMetricRangeDays(url.searchParams.get('range') ?? '1');
    const current = await collectHostMetrics();
    const since = Date.now() - rangeDays * 24 * 60 * 60 * 1000;
    const samples = store.listMetricSamples(since).map(publicMetricSample);
    const currentPublic = publicMetricSample(current);
    const lastAt = samples.length ? Date.parse(samples[samples.length - 1].at) : 0;
    if (!samples.length || Date.now() - lastAt > 10_000) samples.push(currentPublic);
    return sendJson(response, 200, {
      rangeDays,
      ranges: METRIC_RANGE_DAYS,
      intervalMinutes: Math.round(METRIC_INTERVAL_MS / 60000),
      retentionDays: METRIC_RETENTION_DAYS,
      updatedAt: new Date().toISOString(),
      current: publicCurrentMetrics(current),
      samples
    });
  }

  async function handleMonitorTokenCreate(request, response) {
    if (!requireSession(request, response, true)) return;
    const input = await readJson(request);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const projectSlug = typeof input.projectSlug === 'string' ? input.projectSlug : '';
    if (!/^[a-z][a-z0-9-]{0,79}$/.test(name)) throw new InputError('Monitor token name must use lowercase letters, digits, and hyphens.');
    if (!findProject(store.snapshot(), projectSlug)) throw new InputError('Project was not found.');
    const token = `${MONITOR_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const created = { id: randomUUID(), name, projectSlug, tokenHash: monitorTokenHash(token), createdAt: new Date().toISOString(), lastUsedAt: null, revokedAt: null };
    await store.update((state) => {
      state.monitorTokens ??= [];
      if (state.monitorTokens.some((item) => item.name === name)) throw new InputError('A monitor token with this name already exists.');
      state.monitorTokens.push(created);
      appendAudit(state, { action: 'monitor_token.create', outcome: 'success', actor: 'owner', target: projectSlug, detail: 'Project-scoped monitoring token created without storing its raw value' });
    });
    return sendJson(response, 201, { ok: true, token, monitorToken: publicMonitorToken(created) });
  }

  async function handleMonitorTokenDelete(request, response, id) {
    if (!requireSession(request, response, true)) return;
    let removed;
    await store.update((state) => {
      const token = (state.monitorTokens ?? []).find((item) => item.id === id && !item.revokedAt);
      if (!token) throw new NotFoundError('Monitor token was not found.');
      token.revokedAt = new Date().toISOString();
      removed = token;
      appendAudit(state, { action: 'monitor_token.revoke', outcome: 'success', actor: 'owner', target: token.projectSlug, detail: 'Project-scoped monitoring token revoked' });
    });
    return sendJson(response, 200, { ok: true, monitorToken: publicMonitorToken(removed) });
  }

  async function handleMonitorDeployment(request, response, slug) {
    const authorization = request.headers.authorization ?? '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
    if (!token.startsWith(MONITOR_TOKEN_PREFIX) || token.length > 200) return sendJson(response, 401, { error: 'Valid monitor token required.' });
    // A guessed token must cost nothing: only a matching token earns a copy of the state.
    const digest = monitorTokenHash(token);
    const matching = store.read((live) => (live.monitorTokens ?? []).find((item) => !item.revokedAt && item.projectSlug === slug && constantEqual(item.tokenHash, digest)));
    if (!matching) return sendJson(response, 403, { error: 'Monitor token is not authorized for this project.' });
    const state = store.snapshot();
    const project = findProject(state, slug);
    await store.update((next) => {
      const stored = (next.monitorTokens ?? []).find((item) => item.id === matching.id);
      if (stored) stored.lastUsedAt = new Date().toISOString();
    });
    return sendJson(response, 200, { project: publicMonitorProject(project), jobs: state.jobs.filter((item) => item.projectSlug === slug).slice(-25).reverse().map(publicMonitorJob) });
  }

  async function handleNotificationHookCreate(request, response) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured.');
    const hook = validateNotificationHook(await readJson(request), { allowPrivate: webhookAllowPrivate });
    const snapshot = store.snapshot();
    if (hook.projectSlug && !snapshot.projects.some((project) => project.slug === hook.projectSlug)) throw new InputError('Selected project was not found.');
    const created = {
      id: randomUUID(), name: hook.name, provider: hook.provider, projectSlug: hook.projectSlug,
      events: hook.events, encryptedEndpoint: vault.encrypt(hook.endpoint), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastDelivery: null
    };
    await store.update((state) => {
      state.notificationHooks ??= [];
      if (state.notificationHooks.some((item) => item.name === created.name)) throw new InputError('A notification hook with this name already exists.');
      state.notificationHooks.push(created);
      appendAudit(state, { action: 'notification_hook.create', outcome: 'success', actor: 'owner', target: created.projectSlug ?? 'all-projects', detail: `${created.provider} notification hook saved without exposing its webhook URL.` });
    });
    return sendJson(response, 201, { ok: true, hook: publicNotificationHook(created) });
  }

  async function handleNotificationHookDelete(request, response, id) {
    if (!requireSession(request, response, true)) return;
    const hook = (store.snapshot().notificationHooks ?? []).find((item) => item.id === id);
    if (!hook) throw new NotFoundError('Notification hook was not found.');
    await store.update((state) => {
      state.notificationHooks = (state.notificationHooks ?? []).filter((item) => item.id !== id);
      appendAudit(state, { action: 'notification_hook.delete', outcome: 'success', actor: 'owner', target: hook.projectSlug ?? 'all-projects', detail: 'Notification hook deleted.' });
    });
    return sendJson(response, 200, { ok: true });
  }

  async function monitor(request, response, url) {
    const monitorDeploymentMatch = url.pathname.match(/^\/api\/monitor\/v1\/projects\/([a-z][a-z0-9-]{0,62})\/deployments$/);
    // Monitor reads persist lastUsedAt, so they must exclude installer state
    // snapshots just like other host mutations despite their GET method.
    if (request.method === 'GET' && monitorDeploymentMatch) return await withHostLease(() => handleMonitorDeployment(request, response, monitorDeploymentMatch[1]));
    return false;
  }
  async function request(request, response, url) {
    if (request.method === 'GET' && url.pathname === '/api/doctor') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, await doctorReport(store.snapshot(), mode, toolProbe));
    }
    if (request.method === 'GET' && url.pathname === '/api/metrics') {
      if (!requireSession(request, response)) return;
      return await handleMetrics(request, response, url);
    }
    if (request.method === 'GET' && url.pathname === '/api/audit') {
      if (!requireSession(request, response)) return;
      const state = store.snapshot();
      const user = requestContext.getStore().user;
      return sendJson(response, 200, { events: state.audit.filter((event) => {
        if (user.role === 'master') return true;
        const organizationId = event.organizationId ?? resolveProjectOrganization(state, state.projects.find((project) => project.slug === event.target))?.id;
        return canAccess(state, user, organizationId, 'audit.read') && canAccess(state, user, organizationId, 'project.view');
      }) });
    }
    if (request.method === 'GET' && url.pathname === '/api/software-update') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, await softwareUpdateStatus({ config: softwareUpdateConfig, currentVersion: softwareVersion, fetcher: softwareUpdateFetcher }));
    }
    if (request.method === 'GET' && url.pathname === '/api/monitor-tokens') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, { tokens: (store.snapshot().monitorTokens ?? []).filter(visibleIntegration).map(publicMonitorToken) });
    }
    if (request.method === 'POST' && url.pathname === '/api/monitor-tokens') return await handleMonitorTokenCreate(request, response);
    const monitorTokenMatch = url.pathname.match(/^\/api\/monitor-tokens\/([a-f0-9-]{36})$/i);
    if (request.method === 'DELETE' && monitorTokenMatch) return await handleMonitorTokenDelete(request, response, monitorTokenMatch[1]);
    if (request.method === 'GET' && url.pathname === '/api/notification-hooks') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, { hooks: (store.snapshot().notificationHooks ?? []).filter(visibleIntegration).map(publicNotificationHook), vaultReady: Boolean(vault) });
    }
    if (request.method === 'POST' && url.pathname === '/api/notification-hooks') return await handleNotificationHookCreate(request, response);
    const notificationHookMatch = url.pathname.match(/^\/api\/notification-hooks\/([a-f0-9-]{36})$/i);
    if (request.method === 'DELETE' && notificationHookMatch) return await handleNotificationHookDelete(request, response, notificationHookMatch[1]);
    return false;
  }

  return { request, monitor };
}

function publicNotificationHook(hook) {
  const { encryptedEndpoint, ...safe } = hook;
  return safe;
}

function monitorTokenHash(token) {
  return createHash('sha256').update(token).digest('base64url');
}

function publicMonitorToken(token) {
  const { tokenHash, ...safe } = token;
  return safe;
}

function publicMonitorEvent(event) {
  return {
    at: event.at,
    phase: event.phase ?? null,
    status: event.status,
    message: typeof event.message === 'string' ? event.message.slice(0, 240) : 'Deployment event recorded.'
  };
}

function publicMonitorProject(project) {
  const deployment = project.deployment ?? initialDeployment();
  return {
    slug: project.slug,
    branch: project.branch,
    sync: { status: project.sync?.status ?? 'unknown', at: project.sync?.at ?? null, detail: project.sync?.detail ?? null },
    deployment: {
      state: deployment.state,
      activeReleaseId: deployment.activeReleaseId,
      previousReleaseId: deployment.previousReleaseId,
      updatedAt: deployment.updatedAt,
      releases: (deployment.releases ?? []).slice(0, 25).map((release) => ({
        id: release.id,
        revision: release.revision,
        status: release.status,
        createdAt: release.createdAt,
        activatedAt: release.activatedAt ?? null,
        failure: release.failure ?? null,
        health: release.health ? {
          enabled: release.health.enabled,
          path: release.health.path ?? null,
          port: release.health.port ?? null,
          timeoutMs: release.health.timeoutMs ?? null,
          checkedAt: release.health.checkedAt ?? null,
          status: release.health.status
        } : null,
        events: (release.events ?? []).map(publicMonitorEvent)
      }))
    }
  };
}

function publicMonitorJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    projectSlug: job.projectSlug,
    releaseId: job.releaseId ?? null,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    failure: job.failure ?? null,
    events: (job.events ?? []).map(publicMonitorEvent)
  };
}
