import { permissionsFor, resolveProjectOrganization } from './access.mjs';
import { requestContext } from './request-context.mjs';
import { NotFoundError } from './http.mjs';
import { MAX_BUILD_LOG_BYTES } from './candidate-runtime.mjs';

export function findProject(state, slug) {
  const project = state.projects.find((item) => item.slug === slug);
  if (!project) throw new NotFoundError('Project was not found.');
  return project;
}

export function publicProject(project) {
  if (!project) return project;
  const safe = structuredClone(project);
  const context = requestContext.getStore();
  if (context?.user) {
    const state = context.store.snapshot();
    const org = resolveProjectOrganization(state, project);
    safe.organizationId = org?.id ?? null;
    safe.permissions = permissionsFor(state, context.user, org?.id);
    const token = state.cliTokens?.find(item => item.id === context.cliTokenId);
    if (token) safe.permissions = safe.permissions.filter(permission => token.scopes.includes(permission));
    if ((context.user.role !== 'master' || token) && !safe.permissions.includes('logs.read')) {
      if (safe.sync) delete safe.sync.detail;
      for (const release of safe.deployment?.releases ?? []) {
        delete release.failureLog;
        delete release.events;
        delete release.failure;
      }
    }
  }
  if (safe.environment) delete safe.environment.encryptedContent;
  if (safe.autoSync) {
    delete safe.autoSync.encryptedSecret;
    delete safe.autoSync.encryptedActionsSecret;
    safe.autoSync.hasSecret = Boolean(project.autoSync.encryptedSecret);
    safe.autoSync.hasActionsSecret = Boolean(project.autoSync.encryptedActionsSecret);
  }
  return safe;
}

export function activeDomainHosts(project) {
  return [...(project.domains?.activeHosts ?? (project.domains?.syncedAt ? project.domains.hosts : []))];
}

export function markDomainsActivated(project, hosts) {
  if (!project.domains) return;
  project.domains.activeHosts = hosts ?? project.domains.activeHosts ?? [...project.domains.hosts];
  project.domains.syncedAt = project.domains.hosts.every(host => project.domains.activeHosts.includes(host)) ? new Date().toISOString() : null;
  if (project.domains.syncedAt) project.domains.syncError = null;
}

export function githubRepositoryName(repository) {
  const match = String(repository ?? '').match(/^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  return match?.[1].toLowerCase() ?? null;
}

export function projectDeploymentProgress(jobs, slug) {
  const job = jobs.findLast((item) => item.projectSlug === slug);
  if (!job) return null;
  const event = job.events?.at(-1);
  return { id: job.id, status: job.status, phase: event?.phase || null, phaseStatus: event?.status || null, updatedAt: event?.at || job.createdAt };
}

export function publicJob(job) {
  const safe = structuredClone(job);
  safe.events = (safe.events ?? []).map((event) => ({
    at: event.at,
    phase: event.phase ?? null,
    status: event.status,
    message: typeof event.message === 'string' ? event.message.slice(0, 240) : 'Deployment event recorded.'
  }));
  safe.failureLog = typeof safe.failureLog === 'string' ? safe.failureLog.slice(-MAX_BUILD_LOG_BYTES) : null;
  return safe;
}

export function findJob(state, jobId) {
  const job = state.jobs.find((item) => item.id === jobId);
  if (!job) throw new NotFoundError('Deployment job was not found.');
  return job;
}

export function appendJobEvent(job, status, message, phase = null) {
  job.events ??= [];
  job.events.push({ at: new Date().toISOString(), ...(phase ? { phase } : {}), status, message: String(message ?? 'Deployment event recorded.').slice(0, 240) });
  if (job.events.length > 80) job.events.splice(0, job.events.length - 80);
}
