import { rm } from 'node:fs/promises';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { parseEnvironmentDocument, updateEnvironmentDocument } from '../../public/ui/environment-editor.js';
import { notificationPayload, portalOrigin as originOf } from '../notifications.mjs';
import { deliverWebhook, postWebhook } from '../webhook-delivery.mjs';
import { pythonSettings, pythonStartArgs } from '../../scripts/python-project.mjs';
import { phpSettings, phpStartArgs } from '../../scripts/php-project.mjs';
import { appendAudit, validateDomain, validateEnvironmentContent, validateEnvironmentVariables, validateGitBranchRequest, validateGitIdentity, validateProjectDomains, validateProjectRuntimeDetection, validateProjectSync, InputError } from '../core.mjs';
import { NODE_VERSIONS } from '../../scripts/node-versions.mjs';
import { readNodePackageManager } from '../../scripts/node-package-manager.mjs';
import { storageDirectory } from '../../scripts/project-storage.mjs';
import { checkDomainDns } from '../dns-check.mjs';
import { activateRelease, appendReleaseEvent, beginDeployment, beginRollback, createRelease, failRelease, initialDeployment, markReleaseHealthy, markReleasePendingActivation, projectIdentity, pruneInactiveReleases, validateNativeProject } from '../native-project.mjs';
import { callHostHelper } from '../helper-client.mjs';
import { publicEdgeResult, renderAdvancedNginx } from '../../scripts/nginx-edge.mjs';
import { canAccess, resolveProjectOrganization } from '../access.mjs';
import { AccessError } from '../access-api.mjs';
import { authorizeRequest } from '../authorization.mjs';
import { requestContext } from '../request-context.mjs';
import { deploymentFeed } from '../deployments.mjs';
import { MaintenanceLockError } from '../../scripts/maintenance-lock.mjs';
import { pruneCandidateReleases, resolveProjectPort, randomProjectPort, isTcpPortAvailable, preparePythonRelease, preparePhpRelease, prepareGoRelease, prepareNativeRelease, validateDeployProject, prepareDockerRelease, hasRuntimeLockfile, parseEnvironment, serializeEnvironment, projectRevision, projectWorkspace, repositoryDirectory, activateOnHost, probeProjectRuntime, redactBuildOutput, safeDeploymentFailure } from '../candidate-runtime.mjs';
import { cloneInSandbox, listRemoteBranches, detectProjectRuntime, safeGitBranchFailure, normalizeBranches, credentialForRepository } from '../git-source.mjs';
import { findProject, publicProject, activeDomainHosts, markDomainsActivated, githubRepositoryName, projectDeploymentProgress, publicJob, findJob, appendJobEvent } from '../project-view.mjs';
import { NotFoundError, environmentMetadata, readJson, readRawBody, sendJson } from '../http.mjs';

export function createProjectsRoutes({ tunnel, options, webhookAllowPrivate, mode, store, projectRoot, toolProbe, vault, requireSession, withHostLease, isClosing, revokeSmtpCredentialOnHost }) {
  // Public address of this portal, used for links and the logo in notifications. Null when unknown.
  const portalOrigin = options.portalOrigin ?? originOf(process.env.HOSTMGR_PORTAL_DOMAIN);
  const webhookSender = options.webhookSender ?? postWebhook;
  const sandboxClone = options.sandboxClone ?? process.env.HOSTMGR_SANDBOX_CLONE !== 'false';
  const uiDemo = mode === 'demo' && !sandboxClone;
  const domainDnsCheck = options.domainDnsCheck ?? checkDomainDns;
  const projectDomainHelper = options.projectDomainHelper ?? callHostHelper;
  const domainMutations = new Set();
  const projectRestarts = new Set();
  const projectRestartHelper = options.projectRestartHelper ?? callHostHelper;
  const projectStorageHelper = options.projectStorageHelper ?? callHostHelper;
  // Counting a folder is real work on the host: simultaneous and repeated reads share one answer.
  const projectStorageReads = new Map();
  const PROJECT_STORAGE_READ_TTL_MS = 5_000;
  const branchFetcher = options.branchFetcher ?? listRemoteBranches;
  const portAvailability = options.portAvailability ?? isTcpPortAvailable;
  const portRandom = options.portRandom ?? randomProjectPort;
  const projectRuntimeProbe = options.projectRuntimeProbe ?? probeProjectRuntime;
  const projectSyncer = options.projectSyncer ?? cloneInSandbox;
  const shouldSyncProjectSource = options.projectSyncer !== undefined || (mode === 'demo' && sandboxClone) || mode === 'host';
  const projectRuntimeDetector = options.projectRuntimeDetector ?? detectProjectRuntime;
  let deploymentQueueDraining = false;
  const autoSyncRunning = new Set();
  const autoSyncPending = new Map();
  async function handleGitConfig(request, response) {
    if (!requireSession(request, response, true)) return;
    const identity = validateGitIdentity(await readJson(request));
    await store.update((state) => {
      state.git.identity = identity;
      appendAudit(state, { action: 'git.configure_identity', outcome: 'success', actor: 'owner', target: identity.email, detail: 'Git author identity configured' });
    });
    return sendJson(response, 200, { ok: true, identity });
  }

  async function handleProjectSync(request, response) {
    if (!requireSession(request, response, true)) return;
    const body = await readJson(request);
    let project = validateProjectSync(body);
    const state = store.snapshot();
    const storedProject = state.projects.find((item) => item.slug === project.slug) ?? null;
    if (storedProject?.deployment?.releases?.length && (storedProject.serviceType ?? 'web') !== (project.serviceType ?? 'web')) throw new InputError('Service type cannot change after a release exists. Create a separate project for this service type.');
    if (storedProject?.serviceType === 'worker' && storedProject.deployment?.releases?.length && storedProject.runtime !== project.runtime) throw new InputError('Worker runtime cannot change after a release exists. Create a separate project for this runtime.');
    const selectedOrganization = body.organizationId ? state.organizations.find((item) => item.id === body.organizationId) : state.organizations.find((item) => item.name === project.organization);
    if (body.organizationId && !selectedOrganization) throw new InputError('Organization was not found.');
    project.organizationId = selectedOrganization?.id ?? null;
    if (selectedOrganization) project.organization = selectedOrganization.name;
    project = { ...project, port: await resolveProjectPort(project, storedProject, state.projects, portAvailability, portRandom) };
    const gitTool = mode === 'host' ? (await toolProbe([state.tools.git]))[0] : state.tools.git;
    if (gitTool.status !== 'Installed') throw new InputError('Install Git before syncing a project.');
    if (project.runtime === 'docker-compose') {
      const dockerTool = mode === 'host' ? (await toolProbe([state.tools.docker]))[0] : state.tools.docker;
      if (dockerTool.status !== 'Installed') throw new InputError('Install Docker Engine + Compose before syncing a Docker Compose project.');
    }
    if (!state.git.identity) throw new InputError('Configure Git identity before syncing a project.');
    const credential = project.credentialId ? credentialForRepository(store.snapshot(), project.credentialId, project.repository, project.organizationId) : null;
    const previousRevision = storedProject?.sync?.revision ?? null;
    const sync = shouldSyncProjectSource
      ? await projectSyncer(project, credential, vault, projectRoot)
      : { status: uiDemo ? 'synced' : 'queued', at: new Date().toISOString(), revision: uiDemo ? `demo-${randomBytes(6).toString('hex')}` : null, detail: uiDemo ? 'Simulated repository sync for local UI demo.' : 'Project sync queued for the host deployment service.' };
    const syncFailed = sync.status === 'failed';
    await store.update((next) => {
      authorizeRequest({ state: next, user: requestContext.getStore().user, path: '/api/projects/sync', method: 'POST', body });
      // A credential may have been changed or deleted while Git was in flight.
      if (project.credentialId) credentialForRepository(next, project.credentialId, project.repository, project.organizationId);
      if (!project.organizationId) {
        let organization = next.organizations.find((item) => item.name === project.organization);
        if (!organization) { organization = { id: randomUUID(), name: project.organization, createdAt: new Date().toISOString() }; next.organizations.push(organization); }
        project.organizationId = organization.id;
      }
      const index = next.projects.findIndex((item) => item.slug === project.slug);
      const stored = index >= 0 ? next.projects[index] : null;
      // Sync configuration changes must not erase a release history or the
      // encrypted environment already associated with this project.
      const record = syncFailed && stored
        ? { ...stored, sync }
        : { ...stored, ...project, sync, deployment: stored?.deployment ?? initialDeployment() };
      if (index >= 0) next.projects[index] = record;
      else next.projects.push(record);
      appendAudit(next, { action: 'project.sync_configure', outcome: syncFailed ? 'failure' : 'success', actor: 'owner', target: project.slug, detail: syncFailed ? 'Repository sync failed without changing an active release' : `${project.protocol.toUpperCase()} project sync configured` });
    });
    let autoDeploy = null;
    const cliToken = store.snapshot().cliTokens?.find(item => item.id === requestContext.getStore().cliTokenId);
    if (!syncFailed && (!cliToken || cliToken.scopes.includes('deploy.start')) && storedProject?.autoSync?.mode !== 'actions' && canAccess(store.snapshot(), requestContext.getStore().user, project.organizationId, 'deploy.start')) {
      const current = store.snapshot().projects.find((item) => item.slug === project.slug);
      const currentRevision = current?.sync?.revision ?? null;
      const latestRelease = current?.deployment?.releases?.[0];
      const activeRelease = current?.deployment?.releases?.find(release => release.id === current.deployment.activeReleaseId);
      // An explicit Sync latest is also a retry after a failed deployment.
      // Background polling still waits for a new commit to avoid retry loops.
      const retryFailed = latestRelease?.status === 'failed' && latestRelease.revision === currentRevision;
      const activeIsBehind = activeRelease?.revision !== currentRevision;
      if (currentRevision && (currentRevision !== previousRevision || (body.retryDeployment === true && (retryFailed || activeIsBehind)))) autoDeploy = await queueAutoDeployIfEnabled(project.slug, currentRevision);
    }
    const saved = publicProject(store.snapshot().projects.find((item) => item.slug === project.slug));
    return sendJson(response, syncFailed ? 422 : 200, { ok: !syncFailed, project: saved, error: syncFailed ? sync.detail : undefined, activation: autoDeploy?.activation, job: autoDeploy?.job });
  }

  async function handleProjectAutoSync(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    const enabled = (await readJson(request)).enabled;
    if (typeof enabled !== 'boolean') throw new InputError('Auto sync enabled must be true or false.');
    findProject(store.snapshot(), slug);
    await store.update((state) => {
      const target = findProject(state, slug);
      target.autoSync = {
        ...target.autoSync,
        enabled,
        mode: 'poll',
        provider: 'poll',
        configuredAt: enabled ? new Date().toISOString() : null,
        lastCheckedAt: target.autoSync?.lastCheckedAt ?? null,
        lastResult: { status: enabled ? 'enabled' : 'disabled', at: new Date().toISOString(), detail: enabled ? 'Portal will check this branch every 5 minutes.' : 'Portal will continue checking for new commits but will not deploy them automatically.' }
      };
      appendAudit(state, { action: 'project.auto_sync_configure', outcome: 'success', actor: 'owner', target: slug, detail: enabled ? 'Five-minute source polling and automatic redeploy enabled.' : 'Automatic redeploy disabled; five-minute source polling remains enabled.' });
    });
    return sendJson(response, 200, { ok: true, project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
  }

  async function handleGithubWebhookConfig(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured.');
    const action = (await readJson(request)).action;
    if (!['rotate', 'disable'].includes(action)) throw new InputError('Webhook action is invalid.');
    if (action === 'rotate' && !githubRepositoryName(findProject(store.snapshot(), slug).repository)) throw new InputError('GitHub webhook requires a github.com repository.');
    const secret = action === 'rotate' ? randomBytes(32).toString('hex') : null;
    await store.update((state) => {
      const project = findProject(state, slug);
      project.autoSync ??= { enabled: false, provider: 'poll', configuredAt: null, lastCheckedAt: null, lastResult: null };
      if (action === 'rotate') {
        project.autoSync.encryptedSecret = vault.encrypt(secret);
        project.autoSync.enabled = true;
        project.autoSync.mode = 'github';
        project.autoSync.configuredAt ??= new Date().toISOString();
      }
      else {
        delete project.autoSync.encryptedSecret;
        if (project.autoSync.mode === 'github') project.autoSync.mode = 'poll';
      }
      appendAudit(state, { action: 'project.github_webhook', outcome: 'success', actor: 'owner', target: slug, detail: action === 'rotate' ? 'GitHub webhook secret created or rotated.' : 'GitHub webhook disabled.' });
    });
    return sendJson(response, 200, { ok: true, secret, project: publicProject(findProject(store.snapshot(), slug)) });
  }

  async function handleGithubPush(request, response, slug) {
    // Reachable without a credential: look the project up without cloning the whole state.
    const project = store.read((state) => state.projects.find((item) => item.slug === slug));
    // Unknown projects and unconfigured hooks share the same response.
    if (!project?.autoSync?.encryptedSecret || !vault) return sendJson(response, 404, { error: 'Webhook not found.' });
    const body = await readRawBody(request, 1024 * 1024);
    const signature = request.headers['x-hub-signature-256'];
    const expected = `sha256=${createHmac('sha256', vault.decrypt(project.autoSync.encryptedSecret)).update(body).digest('hex')}`;
    if (typeof signature !== 'string' || !/^(sha256=)[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      return sendJson(response, 401, { error: 'Invalid webhook signature.' });
    }
    if (request.headers['x-github-event'] !== 'push') return sendJson(response, 202, { accepted: false, reason: 'event_ignored' });
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); }
    catch { throw new InputError('Invalid JSON body.'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new InputError('Invalid webhook payload.');
    if (payload.ref !== `refs/heads/${project.branch}` || payload.deleted === true || githubRepositoryName(project.repository) !== (typeof payload.repository?.full_name === 'string' ? payload.repository.full_name.toLowerCase() : null)) {
      return sendJson(response, 202, { accepted: false, reason: 'source_ignored' });
    }
    if (!project.autoSync.enabled || project.autoSync.mode !== 'github') return sendJson(response, 202, { accepted: false, reason: 'auto_deploy_disabled' });
    // Always fetch the configured branch; a delivery can arrive late or out of order.
    setImmediate(() => { void pollProjectSource(slug, 'github'); });
    return sendJson(response, 202, { accepted: true });
  }

  async function handleActionsHookConfig(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured.');
    const action = (await readJson(request)).action;
    if (!['rotate', 'disable'].includes(action)) throw new InputError('Actions hook action is invalid.');
    const secret = action === 'rotate' ? randomBytes(32).toString('hex') : null;
    await store.update((state) => {
      const project = findProject(state, slug);
      project.autoSync ??= { enabled: false, provider: 'poll', configuredAt: null, lastCheckedAt: null, lastResult: null };
      if (action === 'rotate') {
        project.autoSync.encryptedActionsSecret = vault.encrypt(secret);
        project.autoSync.enabled = true;
        project.autoSync.mode = 'actions';
        project.autoSync.configuredAt ??= new Date().toISOString();
      } else {
        delete project.autoSync.encryptedActionsSecret;
        if (project.autoSync.mode === 'actions') project.autoSync.enabled = false;
      }
      appendAudit(state, { action: 'project.actions_hook', outcome: 'success', actor: 'owner', target: slug, detail: action === 'rotate' ? 'Actions hook secret created or rotated.' : 'Actions hook disabled.' });
    });
    return sendJson(response, 200, { ok: true, secret, project: publicProject(findProject(store.snapshot(), slug)) });
  }

  async function handleActionsHook(request, response, slug) {
    const project = store.read((state) => state.projects.find((item) => item.slug === slug));
    if (!project?.autoSync?.encryptedActionsSecret || !vault) return sendJson(response, 404, { error: 'Hook not found.' });
    const authorization = request.headers.authorization;
    const token = typeof authorization === 'string' && /^Bearer ([a-f0-9]{64})$/.exec(authorization)?.[1];
    const expected = vault.decrypt(project.autoSync.encryptedActionsSecret);
    if (!token || !timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return sendJson(response, 401, { error: 'Invalid hook token.' });
    await readRawBody(request, 1024);
    if (!project.autoSync.enabled || project.autoSync.mode !== 'actions') return sendJson(response, 202, { accepted: false, reason: 'auto_deploy_disabled' });
    setImmediate(() => { void pollProjectSource(slug, 'actions'); });
    return sendJson(response, 202, { accepted: true });
  }

  async function queueAutoDeployIfEnabled(slug, revision) {
    if (projectRestarts.has(slug)) throw new InputError('โปรเจคกำลัง Restart รอให้เสร็จแล้วกด Sync latest อีกครั้ง');
    const project = store.snapshot().projects.find((item) => item.slug === slug);
    if (!project?.autoSync?.enabled || project.sync?.status !== 'synced') return null;
    if (project.service?.enabled === false) {
      await recordAutoSyncResult(slug, 'blocked', 'Project is turned off. Turn it on before automatic deploy can run.');
      return { activation: 'blocked', job: null };
    }
    if (project.serviceType !== 'worker' && !project.environment?.keys?.length) {
      await recordAutoSyncResult(slug, 'blocked', 'Save at least one environment variable before automatic deploy can run.');
      return { activation: 'blocked', job: null };
    }
    const deployProject = validateDeployProject(project);
    if (uiDemo && project.serviceType !== 'worker') {
      const release = createRelease(deployProject, revision || project.sync?.revision || 'demo-simulated-revision');
      await store.update((state) => {
        const target = findProject(state, slug);
        let deployment = beginDeployment(target.deployment, release);
        deployment = markReleaseHealthy(deployment, release.id);
        target.deployment = activateRelease(deployment, release.id);
        target.autoSync.lastResult = { status: 'deployed', at: new Date().toISOString(), detail: `Simulated auto deployment of ${release.id}.` };
        appendAudit(state, { action: 'project.auto_deploy', outcome: 'success', actor: 'system', target: slug, detail: `Simulated activation of ${release.id} after source sync.` });
      });
      return { activation: 'complete', job: null };
    }
    const release = createRelease(deployProject, await projectRevision(project, projectRoot));
    const job = { id: randomUUID(), kind: 'deploy', projectSlug: slug, releaseId: release.id, status: 'queued', createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, events: [{ at: new Date().toISOString(), status: 'queued', message: 'Deployment is queued after Git sync.' }], failure: null, failureLog: null };
    let queued = false;
    await store.update((state) => {
      const target = findProject(state, slug);
      if (state.jobs.some((item) => item.projectSlug === slug && ['queued', 'running'].includes(item.status))) {
        target.autoSync.lastResult = { status: 'coalesced', at: new Date().toISOString(), detail: 'A deployment was already queued while the source was syncing.' };
        return;
      }
      target.deployment = beginDeployment(target.deployment, release);
      target.autoSync.lastResult = { status: 'queued', at: new Date().toISOString(), detail: `Queued auto deployment ${release.id}.` };
      state.jobs = [...state.jobs, job].slice(-100);
      queued = true;
      appendAudit(state, { action: 'project.auto_deploy', outcome: 'queued', actor: 'system', target: slug, detail: `Queued candidate release ${release.id} after source sync.` });
    });
    if (queued) scheduleDeploymentQueue();
    return queued ? { activation: 'queued', job: publicJob(job) } : { activation: 'coalesced', job: null };
  }

  async function pollProjectSources() {
    for (const project of store.snapshot().projects) await pollProjectSource(project.slug);
  }

  async function pollProjectSource(slug, trigger = 'poll') {
    if (isClosing()) return;
    try { return await withHostLease(() => executeProjectSourcePoll(slug, trigger)); }
    catch (error) { if (!(error instanceof MaintenanceLockError)) throw error; }
  }

  async function executeProjectSourcePoll(slug, trigger = 'poll') {
    if (projectRestarts.has(slug)) { rememberPendingSourceCheck(slug, trigger); return; }
    if (autoSyncRunning.has(slug)) {
      rememberPendingSourceCheck(slug, trigger);
      return;
    }
    autoSyncRunning.add(slug);
    try {
      const snapshot = store.snapshot();
      const project = snapshot.projects.find((item) => item.slug === slug);
      if (!project) return;
      if (snapshot.jobs.some((job) => job.projectSlug === slug && ['queued', 'running'].includes(job.status))) {
        rememberPendingSourceCheck(slug, trigger);
        return;
      }
      const credential = project.credentialId ? credentialForRepository(snapshot, project.credentialId, project.repository, project.organizationId) : null;
      const sync = shouldSyncProjectSource
        ? await projectSyncer(project, credential, vault, projectRoot)
        : { status: 'synced', at: new Date().toISOString(), revision: project.sync?.revision ?? null, detail: 'Simulated five-minute source check.' };
      const hasNewCommit = sync.status === 'synced' && Boolean(sync.revision) && sync.revision !== project.sync?.revision;
      await store.update((state) => {
        const target = findProject(state, slug);
        target.sync = sync;
        target.autoSync ??= { enabled: false, provider: 'poll', configuredAt: null, lastCheckedAt: null, lastResult: null };
        target.autoSync.lastCheckedAt = sync.at;
        target.autoSync.lastResult = { status: sync.status !== 'synced' ? 'failed' : (hasNewCommit ? 'new_commit' : 'unchanged'), at: sync.at, detail: sync.detail };
        appendAudit(state, { action: 'project.source_poll', outcome: sync.status === 'synced' ? 'success' : 'failure', actor: 'system', target: slug, detail: sync.status !== 'synced' ? sync.detail : (hasNewCommit ? `New commit ${sync.revision} found.` : 'No new commit found.') });
      });
      const latestRelease = project.deployment?.releases?.[0];
      const hookNeedsRelease = trigger !== 'poll' && sync.status === 'synced' && Boolean(sync.revision)
        && (latestRelease?.revision !== sync.revision || latestRelease.status === 'failed');
      const currentMode = store.snapshot().projects.find((item) => item.slug === slug)?.autoSync?.mode;
      if (trigger === 'poll' && currentMode === 'actions') return;
      if (trigger === 'github' && currentMode !== 'github') return;
      if (trigger === 'actions' && currentMode !== 'actions') return;
      if (!hasNewCommit && !hookNeedsRelease) return;
      await queueAutoDeployIfEnabled(slug, sync.revision);
    } catch (error) {
      await recordAutoSyncResult(slug, 'failed', safeDeploymentFailure(error));
    } finally {
      autoSyncRunning.delete(slug);
      const pendingTrigger = autoSyncPending.get(slug);
      if (pendingTrigger && !projectRestarts.has(slug) && !store.snapshot().jobs.some((job) => job.projectSlug === slug && ['queued', 'running'].includes(job.status))) {
        autoSyncPending.delete(slug);
        setImmediate(() => { void pollProjectSource(slug, pendingTrigger); });
      }
    }
  }

  function rememberPendingSourceCheck(slug, trigger) {
    const existing = autoSyncPending.get(slug);
    if (!existing || trigger !== 'poll') autoSyncPending.set(slug, trigger);
  }

  async function recordAutoSyncResult(slug, status, detail) {
    await store.update((state) => {
      const target = state.projects.find((item) => item.slug === slug);
      if (!target?.autoSync) return;
      target.autoSync.lastResult = { status, at: new Date().toISOString(), detail: String(detail).slice(0, 240) };
      appendAudit(state, { action: 'project.auto_sync', outcome: status === 'failed' ? 'failure' : 'neutral', actor: 'system', target: slug, detail: String(detail).slice(0, 240) });
    });
  }

  async function handleGitBranches(request, response) {
    if (!requireSession(request, response, true)) return;
    const query = validateGitBranchRequest(await readJson(request));
    const state = store.snapshot();
    const gitTool = mode === 'host' ? (await toolProbe([state.tools.git]))[0] : state.tools.git;
    if (gitTool.status !== 'Installed') throw new InputError('Install Git before fetching branches.');
    const credential = query.credentialId ? credentialForRepository(store.snapshot(), query.credentialId, query.repository, requestContext.getStore().organizationId) : null;
    try {
      const branches = await branchFetcher({ repository: query.repository, credential, vault, scratchRoot: projectRoot });
      return sendJson(response, 200, { branches: normalizeBranches(branches) });
    } catch (error) {
      throw new InputError(`Could not fetch branches: ${safeGitBranchFailure(error)}`);
    }
  }

  async function handleProjectRuntimeDetect(request, response) {
    if (!requireSession(request, response, true)) return;
    const query = validateProjectRuntimeDetection(await readJson(request));
    const state = store.snapshot();
    const gitTool = mode === 'host' ? (await toolProbe([state.tools.git]))[0] : state.tools.git;
    if (gitTool.status !== 'Installed') throw new InputError('Install Git before detecting a project runtime.');
    const credential = query.credentialId ? credentialForRepository(store.snapshot(), query.credentialId, query.repository, requestContext.getStore().organizationId) : null;
    try {
      const detection = await projectRuntimeDetector({ ...query, credential, vault, scratchRoot: projectRoot });
      await store.update((next) => appendAudit(next, {
        action: 'project.runtime_detect',
        outcome: detection.available ? 'success' : 'neutral',
        actor: 'owner',
        target: query.branch,
        detail: detection.recommendedRuntime ? `Detected ${detection.recommendedRuntime} from repository metadata` : 'No supported runtime metadata was detected'
      }));
      return sendJson(response, 200, { detection });
    } catch (error) {
      throw new InputError(`Could not inspect repository metadata: ${safeGitBranchFailure(error)}`);
    }
  }

  async function handleProjectDelete(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    if (domainMutations.has(slug)) throw new InputError('กรุณารอให้ Verify โดเมนเสร็จก่อนลบโปรเจค');
    const project = findProject(store.snapshot(), slug);
    if (store.snapshot().jobs.some((item) => item.projectSlug === slug && ['queued', 'running'].includes(item.status))) throw new InputError('Wait for the queued deployment to finish before deleting this project.');
    // A deleted project keeps no way to send mail through this host.
    const smtpCredential = (store.snapshot().mail?.submissionCredentials ?? []).find((item) => item.projectSlug === slug);
    if (smtpCredential) await revokeSmtpCredentialOnHost(smtpCredential);
    if (mode === 'host') {
      const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
      if (!socketPath) throw new InputError('Host project cleanup is not configured. Re-run the Strckro installer.');
      const result = await callHostHelper(socketPath, { operation: 'delete-project', slug });
      if (!result.ok) throw new InputError('Host project cleanup was rejected. The project was not deleted.');
    }
    await tunnel?.removeProject(slug);
    await rm(projectWorkspace(project, projectRoot), { recursive: true, force: true });
    await store.update((state) => {
      findProject(state, slug);
      state.projects = state.projects.filter((item) => item.slug !== slug);
      if (state.mail?.submissionCredentials) state.mail.submissionCredentials = state.mail.submissionCredentials.filter((item) => item.projectSlug !== slug);
      const removedNotificationHooks = (state.notificationHooks ?? []).filter((hook) => hook.projectSlug === slug).length;
      state.notificationHooks = (state.notificationHooks ?? []).filter((hook) => hook.projectSlug !== slug);
      appendAudit(state, { action: 'project.delete', outcome: 'success', actor: 'owner', target: slug, detail: `Removed project configuration, its managed workspace, and ${removedNotificationHooks} project webhook(s).` });
    });
    return sendJson(response, 200, { ok: true });
  }

  async function publicProjectsWithRuntimeStatus() {
    const state = store.snapshot();
    const user = requestContext.getStore().user;
    const token = state.cliTokens?.find(item => item.id === requestContext.getStore().cliTokenId);
    return Promise.all(state.projects.filter(project => !token?.projectSlug || token.projectSlug === project.slug).filter((project) => user.role === 'master' || canAccess(state, user, resolveProjectOrganization(state, project)?.id, 'project.view')).map(async (project) => ({
      ...publicProject(project),
      runtimeStatus: await projectRuntimeStatus(project),
      deploymentProgress: projectDeploymentProgress(state.jobs, project.slug)
    })));
  }

  async function projectRuntimeStatus(project) {
    if (project.service?.enabled === false) return { state: 'off', checkedAt: new Date().toISOString() };
    if (mode !== 'host' || project.deployment?.state !== 'active' || !project.deployment?.activeReleaseId) return { state: 'unknown' };
    const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    if (!socketPath) return { state: 'unknown' };
    try {
      const result = await projectRuntimeProbe({ socketPath, project });
      if (['active', 'down', 'off'].includes(result?.state)) return { state: result.state, checkedAt: new Date().toISOString() };
    } catch { /* Runtime status is advisory; it must not block the project list. */ }
    return { state: 'unknown' };
  }

  async function handleProjectRestart(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    const body = await readJson(request);
    if (body.confirm !== true) throw new InputError('ยืนยัน Restart โปรเจคก่อน');
    const snapshot = store.snapshot();
    const project = findProject(snapshot, slug);
    if (!project.deployment?.activeReleaseId) throw new InputError('Deploy ให้มี active release ก่อนจึง Restart ได้');
    if (body.releaseId !== undefined && body.releaseId !== project.deployment.activeReleaseId) throw new InputError('Active release เปลี่ยนแล้ว กรุณา Refresh ก่อน Restart');
    if (project.service?.enabled === false) throw new InputError('Project is turned off. Turn it on before restarting.');
    if (project.runtime === 'docker-compose') throw new InputError('Restart นี้รองรับแอปที่รันด้วย systemd เท่านั้น');
    if (projectRestarts.has(slug) || domainMutations.has(slug) || autoSyncRunning.has(slug) || ['deploying', 'rolling_back', 'awaiting_activation'].includes(project.deployment.state) || snapshot.jobs.some(job => job.projectSlug === slug && ['queued', 'running'].includes(job.status))) throw new InputError('โปรเจคมีงานกำลังทำอยู่ รอให้เสร็จก่อน Restart');
    const releaseId = project.deployment.activeReleaseId;
    const startedAt = new Date().toISOString();
    projectRestarts.add(slug);
    const record = async (status, detail) => store.update(state => {
      const target = findProject(state, slug);
      target.runtimeOperation = { kind: 'restart', status, releaseId, startedAt, finishedAt: status === 'running' ? null : new Date().toISOString(), detail };
      appendAudit(state, { action: 'project.restart', outcome: status === 'running' ? 'started' : status === 'succeeded' ? 'success' : 'failure', actor: 'owner', target: slug, detail });
    });
    try {
      await record('running', 'กำลัง Restart active release ด้วย ENV ที่ deploy อยู่เดิม');
      let result;
      if (uiDemo) result = { ok: true, state: 'active', releaseId };
      else {
        const socket = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
        if (!socket) throw new Error('missing helper');
        result = await projectRestartHelper(socket, { operation: 'restart-project', slug, releaseId });
      }
      if (!result.ok || result.state !== 'active' || result.releaseId !== releaseId) {
        await record('failed', 'Restart ไม่ผ่านการตรวจ process/health ตรวจ Logs ของโปรเจคก่อนลองใหม่');
        return sendJson(response, 422, { ok: false, error: 'Restart ไม่สำเร็จหรือยังไม่ผ่าน health check ตรวจ Logs ของโปรเจค', project: publicProject(findProject(store.snapshot(), slug)) });
      }
      await record('succeeded', uiDemo ? 'โหมดสาธิต: จำลอง Restart สำเร็จ' : 'Restart สำเร็จ · ใช้ release และ ENV เดิม');
      return sendJson(response, 200, { ok: true, project: publicProject(findProject(store.snapshot(), slug)) });
    } catch {
      await record('failed', 'ยังยืนยันผล Restart ไม่ได้ ตรวจสถานะและ Logs ก่อนลองใหม่');
      return sendJson(response, 422, { ok: false, error: 'ยังยืนยันผล Restart ไม่ได้ ตรวจสถานะและ Logs ก่อนลองใหม่', project: publicProject(findProject(store.snapshot(), slug)) });
    } finally {
      projectRestarts.delete(slug);
      const trigger = autoSyncPending.get(slug);
      if (trigger) { autoSyncPending.delete(slug); setImmediate(() => { void pollProjectSource(slug, trigger); }); }
    }
  }

  // Turn a project's service off or on again. Releases, ENV, storage, domains and Nginx are never touched,
  // so while it is off the project's domains stay in place and Nginx answers 502.
  async function handleProjectPower(request, response, slug, action) {
    if (!requireSession(request, response, true)) return;
    const body = await readJson(request);
    const stopping = action === 'stop';
    if (stopping && body.confirm !== true) throw new InputError('Confirm turning the project off first.');
    const snapshot = store.snapshot();
    const project = findProject(snapshot, slug);
    const releaseId = project.deployment?.activeReleaseId;
    if (!releaseId) throw new InputError(stopping ? 'Deploy the project before turning it off.' : 'The project has no active release to start. Deploy it first.');
    if (body.releaseId !== undefined && body.releaseId !== releaseId) throw new InputError('The active release changed. Refresh and try again.');
    if (projectRestarts.has(slug) || domainMutations.has(slug) || autoSyncRunning.has(slug) || ['deploying', 'rolling_back', 'awaiting_activation'].includes(project.deployment.state) || snapshot.jobs.some(job => job.projectSlug === slug && ['queued', 'running'].includes(job.status))) throw new InputError('The project has another operation running. Wait for it to finish.');
    const startedAt = new Date().toISOString();
    const verb = stopping ? 'off' : 'on';
    projectRestarts.add(slug);
    const record = async (status, detail) => store.update(state => {
      const target = findProject(state, slug);
      const finishedAt = status === 'running' ? null : new Date().toISOString();
      target.runtimeOperation = { kind: action, status, releaseId, startedAt, finishedAt, detail };
      if (status === 'succeeded') target.service = stopping ? { enabled: false, stoppedAt: finishedAt } : { enabled: true, startedAt: finishedAt };
      appendAudit(state, { action: `project.${action}`, outcome: status === 'running' ? 'started' : status === 'succeeded' ? 'success' : 'failure', actor: 'owner', target: slug, detail });
    });
    const failure = stopping
      ? 'The project service could not be turned off. Check the project logs and try again.'
      : 'The project did not start or did not pass its health check. Check the project logs.';
    try {
      await record('running', `Turning the project ${verb}.`);
      let result;
      if (mode !== 'host') result = stopping ? { ok: true, state: 'off' } : { ok: true, state: 'active', releaseId };
      else {
        const socket = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
        if (!socket) throw new Error('missing helper');
        result = await projectRestartHelper(socket, { operation: `${action}-project`, slug });
      }
      const confirmed = result?.ok && (stopping ? result.state === 'off' : result.state === 'active' && result.releaseId === releaseId);
      if (!confirmed) {
        await record('failed', failure);
        return sendJson(response, 422, { ok: false, error: failure, project: publicProject(findProject(store.snapshot(), slug)) });
      }
      await record('succeeded', mode !== 'host' ? `Demo mode: simulated turning the project ${verb}.` : stopping ? 'Project turned off. Domains stay in place and answer 502 until it is turned on.' : 'Project turned on using the active release.');
      return sendJson(response, 200, { ok: true, project: publicProject(findProject(store.snapshot(), slug)) });
    } catch {
      await record('failed', failure);
      return sendJson(response, 422, { ok: false, error: failure, project: publicProject(findProject(store.snapshot(), slug)) });
    } finally {
      projectRestarts.delete(slug);
      const trigger = autoSyncPending.get(slug);
      if (trigger) { autoSyncPending.delete(slug); setImmediate(() => { void pollProjectSource(slug, trigger); }); }
    }
  }

  async function handleProjectDeploy(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    if (domainMutations.has(slug)) throw new InputError('กรุณารอให้ Verify โดเมนเสร็จก่อน deploy');
    const project = store.snapshot().projects.find((item) => item.slug === slug);
    if (!project) throw new InputError('Project was not found.');
    if (project.service?.enabled === false) throw new InputError('Project is turned off. Turn it on before deploying.');
    if (project.sync?.status !== 'synced') throw new InputError('Sync the repository successfully before deploying.');
    if (project.serviceType !== 'worker' && !project.environment?.keys?.length) throw new InputError('Save at least one project environment variable before deploying.');
    const deployProject = validateDeployProject(project);
    if (uiDemo && project.serviceType !== 'worker') {
      const release = createRelease(deployProject, 'demo-simulated-revision');
      await store.update((state) => {
        const target = findProject(state, slug);
        let deployment = beginDeployment(target.deployment, release);
        deployment = markReleaseHealthy(deployment, release.id);
        target.deployment = activateRelease(deployment, release.id);
        appendAudit(state, { action: 'project.deploy', outcome: 'success', actor: 'owner', target: slug, detail: `Simulated activation of release ${release.id}` });
      });
      return sendJson(response, 200, { ok: true, activation: 'complete', project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
    }
    const release = createRelease(deployProject, await projectRevision(project, projectRoot));
    const job = { id: randomUUID(), kind: 'deploy', projectSlug: slug, releaseId: release.id, status: 'queued', createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, events: [{ at: new Date().toISOString(), status: 'queued', message: 'Deployment is queued.' }], failure: null, failureLog: null };
    job.initiatedByUserId = requestContext.getStore().user.id;
    job.organizationId = resolveProjectOrganization(store.snapshot(), project)?.id;
    await store.update((state) => {
      const target = findProject(state, slug);
      if (state.jobs.some((item) => item.projectSlug === slug && ['queued', 'running'].includes(item.status))) throw new InputError('This project already has a queued or running deployment.');
      target.deployment = beginDeployment(target.deployment, release);
      state.jobs = [...state.jobs, job].slice(-100);
      appendAudit(state, { action: 'project.deploy', outcome: 'queued', actor: 'owner', target: slug, detail: `Queued candidate release ${release.id}` });
    });
    scheduleDeploymentQueue();
    return sendJson(response, 202, { ok: true, activation: 'queued', job: publicJob(job), project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
  }

  async function runDeploymentJob(jobId) {
    const job = store.snapshot().jobs.find((item) => item.id === jobId);
    if (!job || job.status !== 'queued') return;
    const project = store.snapshot().projects.find((item) => item.slug === job.projectSlug);
    if (!project) return markJobFailed(jobId, 'Project was removed before deployment started.');
    const initiator = job.initiatedByUserId && store.snapshot().users.find((item) => item.id === job.initiatedByUserId);
    const permissionStillValid = () => {
      if (!job.initiatedByUserId) return true;
      const current = store.snapshot();
      const currentProject = current.projects.find((item) => item.slug === job.projectSlug);
      return job.organizationId === resolveProjectOrganization(current, currentProject)?.id && canAccess(current, initiator, job.organizationId, 'deploy.start') && canAccess(current, initiator, job.organizationId, 'project.view');
    };
    if (!permissionStillValid()) return markJobFailed(jobId, 'Deployment permission was revoked before execution.');
    const release = project.deployment?.releases?.find((item) => item.id === job.releaseId);
    if (!release) return markJobFailed(jobId, 'Candidate release was not found.');
    const deployProject = validateDeployProject(project);
    await updateJob(jobId, (current) => {
      current.status = 'running';
      current.startedAt = new Date().toISOString();
      appendJobEvent(current, 'running', 'Candidate preparation started.');
    });
    const recordPhase = async (phase, status, detail) => {
      await store.update((state) => {
        const target = findProject(state, job.projectSlug);
        target.deployment = appendReleaseEvent(target.deployment, release.id, phase, status, detail);
        const targetJob = findJob(state, jobId);
        appendJobEvent(targetJob, status, detail, phase);
      });
    };
    try {
      if (deployProject.runtime === 'docker-compose') await prepareDockerRelease(deployProject, release, project, vault, projectRoot, recordPhase);
      else if (deployProject.runtime === 'python') await preparePythonRelease(deployProject, release, project, vault, projectRoot, recordPhase);
      else if (deployProject.runtime === 'php') await preparePhpRelease(deployProject, release, project, vault, projectRoot, recordPhase);
      else if (deployProject.runtime === 'go') await prepareGoRelease(deployProject, release, project, vault, projectRoot, recordPhase);
      else await prepareNativeRelease(deployProject, release, project, vault, projectRoot, recordPhase);
      const worker = deployProject.serviceType === 'worker';
      const hostInstall = ['python', 'php'].includes(deployProject.runtime);
      await store.update((state) => {
        const target = findProject(state, job.projectSlug);
        target.deployment = markReleaseHealthy(target.deployment, release.id);
        const healthMessage = worker ? 'Worker build/source preflight passed; no candidate process was started. Process stability is checked after host activation.' : deployProject.runtime === 'python'
          ? 'Python source preflight passed; host activation creates the venv as the project user and checks the service.'
          : deployProject.runtime === 'php'
          ? 'PHP source preflight passed; host activation installs Composer dependencies as the project user and checks the service.'
          : deployProject.runtime === 'docker-compose'
          ? 'Docker Compose source preflight passed; host activation validates the configuration and performs the runtime health check.'
          : (deployProject.healthCheckEnabled ? 'Candidate health check passed.' : 'Candidate health check was skipped by project configuration.');
        if (worker || (hostInstall && deployProject.healthCheckEnabled)) {
          const candidate = target.deployment.releases.find((item) => item.id === release.id);
          candidate.health.status = 'pending';
          candidate.health.checkedAt = null;
          candidate.health.port = deployProject.port;
        }
        target.deployment = appendReleaseEvent(target.deployment, release.id, worker ? 'worker_preflight' : deployProject.runtime === 'python' ? 'python_preflight' : deployProject.runtime === 'php' ? 'php_preflight' : 'candidate_health', worker || deployProject.healthCheckEnabled ? 'passed' : 'skipped', healthMessage);
      });
      const helperSocket = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
      if (!permissionStillValid()) throw new AccessError('Deployment permission was revoked before activation.');
      if (!helperSocket) {
        await store.update((state) => {
          const target = findProject(state, job.projectSlug);
          target.deployment = markReleasePendingActivation(target.deployment, release.id);
          appendAudit(state, { action: 'project.deploy', outcome: 'pending_activation', actor: 'owner', target: job.projectSlug, detail: worker ? 'Worker build/source is ready; process health remains pending until reviewed host activation.' : deployProject.runtime === 'python' ? 'Python source is ready; host activation must create its venv as the project user.' : deployProject.runtime === 'php' ? 'PHP source is ready; host activation must install Composer dependencies as the project user.' : 'Candidate is healthy; a reviewed deployment helper is required to switch the systemd release.' });
        });
        return markJobSucceeded(jobId, worker ? 'Worker build/source awaits host activation and process stability checks.' : deployProject.runtime === 'python' ? 'Python source awaits host venv installation and health checks.' : deployProject.runtime === 'php' ? 'PHP source awaits host Composer installation and health checks.' : 'Candidate is healthy and awaits reviewed host activation.');
      }
      await recordPhase('host_activation', 'started', 'Activating the verified candidate on the host.');
      const activation = await activateOnHost(helperSocket, job.projectSlug, release.id);
      await pruneCandidateReleases(projectRoot, job.projectSlug, release.id, project.deployment?.activeReleaseId);
      await store.update((state) => {
        const target = findProject(state, job.projectSlug);
        if (worker || (hostInstall && deployProject.healthCheckEnabled)) {
          const candidate = target.deployment.releases.find((item) => item.id === release.id);
          candidate.health.status = 'passed';
          candidate.health.checkedAt = new Date().toISOString();
        }
        target.deployment = activateRelease(target.deployment, release.id);
        target.deployment = appendReleaseEvent(target.deployment, release.id, 'host_activation', 'passed', worker ? 'Worker service activation and process stability checks passed.' : target.domains?.hosts?.length ? 'Host service and domain activation completed.' : 'Internal web service activation completed without an Nginx domain.');
        target.deployment = pruneInactiveReleases(target.deployment);
        markDomainsActivated(target, activation.domains);
        appendAudit(state, { action: 'project.deploy', outcome: 'success', actor: 'owner', target: job.projectSlug, detail: `Activated release ${release.id}` });
      });
      return markJobSucceeded(jobId, 'Deployment completed and the new release is active.');
    } catch (error) {
      let environmentContent = '';
      try { environmentContent = project.environment?.encryptedContent && vault ? vault.decrypt(project.environment.encryptedContent) : ''; }
      catch { /* A vault failure must still terminate the durable job. */ }
      const failure = redactBuildOutput(safeDeploymentFailure(error), environmentContent);
      const failureLog = redactBuildOutput(error?.failureLog || error?.commandOutput || `${error?.name || 'Error'}: ${error?.message || failure}`, environmentContent);
      await store.update((state) => {
        const target = findProject(state, job.projectSlug);
        target.deployment = failRelease(target.deployment, release.id, failure);
        const failedRelease = target.deployment.releases.find((item) => item.id === release.id);
        if (failedRelease && failureLog) failedRelease.failureLog = failureLog;
        appendAudit(state, { action: 'project.deploy', outcome: 'failure', actor: 'owner', target: job.projectSlug, detail: `${failure} Active release was left unchanged.` });
      });
      return markJobFailed(jobId, failure, failureLog);
    }
  }

  async function handleJobStatus(request, response, jobId) {
    if (!requireSession(request, response)) return;
    const job = store.snapshot().jobs.find((item) => item.id === jobId);
    if (!job) throw new NotFoundError('Deployment job was not found.');
    return sendJson(response, 200, { job: publicJob(job) });
  }

  function scheduleDeploymentQueue() {
    if (isClosing()) return;
    if (deploymentQueueDraining) return;
    deploymentQueueDraining = true;
    void requestContext.run({ store }, () => drainDeploymentQueue()).finally(() => {
      deploymentQueueDraining = false;
      if (store.snapshot().jobs.some((item) => item.status === 'queued')) scheduleDeploymentQueue();
      else for (const [slug, trigger] of autoSyncPending) {
        autoSyncPending.delete(slug);
        setImmediate(() => { void pollProjectSource(slug, trigger); });
      }
    });
  }

  async function drainDeploymentQueue() {
    try { return await withHostLease(() => executeDeploymentQueue()); }
    catch (error) {
      if (!(error instanceof MaintenanceLockError)) throw error;
      // Leave queued work intact until maintenance releases the exclusive lock.
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async function executeDeploymentQueue() {
    while (true) {
      if (isClosing()) return;
      const next = store.snapshot().jobs.find((item) => item.status === 'queued');
      if (!next) return;
      const user = next.initiatedByUserId && store.snapshot().users.find((item) => item.id === next.initiatedByUserId);
      await requestContext.run({ store, user, organizationId: next.organizationId }, () => runDeploymentJob(next.id));
    }
  }

  async function updateJob(jobId, mutate) {
    await store.update((state) => mutate(findJob(state, jobId)));
  }

  async function markJobSucceeded(jobId, message) {
    await updateJob(jobId, (job) => {
      job.status = 'succeeded';
      job.finishedAt = new Date().toISOString();
      appendJobEvent(job, 'passed', message);
    });
    void deliverProjectNotifications('deployment.succeeded', jobId, message);
  }

  async function markJobFailed(jobId, message, failureLog = null) {
    await store.update((state) => {
      const job = findJob(state, jobId);
      const project = state.projects.find((item) => item.slug === job.projectSlug);
      const release = project?.deployment?.releases?.find((item) => item.id === job.releaseId);
      if (release && ['candidate', 'healthy'].includes(release.status)) {
        project.deployment = failRelease(project.deployment, release.id, message);
        appendAudit(state, { actor: 'owner', action: 'project.deploy', outcome: 'failure', target: project.slug, detail: message });
      }
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.failure = message.slice(0, 240);
      job.failureLog = typeof failureLog === 'string' && failureLog ? failureLog : null;
      appendJobEvent(job, 'failed', job.failure);
    });
    void deliverProjectNotifications('deployment.failed', jobId, message);
  }

  async function deliverProjectNotifications(event, jobId, detail) {
    try { return await withHostLease(() => executeProjectNotifications(event, jobId, detail)); }
    catch (error) { if (!(error instanceof MaintenanceLockError)) throw error; }
  }

  async function executeProjectNotifications(event, jobId, detail) {
    if (!vault) return;
    const snapshot = store.snapshot();
    const job = snapshot.jobs.find((item) => item.id === jobId);
    const project = job && snapshot.projects.find((item) => item.slug === job.projectSlug);
    if (!job || !project) return;
    const hooks = (snapshot.notificationHooks ?? []).filter((hook) => hook.events?.includes(event) && (!hook.projectSlug || hook.projectSlug === project.slug));
    await Promise.allSettled(hooks.map(async (hook) => {
      let outcome;
      try {
        const endpoint = vault.decrypt(hook.encryptedEndpoint);
        outcome = await deliverWebhook(webhookSender, endpoint, notificationPayload(hook.provider, { event, project, job, detail, origin: portalOrigin }), { allowPrivate: webhookAllowPrivate, timeoutMs: 8_000 });
      } catch { outcome = { status: 'failed', httpStatus: null }; }
      const { status } = outcome;
      await store.update((state) => {
        const stored = (state.notificationHooks ?? []).find((item) => item.id === hook.id);
        if (!stored) return;
        stored.lastDelivery = { at: new Date().toISOString(), event, ...outcome };
        appendAudit(state, { action: 'notification_hook.deliver', outcome: status === 'sent' ? 'success' : 'failure', actor: 'system', target: project.slug, detail: `${hook.provider} notification ${status} for ${event}.` });
      });
    }));
  }

  async function recoverDeploymentQueue() {
    await store.update((state) => {
      for (const project of state.projects) {
        if (project.runtimeOperation?.status !== 'running') continue;
        project.runtimeOperation.status = 'failed';
        project.runtimeOperation.finishedAt = new Date().toISOString();
        const powerKind = ['stop', 'start'].includes(project.runtimeOperation.kind) ? project.runtimeOperation.kind : null;
        project.runtimeOperation.detail = powerKind
          ? `Portal restarted while turning the project ${powerKind === 'stop' ? 'off' : 'on'}, so the result is unconfirmed. Check the project status and logs before trying again.`
          : 'Portal เริ่มใหม่ระหว่าง Restart จึงยังยืนยันผลไม่ได้ ตรวจสถานะและ Logs ก่อนลองใหม่';
        appendAudit(state, { action: `project.${powerKind ?? 'restart'}`, outcome: 'failure', actor: 'system', target: project.slug, detail: project.runtimeOperation.detail });
      }
      for (const job of state.jobs.filter((item) => item.status === 'running')) {
        job.status = 'interrupted';
        job.finishedAt = new Date().toISOString();
        job.failure = 'Portal restarted while this deployment was running. The active release was left unchanged.';
        appendJobEvent(job, 'failed', job.failure);
        const project = state.projects.find((item) => item.slug === job.projectSlug);
        const release = project?.deployment?.releases?.find((item) => item.id === job.releaseId);
        if (project && release && ['candidate', 'healthy'].includes(release.status)) project.deployment = failRelease(project.deployment, release.id, job.failure);
      }
    });
    scheduleDeploymentQueue();
  }

  async function handleProjectRollback(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    if (domainMutations.has(slug)) throw new InputError('กรุณารอให้ Verify โดเมนเสร็จก่อน rollback');
    const body = await readJson(request);
    const requestedReleaseId = typeof body.releaseId === 'string' ? body.releaseId : null;
    if (requestedReleaseId && !/^[a-f0-9-]{36}$/i.test(requestedReleaseId)) throw new InputError('Release selection is invalid.');
    if (store.snapshot().projects.find((item) => item.slug === slug)?.service?.enabled === false) throw new InputError('Project is turned off. Turn it on before rolling back.');
    let rollback;
    await store.update((state) => {
      const target = findProject(state, slug);
      rollback = beginRollback(target.deployment, requestedReleaseId);
      if ((rollback.release.serviceType ?? 'web') !== (target.serviceType ?? 'web')) throw new InputError('Rollback release belongs to a different service type.');
      target.deployment = rollback.deployment;
      appendAudit(state, { action: 'project.rollback', outcome: 'started', actor: 'owner', target: slug, detail: `Requested rollback to ${rollback.release.id}` });
    });
    const helperSocket = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    if (!helperSocket && uiDemo && rollback.release.serviceType !== 'worker') {
      await store.update((state) => {
        const target = findProject(state, slug);
        target.deployment = activateRelease(target.deployment, rollback.release.id, 'rollback');
        appendAudit(state, { action: 'project.rollback', outcome: 'success', actor: 'owner', target: slug, detail: `Simulated rollback to ${rollback.release.id}` });
      });
      return sendJson(response, 200, { ok: true, activation: 'complete', project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
    }
    if (!helperSocket) {
      await store.update((state) => {
        const target = findProject(state, slug);
        target.deployment = markReleasePendingActivation(target.deployment, rollback.release.id, 'rollback');
        appendAudit(state, { action: 'project.rollback', outcome: 'pending_activation', actor: 'owner', target: slug, detail: 'Rollback target is ready; a reviewed deployment helper is required to switch the systemd release.' });
      });
      return sendJson(response, 202, { ok: true, activation: 'pending', project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
    }
    try {
      const activation = await activateOnHost(helperSocket, slug, rollback.release.id);
      await store.update((state) => {
        const target = findProject(state, slug);
        target.deployment = activateRelease(target.deployment, rollback.release.id, 'rollback');
        markDomainsActivated(target, activation.domains);
        appendAudit(state, { action: 'project.rollback', outcome: 'success', actor: 'owner', target: slug, detail: `Activated rollback release ${rollback.release.id}` });
      });
      return sendJson(response, 200, { ok: true, activation: 'complete', project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
    } catch {
      await store.update((state) => {
        const target = findProject(state, slug);
        target.deployment = failRelease(target.deployment, rollback.release.id, 'Rollback activation failed.');
        appendAudit(state, { action: 'project.rollback', outcome: 'failure', actor: 'owner', target: slug, detail: 'Rollback activation failed; active release was left unchanged.' });
      });
      return sendJson(response, 422, { ok: false, error: 'Rollback activation failed. The active release was left unchanged.', project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
    }
  }

  async function handleProjectEnvironment(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured. Set HOSTMGR_SECRET_KEY before saving .env content.');
    const body = await readJson(request, 1024 * 1024);
    const variables = Array.isArray(body.variables) ? validateEnvironmentVariables(body.variables) : null;
    if (body.mode === 'replace' && (typeof body.content !== 'string' || variables)) throw new InputError('Provide .env content to replace the environment.');
    const content = body.mode === 'replace' ? body.content : typeof body.content === 'string' && body.content.trim() ? body.content : 'NODE_ENV=production\n';
    await store.update((state) => {
      const project = state.projects.find((item) => item.slug === slug);
      if (!project) throw new InputError('Project was not found.');
      if (variables) {
        const current = project.environment?.encryptedContent ? parseEnvironment(vault.decrypt(project.environment.encryptedContent)) : {};
        for (const variable of variables) {
          if (!Object.hasOwn(current, variable.key) && !variable.value) throw new InputError(`A value is required for new environment variable ${variable.key}.`);
          if (variable.value) current[variable.key] = variable.value;
        }
        const environment = validateEnvironmentContent(serializeEnvironment(current));
        project.environment = {
          keys: environment.keys,
          updatedAt: new Date().toISOString(),
          encryptedContent: vault.encrypt(environment.content)
        };
      } else {
        const environment = validateEnvironmentContent(content);
        project.environment = { keys: environment.keys, updatedAt: new Date().toISOString(), encryptedContent: vault.encrypt(environment.content) };
      }
      appendAudit(state, { action: 'project.save_environment', outcome: 'success', actor: 'owner', target: slug, detail: `Saved .env metadata with ${project.environment.keys.length} keys` });
    });
    return sendJson(response, 200, { ok: true, project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
  }

  async function handleProjectEnvironmentPatch(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    if (!vault) throw new InputError('Credential vault is not configured.');
    const body = await readJson(request, 1024 * 1024);
    if (typeof body.revision !== 'string') throw new AccessError('Environment revision is required.', 428);
    const set = body.set ?? {};
    const unset = body.unset ?? [];
    if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(unset)) throw new InputError('Provide set object and unset array.');
    const keys = [...Object.keys(set), ...unset];
    if (!keys.length || keys.some(key => typeof key !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(key)) || new Set(keys).size !== keys.length) throw new InputError('Environment keys must be unique uppercase names.');
    if (Object.values(set).some(value => typeof value !== 'string' || /[\r\n\0]/.test(value))) throw new InputError('Environment values must be single-line strings.');
    let metadata;
    await store.update(state => {
      const project = findProject(state, slug);
      if (environmentMetadata(project.environment).revision !== body.revision) throw new AccessError('Environment changed. Read the latest revision and retry.', 412);
      const content = project.environment?.encryptedContent ? vault.decrypt(project.environment.encryptedContent) : '';
      const variables = new Map(parseEnvironmentDocument(content).variables.map(item => [item.key, item.value]));
      for (const key of unset) variables.delete(key);
      for (const [key, value] of Object.entries(set)) variables.set(key, value);
      const environment = validateEnvironmentContent(updateEnvironmentDocument(content, [...variables].map(([key, value]) => ({ key, value }))));
      project.environment = { keys: environment.keys, updatedAt: new Date().toISOString(), encryptedContent: vault.encrypt(environment.content) };
      metadata = environmentMetadata(project.environment);
      appendAudit(state, { action: 'project.patch_environment', outcome: 'success', actor: requestContext.getStore().user.id, target: slug, detail: `Set: ${Object.keys(set).join(', ')}; unset: ${unset.join(', ')}` });
    });
    return sendJson(response, 200, { ok: true, environment: metadata });
  }

  async function handleProjectEnvironmentRead(request, response, slug) {
    if (!requireSession(request, response)) return;
    const project = findProject(store.snapshot(), slug);
    const environment = project.environment ?? { keys: [] };
    if (environment.encryptedContent && !vault) throw new InputError('Credential vault is not configured.');
    const content = environment.encryptedContent ? vault.decrypt(environment.encryptedContent) : '';
    const document = parseEnvironmentDocument(content);
    return sendJson(response, 200, { environment: { content: document.content, variables: document.variables, updatedAt: environment.updatedAt ?? null } });
  }

  async function handleProjectDeployConfiguration(request, response, slug) {
    if (!requireSession(request, response)) return;
    const project = findProject(store.snapshot(), slug);
    if (project.runtime === 'docker-compose') {
      return sendJson(response, 200, {
        configuration: {
          runtime: 'Docker Compose', packageManager: 'docker compose', lockfile: { name: 'Not applicable', valid: null },
          nodeVersion: 'Not applicable', buildScript: `${project.composeFile || 'compose.yaml'} · ${project.composeService || 'service'}`,
          startScript: 'docker compose up', skipBuild: false
        }
      });
    }
    if (project.runtime === 'python') {
      const settings = pythonSettings(project);
      return sendJson(response, 200, {
        configuration: {
          runtime: 'Python / venv', packageManager: settings.pythonInstall === 'none' ? 'No dependencies' : `.venv/bin/python -m pip install ${settings.pythonInstall === 'project' ? '.' : `-r ${settings.pythonRequirements}`}`,
          lockfile: { name: settings.pythonInstall === 'requirements' ? settings.pythonRequirements : settings.pythonInstall === 'project' ? 'pyproject.toml' : 'Not applicable', valid: null },
          nodeVersion: 'Host Python 3 · isolated venv',
          buildScript: 'Create .venv and install as the project user',
          startScript: `.venv/bin/python ${pythonStartArgs({ ...settings, serviceType: project.serviceType }, project.port).join(' ')}`, skipBuild: false
        }
      });
    }
    if (project.runtime === 'php') {
      const settings = phpSettings(project);
      return sendJson(response, 200, {
        configuration: {
          runtime: 'PHP', packageManager: settings.phpInstall === 'none' ? 'No dependencies' : 'composer install --no-dev',
          lockfile: { name: settings.phpInstall === 'composer' ? 'composer.lock' : 'Not applicable', valid: null },
          nodeVersion: 'Host PHP CLI',
          buildScript: settings.phpInstall === 'none' ? 'Skip Composer install' : 'Composer install as the project user',
          startScript: `php ${phpStartArgs(settings, project.port).join(' ')}`, skipBuild: settings.phpInstall === 'none'
        }
      });
    }
    if (project.runtime === 'go') {
      const goPackage = validateNativeProject({ ...project, environment: {} }).goPackage;
      return sendJson(response, 200, {
        configuration: {
          runtime: 'Go', packageManager: 'go mod download',
          lockfile: { name: 'go.sum (module checksums)', valid: null },
          nodeVersion: 'Host Go toolchain', buildScript: `go build -mod=readonly -trimpath -o hostmgr-app ${goPackage}`,
          startScript: './hostmgr-app', skipBuild: false
        }
      });
    }
    const bun = project.runtime === 'bun';
    const manager = bun ? { name: 'bun' } : await readNodePackageManager(repositoryDirectory(project, projectRoot), project.nodeMajor || 24, project.nodePackageManager).catch(error => {
      if (error.code === 'ENOENT') return { name: project.nodePackageManager === 'pnpm' ? 'pnpm' : 'npm' };
      throw new InputError(error.message);
    });
    const pnpm = manager.name === 'pnpm';
    const lockfile = await hasRuntimeLockfile(repositoryDirectory(project, projectRoot), manager.name);
    const command = `${manager.name} run`;
    return sendJson(response, 200, {
      configuration: {
        runtime: bun ? 'Bun' : 'Node.js',
        packageManager: pnpm ? `pnpm${manager.version ? ` ${manager.version}` : ''} install${lockfile ? ' --frozen-lockfile' : ''}` : lockfile ? (bun ? 'bun install --frozen-lockfile' : 'npm ci') : bun ? 'bun install' : 'npm install',
        lockfile: { name: pnpm ? 'pnpm-lock.yaml' : bun ? 'bun.lock' : 'package-lock.json', valid: lockfile },
        nodeVersion: bun ? 'Bun runtime' : NODE_VERSIONS[project.nodeMajor || 24],
        buildScript: project.buildScript ? `${command} ${project.buildScript}` : 'Skip build step',
        startScript: `${command} ${project.startScript || 'start'}`,
        skipBuild: !project.buildScript
      }
    });
  }

  async function handleProjectDomainCheck(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    let hostname = '';
    try {
      findProject(store.snapshot(), slug);
      hostname = validateDomain({ hostname: (await readJson(request)).hostname });
      const result = await domainDnsCheck(hostname);
      return sendJson(response, 200, normalizeDomainCheckResult(hostname, result));
    } catch (error) {
      if (error instanceof InputError || error instanceof NotFoundError) throw error;
      console.error('domain DNS check failed', { slug, hostname, err: error });
      return sendJson(response, 200, {
        hostname: hostname || 'unknown',
        resolved: [],
        expected: [],
        matched: false,
        status: 'error',
        detail: softDomainCheckDetail(error),
      });
    }
  }

  async function handleProjectEdgeCheck(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    const project = findProject(store.snapshot(), slug);
    if (!project.domains?.hosts?.length) throw new InputError('Save a domain before checking Nginx.');
    const body = await readJson(request);
    const hostname = body.hostname === undefined ? project.domains.hosts[0] : validateDomain({ hostname: body.hostname });
    if (!project.domains.hosts.includes(hostname)) throw new InputError('โดเมนนี้ไม่ได้อยู่ในโปรเจค');
    if (mode !== 'host') {
      return sendJson(response, 200, publicEdgeResult({
        passed: false,
        status: 'unavailable',
        hostname,
        checks: [{ id: 'host', ok: false, detail: 'ตรวจ Nginx/proxy จริงได้เฉพาะเครื่องที่ติดตั้ง Strckro หลัง release' }]
      }));
    }
    const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    if (!socketPath) throw new InputError('The host deployment helper is not configured.');
    const result = await projectDomainHelper(socketPath, { operation: 'inspect-project-edge', slug: project.slug, hostname });
    if (result.ok === false) throw new InputError(result.error || 'Nginx edge check failed.');
    return sendJson(response, 200, publicEdgeResult(result));
  }

  async function handleProjectDomains(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    const body = await readJson(request);
    const hosts = validateProjectDomains(body.domains, { allowEmpty: true });
    if (body.sync !== undefined && typeof body.sync !== 'boolean') throw new InputError('Domain sync option must be a boolean.');
    if (findProject(store.snapshot(), slug).serviceType === 'worker' && hosts.length) throw new InputError('Worker services cannot have HTTP domains.');
    if (domainMutations.has(slug)) throw new InputError('กำลังบันทึกหรือ sync โดเมนของโปรเจคนี้ กรุณารอแล้วลองอีกครั้ง');
    if (store.snapshot().jobs.some(job => job.projectSlug === slug && ['queued', 'running'].includes(job.status))) throw new InputError('กรุณารอให้การ deploy ของโปรเจคนี้เสร็จก่อนเปลี่ยนโดเมน');
    domainMutations.add(slug);
    try {
      let removed = false;
      let added = false;
      let retainedActive = [];
      await store.update((state) => {
        const project = findProject(state, slug);
        if (state.projects.some(other => other.slug !== slug && hosts.some(host => other.domains?.hosts?.includes(host)))) throw new InputError('มีโดเมนนี้อยู่ในโปรเจคอื่นแล้ว ลบออกจากโปรเจคเดิมก่อนเพิ่มที่นี่');
        const activeHosts = activeDomainHosts(project);
        removed = (project.domains?.hosts || []).some(host => !hosts.includes(host));
        added = hosts.some(host => !project.domains?.hosts?.includes(host));
        retainedActive = activeHosts.filter(host => hosts.includes(host));
        project.domains = { hosts, activeHosts, updatedAt: new Date().toISOString(), syncedAt: null, syncError: null, verification: {} };
        appendAudit(state, { action: 'project.save_domains', outcome: 'success', actor: 'owner', target: slug, detail: `Saved ${hosts.length} project domain name(s)` });
      });
      const domainSync = body.sync === false && !removed
        ? { status: 'pending', detail: 'เพิ่มโดเมนแล้ว ตั้ง DNS ตามรายการแล้วกด Verify เพื่อเปิดใช้งาน HTTPS' }
        : await syncSavedProjectDomains(slug, removed && !added ? retainedActive : hosts);
      return sendJson(response, 200, { ok: domainSync.status !== 'failed', domainSync, project: publicProject(store.snapshot().projects.find((item) => item.slug === slug)) });
    } finally { domainMutations.delete(slug); }
  }

  async function handleAdvancedNginx(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    const { directives } = await readJson(request);
    try { renderAdvancedNginx(directives); } catch (error) { throw new InputError(error.message); }
    const project = findProject(store.snapshot(), slug);
    if (project.serviceType === 'worker') throw new InputError('Workers do not use Nginx.');
    if (domainMutations.has(slug) || store.snapshot().jobs.some(job => job.projectSlug === slug && ['queued', 'running'].includes(job.status))) {
      throw new InputError('Wait for the current domain or deployment operation to finish.');
    }
    domainMutations.add(slug);
    try {
      const hosts = activeDomainHosts(project);
      const apply = mode === 'host' && hosts.length && project.deployment?.activeReleaseId;
      if (apply) {
        const result = await projectDomainHelper(process.env.HOSTMGR_DEPLOY_HELPER_SOCKET,
          { operation: 'sync-project-domains', slug, hosts, nginxDirectives: directives });
        if (!result.ok) throw new InputError(result.error || 'Nginx configuration failed.');
      }
      await store.update(state => {
        findProject(state, slug).nginxDirectives = directives;
        appendAudit(state, { action: 'project.nginx', outcome: 'success', actor: 'owner', target: slug, detail: apply ? 'Applied Nginx settings' : 'Saved Nginx settings' });
      });
      await tunnel?.refresh();
      return sendJson(response, 200, { project: publicProject(findProject(store.snapshot(), slug)), detail: apply ? 'Nginx settings applied.' : 'Saved for the next domain activation.' });
    } finally { domainMutations.delete(slug); }
  }

  async function handleProjectDomainVerify(request, response, slug) {
    if (!requireSession(request, response, true)) return;
    const project = findProject(store.snapshot(), slug);
    const body = await readJson(request);
    const targets = body.hostname === undefined ? [...(project.domains?.hosts || [])] : [validateDomain({ hostname: body.hostname })];
    if (!targets.length || targets.some(host => !project.domains?.hosts?.includes(host))) throw new InputError('เพิ่มโดเมนในโปรเจคก่อนกด Verify');
    if (domainMutations.has(slug)) throw new InputError('กำลัง Verify โดเมนของโปรเจคนี้ กรุณารอสักครู่');
    if (store.snapshot().jobs.some(job => job.projectSlug === slug && ['queued', 'running'].includes(job.status))) throw new InputError('กรุณารอให้ deploy เสร็จก่อน Verify โดเมน');
    domainMutations.add(slug);
    try {
      const checks = Object.fromEntries(await Promise.all(targets.map(async hostname => {
        try { return [hostname, normalizeDomainCheckResult(hostname, await domainDnsCheck(hostname))]; }
        catch (error) { return [hostname, normalizeDomainCheckResult(hostname, { status: 'error', detail: softDomainCheckDetail(error) })]; }
      })));
      await store.update(state => {
        const target = findProject(state, slug);
        target.domains.verification = { ...(target.domains.verification || {}), ...checks };
      });
      const eligible = targets.filter(host => ['ok', 'proxied'].includes(checks[host].status));
      let active = activeDomainHosts(project).filter(host => project.domains.hosts.includes(host));
      const failures = {};
      let domainSync = { status: 'pending', detail: 'ตรวจ DNS แล้ว รอให้ DNS ชี้มาที่ host ก่อนเปิด TLS' };
      for (const host of eligible) {
        const selection = [...new Set([...active, host])];
        domainSync = await syncSavedProjectDomains(slug, selection);
        if (domainSync.status === 'synced') active = selection;
        if (domainSync.status === 'failed') failures[host] = domainSync.detail;
      }
      if (Object.keys(failures).length) domainSync = { status: 'failed', detail: Object.values(failures).join('\n') };
      else if (eligible.length < targets.length) domainSync = { status: 'pending', detail: 'ยังมีโดเมนรอยืนยัน DNS' };
      await store.update(state => {
        const domains = findProject(state, slug).domains;
        domains.errorsByHost ??= {};
        for (const host of targets) {
          if (failures[host]) domains.errorsByHost[host] = failures[host];
          else delete domains.errorsByHost[host];
        }
        domains.syncError = Object.values(domains.errorsByHost).join('\n') || null;
      });
      return sendJson(response, 200, { ok: domainSync.status === 'synced', checks, domainSync, project: publicProject(findProject(store.snapshot(), slug)) });
    } finally { domainMutations.delete(slug); }
  }

  async function syncSavedProjectDomains(slug, hosts) {
    const project = findProject(store.snapshot(), slug);
    if (mode !== 'host' || !project.deployment?.activeReleaseId) return { status: 'pending', detail: mode === 'host' ? 'บันทึกโดเมนแล้ว รอ deploy โปรเจคก่อนเปิดใช้งาน TLS' : 'โหมดสาธิต: ยังไม่ได้ตั้ง Nginx/TLS บน host จริง' };
    const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    let syncError = null;
    try {
      if (!socketPath) syncError = 'ยังไม่ได้ตั้งค่า host deployment helper กรุณารัน installer ของ Strckro อีกครั้ง';
      else {
        const result = await projectDomainHelper(socketPath, { operation: hosts.length ? 'sync-project-domains' : 'remove-project-domains', slug, ...(hosts.length ? { hosts } : {}) });
        if (!result.ok) syncError = String(result.error || 'Host helper rejected Nginx/TLS sync.').slice(0, 1000);
      }
    } catch { syncError = 'ติดต่อ host deployment helper ไม่สำเร็จหรือหมดเวลารอ ตรวจบริการ helper แล้วกด Refresh ก่อนลอง Verify อีกครั้ง'; }
    const domainSync = syncError
      ? { status: 'failed', detail: `บันทึกโดเมนแล้ว แต่เปิดใช้งาน Nginx/TLS ไม่สำเร็จ: ${syncError}` }
      : { status: 'synced', detail: hosts.length ? 'เปิดใช้งานโดเมนและ TLS แล้ว' : 'ถอดโดเมนออกจาก Nginx แล้ว แอปยังทำงานที่พอร์ตเดิม' };
    await store.update(state => {
      const target = findProject(state, slug);
      if (!syncError) target.domains.activeHosts = [...hosts];
      target.domains.syncedAt = !syncError && target.domains.hosts.every(host => hosts.includes(host)) ? new Date().toISOString() : null;
      target.domains.syncError = syncError ? domainSync.detail : null;
      appendAudit(state, { action: 'project.sync_domains', outcome: syncError ? 'failure' : 'success', actor: 'owner', target: slug, detail: domainSync.detail });
    });
    return domainSync;
  }

  async function handleProjectLogs(request, response, slug) {
    if (!requireSession(request, response)) return;
    const project = findProject(store.snapshot(), slug);
    const identity = projectIdentity(project.slug);
    if (mode !== 'host') {
      return sendJson(response, 200, { unit: identity.service, lines: demoProjectLogLines(project, identity), available: true, simulated: true });
    }
    const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    if (!socketPath) {
      return sendJson(response, 200, { unit: identity.service, lines: [], available: false, notice: 'ยังไม่ได้เชื่อมต่อ deployment helper — อ่าน runtime log ไม่ได้', simulated: false });
    }
    try {
      const result = await callHostHelper(socketPath, { operation: 'read-project-log', slug: project.slug, lines: 150 });
      return sendJson(response, 200, { unit: identity.service, lines: Array.isArray(result.lines) ? result.lines : [], available: true, simulated: false });
    } catch {
      return sendJson(response, 200, { unit: identity.service, lines: [], available: false, notice: 'อ่าน runtime log จาก host ไม่สำเร็จ', simulated: false });
    }
  }

  // Read-only status of a project's persistent storage: where it is, whether the live release uses it,
  // and how much is in it. The files themselves are never listed or served.
  async function handleProjectStorage(request, response, slug) {
    if (!requireSession(request, response)) return;
    const project = findProject(store.snapshot(), slug);
    const path = project.storagePath ?? null;
    if (!path) return sendJson(response, 200, { configured: false, path: null, directory: null, state: 'none', available: true, simulated: false });
    const base = { configured: true, path, directory: storageDirectory(projectIdentity(project.slug)) };
    const socketPath = process.env.HOSTMGR_DEPLOY_HELPER_SOCKET;
    if (!socketPath) {
      if (mode === 'host') return sendJson(response, 200, { ...base, state: 'unknown', available: false, notice: 'ยังไม่ได้เชื่อมต่อ deployment helper — อ่านสถานะ storage ไม่ได้', simulated: false });
      return sendJson(response, 200, simulatedStorageStatus(project, base, uiDemo));
    }
    try {
      return sendJson(response, 200, await readProjectStorage(project, base, socketPath));
    } catch {
      return sendJson(response, 200, { ...base, state: 'unknown', available: false, notice: 'อ่านสถานะ storage จาก host ไม่สำเร็จ', simulated: false });
    }
  }

  function readProjectStorage(project, base, socketPath) {
    const key = `${project.slug}\0${base.path}`;
    const cached = projectStorageReads.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const promise = (async () => {
      const result = await projectStorageHelper(socketPath, { operation: 'project-storage-status', slug: project.slug });
      if (result?.ok !== true || !result.storage || typeof result.storage !== 'object') throw new Error('Storage status is unavailable.');
      return publicStorageStatus(base, result.storage);
    })();
    const entry = { expiresAt: Infinity, promise };
    projectStorageReads.set(key, entry);
    const remove = () => {
      if (projectStorageReads.get(key) === entry) projectStorageReads.delete(key);
    };
    // Keep sharing while the helper works, then cache the finished reading briefly.
    promise.then(() => {
      entry.expiresAt = Date.now() + PROJECT_STORAGE_READ_TTL_MS;
      setTimeout(remove, PROJECT_STORAGE_READ_TTL_MS).unref();
    }, remove);
    return promise;
  }

  async function request(request, response, url) {
    if (request.method === 'GET' && url.pathname === '/api/git-config') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, store.snapshot().git);
    }
    if (request.method === 'POST' && url.pathname === '/api/git-config') return await handleGitConfig(request, response);
    if (request.method === 'GET' && url.pathname === '/api/projects') {
      if (!requireSession(request, response)) return;
      return sendJson(response, 200, { projects: await publicProjectsWithRuntimeStatus() });
    }
    if (request.method === 'GET' && url.pathname === '/api/deployments') {
      const snapshot = store.snapshot();
      const context = requestContext.getStore();
      const token = snapshot.cliTokens?.find(item => item.id === context.cliTokenId);
      return sendJson(response, 200, deploymentFeed(snapshot, context.user, { projectSlug: url.searchParams.get('project') || undefined, tokenProjectSlug: token?.projectSlug }));
    }
    if (request.method === 'POST' && url.pathname === '/api/git/branches') return await handleGitBranches(request, response);
    if (request.method === 'POST' && url.pathname === '/api/projects/runtime-detect') return await handleProjectRuntimeDetect(request, response);
    if (request.method === 'POST' && url.pathname === '/api/projects/sync') return await handleProjectSync(request, response);
    const jobMatch = url.pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})$/i);
    if (request.method === 'GET' && jobMatch) return await handleJobStatus(request, response, jobMatch[1]);
    const deleteMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})$/);
    if (request.method === 'DELETE' && deleteMatch) return await handleProjectDelete(request, response, deleteMatch[1]);
    const deployMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/deploy$/);
    if (request.method === 'POST' && deployMatch) return await handleProjectDeploy(request, response, deployMatch[1]);
    const restartMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/restart$/);
    if (request.method === 'POST' && restartMatch) return await handleProjectRestart(request, response, restartMatch[1]);
    const powerMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/(stop|start)$/);
    if (request.method === 'POST' && powerMatch) return await handleProjectPower(request, response, powerMatch[1], powerMatch[2]);
    const autoSyncMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/auto-sync$/);
    if (request.method === 'POST' && autoSyncMatch) return await handleProjectAutoSync(request, response, autoSyncMatch[1]);
    const githubHookMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/github-webhook$/);
    if (request.method === 'POST' && githubHookMatch) return await handleGithubWebhookConfig(request, response, githubHookMatch[1]);
    const actionsConfigMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/actions-hook$/);
    if (request.method === 'POST' && actionsConfigMatch) return await handleActionsHookConfig(request, response, actionsConfigMatch[1]);
    const rollbackMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/rollback$/);
    if (request.method === 'POST' && rollbackMatch) return await handleProjectRollback(request, response, rollbackMatch[1]);
    const deployConfigurationMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/deploy-configuration$/);
    if (request.method === 'GET' && deployConfigurationMatch) return await handleProjectDeployConfiguration(request, response, deployConfigurationMatch[1]);
    const envMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/environment$/);
    const envMetadataMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/environment\/metadata$/);
    if (request.method === 'GET' && envMetadataMatch) {
      const environment = findProject(store.snapshot(), envMetadataMatch[1]).environment;
      return sendJson(response, 200, { environment: environmentMetadata(environment) });
    }
    if (request.method === 'PATCH' && envMatch) return await handleProjectEnvironmentPatch(request, response, envMatch[1]);
    if (request.method === 'GET' && envMatch) return await handleProjectEnvironmentRead(request, response, envMatch[1]);
    if (request.method === 'POST' && envMatch) return await handleProjectEnvironment(request, response, envMatch[1]);
    const nginxMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/nginx$/);
    if (request.method === 'POST' && nginxMatch) return await handleAdvancedNginx(request, response, nginxMatch[1]);
    const domainsCheckMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/domains\/check$/);
    if (request.method === 'POST' && domainsCheckMatch) return await handleProjectDomainCheck(request, response, domainsCheckMatch[1]);
    const domainsVerifyMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/domains\/verify$/);
    if (request.method === 'POST' && domainsVerifyMatch) return await handleProjectDomainVerify(request, response, domainsVerifyMatch[1]);
    const edgeCheckMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/edge\/check$/);
    if (request.method === 'POST' && edgeCheckMatch) return await handleProjectEdgeCheck(request, response, edgeCheckMatch[1]);
    const domainsMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/domains$/);
    if (request.method === 'POST' && domainsMatch) return await handleProjectDomains(request, response, domainsMatch[1]);
    const logsMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/logs$/);
    if (request.method === 'GET' && logsMatch) return await handleProjectLogs(request, response, logsMatch[1]);
    const storageMatch = url.pathname.match(/^\/api\/projects\/([a-z][a-z0-9-]{0,62})\/storage$/);
    if (request.method === 'GET' && storageMatch) return await handleProjectStorage(request, response, storageMatch[1]);
    return false;
  }
  async function webhook(request, response, url) {
    const githubPushMatch = url.pathname.match(/^\/api\/webhooks\/github\/([a-z][a-z0-9-]{0,62})$/);
    if (request.method === 'POST' && githubPushMatch) return await handleGithubPush(request, response, githubPushMatch[1]);
    const actionsHookMatch = url.pathname.match(/^\/api\/webhooks\/actions\/([a-z][a-z0-9-]{0,62})$/);
    if (request.method === 'POST' && actionsHookMatch) return await handleActionsHook(request, response, actionsHookMatch[1]);
    return false;
  }

  return { request, webhook, pollProjectSources, recoverDeploymentQueue, isRestarting: slug => projectRestarts.has(slug) };
}

function normalizeDomainCheckResult(hostname, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return {
      hostname,
      resolved: [],
      expected: [],
      matched: false,
      status: 'error',
      detail: 'DNS check failed. Verify network/DNS settings and try again.',
    };
  }
  const status = ['ok', 'mismatch', 'proxied', 'unresolved', 'error'].includes(result.status) ? result.status : 'error';
  const resolved = Array.isArray(result.resolved) ? result.resolved.filter((item) => typeof item === 'string') : [];
  const expected = Array.isArray(result.expected) ? result.expected.filter((item) => typeof item === 'string') : [];
  return {
    hostname: typeof result.hostname === 'string' && result.hostname ? result.hostname : hostname,
    resolved,
    expected,
    matched: Boolean(result.matched),
    status,
    ...(['proxied', 'error'].includes(status) ? { detail: typeof result.detail === 'string' && result.detail ? result.detail.slice(0, 240) : status === 'proxied' ? 'Cloudflare Proxy is enabled. Verify can continue with Proxy enabled.' : 'DNS check failed. Verify network/DNS settings and try again.' } : {}),
    ...(status === 'proxied' || result.proxy?.detected === true ? { proxy: { detected: true, provider: result.proxy?.provider === 'Cloudflare' ? 'Cloudflare' : 'CDN' } } : {}),
  };
}

function softDomainCheckDetail(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'ETIMEOUT' || code === 'ABORT_ERR') return 'DNS check timed out. Try again in a moment.';
  if (code) return `DNS check failed (${code}). Verify network/DNS settings and try again.`;
  return 'DNS check failed. Verify network/DNS settings and try again.';
}

function publicStorageStatus(base, storage) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const raw = storage.measured === true && storage.usage && typeof storage.usage === 'object' ? storage.usage : null;
  const usage = raw ? { bytes: count(raw.bytes), items: count(raw.items), totalBytes: count(raw.totalBytes), availableBytes: count(raw.availableBytes) } : null;
  const measured = Boolean(usage) && Object.values(usage).every((value) => value !== null);
  return { ...base, state: storage.mounted === true ? 'active' : 'pending', deployed: storage.deployed === true, exists: storage.exists === true, measured, usage: measured ? usage : null, available: true, simulated: false };
}

// Sandbox and UI-demo modes have no project folder on this machine. The demo shows sample numbers, marked as simulated.

function simulatedStorageStatus(project, base, sample) {
  const deployed = Boolean(project.deployment?.activeReleaseId);
  const usage = sample && deployed ? { bytes: 48_234_496, items: 312, totalBytes: 53_687_091_200, availableBytes: 31_457_280_000 } : null;
  return { ...base, state: deployed ? 'active' : 'pending', deployed, exists: deployed, measured: Boolean(usage), usage, available: true, simulated: true };
}

function demoProjectLogLines(project, identity) {
  return [
    `# Sandbox mode: "${project.name}" ไม่ได้รันเป็น systemd service บนเครื่องนี้`,
    `# บนเครื่อง host จริง ส่วนนี้จะแสดงผลลัพธ์ล่าสุดของ: journalctl -u ${identity.service}`
  ];
}
