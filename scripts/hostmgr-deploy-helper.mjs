#!/usr/local/bin/node
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { projectServiceUser } from './project-service-user.mjs';
import { preparePythonEnvironment, pythonSettings, pythonStartArgs, pythonUserOptions } from './python-project.mjs';
import { phpExecutable, phpSettings, phpStartArgs, phpUserOptions, preparePhpEnvironment } from './php-project.mjs';
import { mountProjectStorage, storageStatus, validateStoragePath } from './project-storage.mjs';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, chown, copyFile, cp, lchown, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createDecipheriv, createHash, randomUUID, X509Certificate } from 'node:crypto';
import { DatabaseSync } from './sqlite.mjs';
import { nodeBin, nodeMajorForProject, nodeRuntimeEnvironment } from './node-versions.mjs';
import { readNodePackageManager, assertPnpmAvailable, pnpmServiceStart, PNPM_PATH, PNPM_VERSION } from './node-package-manager.mjs';
import { withMaintenanceLease } from './maintenance-lock.mjs';
import { parseWorkerServiceState, assertWorkerStable } from './worker-health.mjs';
import { prepareWorkerActivation } from './worker-activation.mjs';
import { updateStoredPassword } from './password-config.mjs';
import { buildEdgeEvaluation, probeLoopbackHttp, probeLoopbackTls, publicEdgeResult, renderAdvancedNginx, renderUnmatchedNginx, preserveManagedTlsForChallenge, UNMATCHED_TLS_DIR } from './nginx-edge.mjs';
import { CLOUDFLARED, TUNNEL_PORTAL_TARGET, TUNNEL_SERVICE, TUNNEL_SITE_NAME, TUNNEL_USER, nginxDropIn, renderTunnelSite, tmpfilesConfig, tunnelUnit, validTunnelToken, validateTunnelRoutes } from './tunnel-host.mjs';
import { resolvePublicDomainAddresses } from './domain-dns.mjs';
import { MAIL_CONFIG_MARKER, MAIL_CONFIG_VERSION, MAIL_SENDER_LOGINS_MAP, MAIL_SUBMISSION_POLICY_MAP, MAIL_SUBMISSION_USERS_FILE, MailRequestError, assertOnlyFields, boundedInteger, buildMailPortPlan, renderDkimTables, renderDovecotConfiguration, renderMap, renderOpenDkimConfiguration, renderPostfixMain, renderPostfixMaster, renderSenderLoginMap, replacePasswdHash, submissionLogin, validDovecotHash, validateMailProjectSlug, validateMailboxPassword } from './mail-host-config.mjs';
import { DELIVERY_HOURS_DEFAULT, DELIVERY_HOURS_MAX, DELIVERY_LIMIT_DEFAULT, DELIVERY_LIMIT_MAX, DELIVERY_LOG_LINES_MAX, createDeliveryCollector, createQueueSummary } from './mail-delivery-log.mjs';
import { MAIL_MESSAGE_MAX_BYTES, MaildirError, appendMailMessage, deleteMailMessage, flagMailMessage, listMailFolders, listMailMessages, moveMailMessage, readMailMessage } from './maildir-store.mjs';

const MAX_REQUEST_BYTES = 16 * 1024;
const PROJECT_ROOT = '/var/lib/dashboard-portal/projects';
const STATE_DATABASE_PATH = '/var/lib/dashboard-portal/state.sqlite';
const RUNTIME_ROOT = '/srv/hostmgr/projects';
const ENVIRONMENT_ROOT = '/etc/hostmgr/projects';
const ACME_ROOT = '/var/lib/hostmgr/acme';
const DOCKER_CONFIG_ROOT = '/var/lib/hostmgr/docker-client';
const NGINX_AVAILABLE = '/etc/nginx/sites-available';
const NGINX_ENABLED = '/etc/nginx/sites-enabled';
const CONFIG_PATH = '/etc/dashboard-portal/dashboard-portal.env';
const NPM = '/usr/local/bin/npm';
const BUN = '/usr/local/bin/bun';
const DOCKER = '/usr/bin/docker';
const MAIL_ROOT = '/etc/hostmgr/mail';
const MAIL_INSTALL_MARKER = `${MAIL_ROOT}/.portal-installed`;
const MAIL_POSTFIX_ROOT = '/etc/postfix/hostmgr';
const MAIL_DOMAINS = `${MAIL_POSTFIX_ROOT}/domains`;
const MAIL_MAILBOXES = `${MAIL_POSTFIX_ROOT}/mailboxes`;
const MAIL_USERS = `${MAIL_ROOT}/users`;
const MAIL_SASL = `${MAIL_ROOT}/sasl_passwd`;
const MAIL_SUBMISSION_USERS = MAIL_SUBMISSION_USERS_FILE;
const MAIL_SENDER_LOGINS = MAIL_SENDER_LOGINS_MAP;
// Delivery reports read Postfix's own log lines from journald, never a file the Portal names.
const POSTFIX_LOG_IDENTIFIERS = ['postfix/cleanup', 'postfix/qmgr', 'postfix/smtp', 'postfix/relay', 'postfix/lmtp', 'postfix/local', 'postfix/virtual', 'postfix/error', 'postfix/retry', 'postfix/discard'];
const MAIL_LOG_READ_TIMEOUT_MS = 20_000;
const MAIL_VMAIL_ROOT = '/var/vmail';
const MAIL_DKIM_ROOT = '/etc/opendkim/keys';
const MAIL_CERTIFICATE = '/etc/letsencrypt/live/hostmgr-mail';
// The Portal writes a message it wants stored (a Sent copy) here; the helper reads it by reference.
const MAIL_SPOOL_ROOT = '/var/lib/dashboard-portal/mail-outbox';
const PORTAL_USER = 'dashboardportal';
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
const TUNNEL_ROOT = '/etc/hostmgr/tunnel';
const TUNNEL_ENVIRONMENT = `${TUNNEL_ROOT}/token.env`;
const TUNNEL_ROUTES = `${TUNNEL_ROOT}/routes.json`;
const TUNNEL_SITE = `${NGINX_AVAILABLE}/${TUNNEL_SITE_NAME}`;
const TUNNEL_SITE_ENABLED = `${NGINX_ENABLED}/${TUNNEL_SITE_NAME}`;
const TUNNEL_UNIT_FILE = `/etc/systemd/system/${TUNNEL_SERVICE}`;
const TUNNEL_TMPFILES = '/etc/tmpfiles.d/strckro-tunnel.conf';
const TUNNEL_NGINX_DROP_IN = '/etc/systemd/system/nginx.service.d/strckro-tunnel.conf';
const PORTAL_PROXY_SNIPPET = '/etc/nginx/snippets/strckro-proxy.conf';
const PORTAL_LIMITS_CONF = '/etc/nginx/conf.d/strckro-limits.conf';
const CLOUDFLARE_KEYRING = '/usr/share/keyrings/cloudflare-main.gpg';
const CLOUDFLARE_APT_LIST = '/etc/apt/sources.list.d/cloudflared.list';
// A very large storage folder must not keep the helper busy: counting gives up and the Portal says so.
const STORAGE_MEASURE_TIMEOUT_MS = 20_000;

const args = parseArgs(process.argv.slice(2));
const socketPath = args.socket;
if (!socketPath) throw new Error('The helper socket path is required.');

await mkdir(basename(socketPath) === socketPath ? '.' : socketPath.slice(0, socketPath.lastIndexOf('/')), { recursive: true, mode: 0o750 });
await rm(socketPath, { force: true });
const server = createServer({ allowHalfOpen: true }, (socket) => handleSocket(socket));
server.listen(socketPath, async () => {
  const groupId = await lookupGroupId('dashboardportal');
  const socketDirectory = socketPath.slice(0, socketPath.lastIndexOf('/'));
  await chown(socketDirectory, 0, groupId);
  await chmod(socketDirectory, 0o750);
  await chown(socketPath, 0, groupId);
  await chmod(socketPath, 0o660);
});

function handleSocket(socket) {
  let body = '';
  let handled = false;
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  socket.on('data', async (chunk) => {
    if (handled) return;
    body += chunk;
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) return socket.destroy();
    const boundary = body.indexOf('\n');
    if (boundary < 0) return;
    handled = true;
    try {
      const request = JSON.parse(body.slice(0, boundary));
      const result = await withMaintenanceLease(() => dispatch(request));
      socket.end(`${JSON.stringify({ ok: true, ...result })}\n`);
    } catch (error) {
      // Only bounded, redacted project build output may cross this boundary.
      // Every other helper failure remains a static message.
      const response = { ok: false, error: safeError(error) };
      if (error instanceof HelperError && error.buildOutput) response.buildOutput = error.buildOutput;
      if (error instanceof HelperError && error.code) response.code = error.code;
      socket.end(`${JSON.stringify(response)}\n`);
    }
  });
}

async function dispatch(request) {
  if (!request || typeof request !== 'object') throw new HelperError('Invalid helper request.');
  if (request.operation === 'install-tool') return installTool(request.tool);
  if (request.operation === 'activate-project') return thenTunnel(activateProject(request.slug, request.releaseId));
  if (request.operation === 'restart-project') return restartProject(request.slug, request.releaseId);
  if (request.operation === 'stop-project') return stopProject(request.slug);
  if (request.operation === 'start-project') return startProject(request.slug);
  if (request.operation === 'sync-project-domains') return thenTunnel(syncProjectDomains(request.slug, request.hosts, request.nginxDirectives));
  if (request.operation === 'remove-project-domains') return removeProjectDomains(request.slug);
  if (request.operation === 'delete-project') {
    const result = await deleteProject(request.slug);
    await dropTunnelRoutes(request.slug);
    return result;
  }
  if (request.operation === 'tunnel-apply') return applyTunnel(request.routes, request.token);
  if (request.operation === 'tunnel-remove') return removeTunnel();
  if (request.operation === 'tunnel-status') return tunnelStatus();
  if (request.operation === 'set-admin-password') return setAdminPassword(request.password);
  if (request.operation === 'read-project-log') return readProjectLog(request.slug, request.lines);
  if (request.operation === 'project-runtime-status') return projectRuntimeStatus(request.slug);
  if (request.operation === 'project-storage-status') return projectStorageStatus(request.slug);
  if (request.operation === 'inspect-project-edge') return inspectProjectEdge(request.slug, request.hostname);
  if (request.operation === 'mail-port-readiness') return mailPortReadiness();
  if (request.operation === 'configure-mail') return configureMail();
  if (request.operation === 'authenticate-mailbox') return authenticateMailbox(request);
  if (request.operation === 'sync-mail-submission-policy') return syncMailSubmissionPolicy();
  if (request.operation === 'create-mailbox') return createMailbox(request.domain, request.localPart, request.password);
  if (request.operation === 'delete-mailbox') return deleteMailbox(request.domain, request.localPart);
  if (request.operation === 'remove-mail-domain') return removeMailDomain(request.domain, request.force === true);
  if (request.operation === 'sync-mail-domains') return syncMailDomains();
  if (request.operation === 'mail-folders') return mailboxOperation(request, async (root) => ({ folders: await listMailFolders(root) }));
  if (request.operation === 'mail-list') return mailboxOperation(request, (root) => listMailMessages(root, request.folder, { offset: request.offset, limit: request.limit }));
  if (request.operation === 'mail-read') return mailboxOperation(request, (root) => readMailMessage(root, request.folder, request.id, request.offset));
  if (request.operation === 'mail-flag') return mailboxOperation(request, (root) => flagMailMessage(root, request.folder, request.id, { seen: request.seen, flagged: request.flagged, answered: request.answered }));
  if (request.operation === 'mail-move') return mailboxOperation(request, async (root) => moveMailMessage(root, request.folder, request.id, request.target, { own: await vmailOwner() }));
  if (request.operation === 'mail-delete') return mailboxOperation(request, (root) => deleteMailMessage(root, request.folder, request.id));
  if (request.operation === 'mail-store') return mailboxOperation(request, (root) => storeSpooledMessage(root, request.folder, request.spool, request.flags));
  if (request.operation === 'set-mailbox-password') return setMailboxPassword(request);
  if (request.operation === 'mail-delivery') return mailDeliveryReport(request);
  if (request.operation === 'mail-queue-summary') return mailQueueSummary(request);
  if (request.operation === 'create-submission-credential') return createSubmissionCredential(request);
  if (request.operation === 'revoke-submission-credential') return revokeSubmissionCredential(request);
  throw new HelperError('Unsupported helper operation.');
}

async function readProjectLog(slug, lines) {
  const project = await loadProject(slug);
  const identity = projectIdentity(slug);
  const count = Number.isInteger(lines) && lines > 0 && lines <= 200 ? lines : 150;
  if (project.runtime === 'docker-compose') {
    const current = await readlink(identity.current).catch(() => null);
    if (!current) return { lines: [] };
    const output = await runDockerCompose(project, current, ['logs', '--tail', String(count), '--no-color'], { failure: 'Could not read the project log.' }).catch(() => '');
    return { lines: output.split('\n').filter(Boolean).slice(-count).map((line) => line.slice(0, 1000)) };
  }
  const output = await run('/usr/bin/journalctl', ['-u', identity.service, '-n', String(count), '--no-pager', '-o', 'short-iso'], { failure: 'Could not read the project log.' }).catch(() => '');
  return { lines: output.split('\n').filter(Boolean).slice(-count).map((line) => line.slice(0, 1000)) };
}

async function projectRuntimeStatus(slug) {
  const project = await loadProject(slug);
  const identity = projectIdentity(slug);
  if (project.service?.enabled === false) return { state: 'off' };
  if (project.serviceType === 'worker') {
    const state = await readWorkerState(identity);
    return { state: state.active === 'active' && state.substate === 'running' && Number.isInteger(state.pid) && state.pid > 0 ? 'active' : 'down' };
  }
  if (project.runtime === 'docker-compose') {
    const current = await readlink(identity.current).catch(() => null);
    if (!current) return { state: 'down' };
    const running = await runDockerCompose(project, current, ['ps', '--status', 'running', '--services'], { failure: 'Could not read the project runtime status.' }).catch(() => '');
    const serviceIsRunning = running.split('\n').some((service) => service.trim() === project.composeService);
    if (!serviceIsRunning) return { state: 'down' };
  } else {
    const active = await run('/usr/bin/systemctl', ['is-active', '--quiet', identity.service], { failure: 'Could not read the project runtime status.' }).then(() => true).catch(() => false);
    if (!active) return { state: 'down' };
  }
  if (project.healthCheckEnabled !== false && !await healthCheck(project.port, project.healthCheckPath ?? '/')) return { state: 'down' };
  return { state: 'active' };
}

// Read-only. Root reads metadata; counting the folder runs as the project's own user (see scripts/project-storage.mjs).
async function projectStorageStatus(slug) {
  const project = await loadProject(slug);
  const identity = projectIdentity(slug);
  const asProject = async () => {
    if (identity.uid == null) {
      identity.gid = Number(await run('/usr/bin/id', ['-g', identity.user]));
      identity.uid = Number(await run('/usr/bin/id', ['-u', identity.user]));
    }
    return { cwd: identity.root, uid: identity.uid, gid: identity.gid, timeout: STORAGE_MEASURE_TIMEOUT_MS, failure: 'The project storage could not be measured.' };
  };
  const runAsProject = async (command, commandArguments) => run(command, commandArguments, await asProject());
  const scanAsProject = async (command, commandArguments, onLine) => streamLines(command, commandArguments, await asProject(), onLine);
  const currentRelease = await readlink(identity.current).catch(() => null);
  return { storage: await storageStatus({ identity, storagePath: project.storagePath, currentRelease, scanAsProject, runAsProject }) };
}

// Runs a command and hands its output over one line at a time, so a very long listing is never held in memory.
// `maxLineLength` stops a command whose output never ends a line; `okCodes` lists
// the exit codes that still mean success (journalctl may exit 1 when nothing matched).
function streamLines(command, commandArguments, { failure = 'A required host operation failed.', maxLineLength = Number.POSITIVE_INFINITY, okCodes = [0], ...spawnOptions }, onLine) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(command, commandArguments, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], ...spawnOptions }); }
    catch { reject(new HelperError(failure)); return; }
    let pending = '';
    let broken = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (broken) return;
      pending += chunk;
      try {
        for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          onLine(line);
        }
        if (pending.length > maxLineLength) throw new Error('line too long');
      } catch { broken = true; child.kill('SIGKILL'); }
    });
    child.stderr.resume();
    child.once('error', () => reject(new HelperError(failure)));
    child.once('close', (code) => (okCodes.includes(code) && !broken && pending === '' ? resolve() : reject(new HelperError(failure))));
  });
}

async function restartProject(slug, releaseId) {
  const project = await loadProject(slug);
  validateReleaseId(releaseId);
  if (project.runtime === 'docker-compose') throw new HelperError('Restart is available for native systemd projects only.');
  if (project.service?.enabled === false) throw new HelperError('The project is turned off. Turn it on before restarting.');
  if (project.deployment?.activeReleaseId !== releaseId || ['deploying', 'rolling_back', 'awaiting_activation'].includes(project.deployment.state)) throw new HelperError('The active release changed or another deployment operation is running. Refresh before restarting.');
  const identity = projectIdentity(slug);
  const current = await readlink(identity.current).catch(() => null);
  if (current !== join(identity.releases, releaseId)) throw new HelperError('The running release does not match the active release. Inspect deployment logs before restarting.');
  // Keep the deployed unit, release and ENV intact. Saved ENV belongs to the
  // next build/deployment, which may compile those values into its output.
  await run('/usr/bin/systemctl', ['restart', identity.service], { failure: 'The project service could not be restarted.' });
  await checkWorkerProcess(identity);
  if (project.serviceType !== 'worker' && project.healthCheckEnabled !== false) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await healthCheck(project.port, project.healthCheckPath ?? '/')) return { state: 'active', releaseId };
      await delay(250);
    }
    throw new HelperError('The restarted process did not pass its configured HTTP health check. Inspect the project logs.');
  }
  return { state: 'active', releaseId };
}

// Owner-initiated off/on. "Off" survives a reboot: systemd units are disabled, Compose
// containers are removed (images, volumes, releases, ENV, storage and Nginx stay untouched).
// The unit or Compose project name is always derived from the slug, never from the request.
async function stopProject(slug) {
  const project = await loadProject(slug);
  if (['deploying', 'rolling_back', 'awaiting_activation'].includes(project.deployment?.state)) throw new HelperError('Another deployment operation is running. Wait for it to finish before turning the project off.');
  const identity = projectIdentity(slug);
  if (project.runtime === 'docker-compose') {
    const current = await readlink(identity.current).catch(() => null);
    if (current) await runDockerCompose(project, current, ['down', '--remove-orphans'], { timeout: 120_000, failure: 'The project containers could not be stopped.' });
    return { state: 'off' };
  }
  // A project that was never activated has no unit to turn off.
  if (!await exists(identity.unitFile)) return { state: 'off' };
  await run('/usr/bin/systemctl', ['disable', '--now', identity.service], { failure: 'The project service could not be turned off.' });
  return { state: 'off' };
}

async function startProject(slug) {
  const project = await loadProject(slug);
  const releaseId = project.deployment?.activeReleaseId;
  if (!releaseId) throw new HelperError('The project has no active release to start.');
  validateReleaseId(releaseId);
  if (['deploying', 'rolling_back', 'awaiting_activation'].includes(project.deployment.state)) throw new HelperError('Another deployment operation is running. Wait for it to finish before turning the project on.');
  const identity = projectIdentity(slug);
  const current = await readlink(identity.current).catch(() => null);
  if (current !== join(identity.releases, releaseId)) throw new HelperError('The installed release does not match the active release. Inspect deployment logs before turning the project on.');
  if (project.runtime === 'docker-compose') {
    await runDockerCompose(project, current, ['up', '--detach', '--remove-orphans'], { timeout: 600_000, failure: 'Docker Compose could not start the project.' });
  } else {
    await run('/usr/bin/systemctl', ['enable', identity.service], { failure: 'The project systemd service could not be enabled.' });
    await run('/usr/bin/systemctl', ['start', identity.service], { failure: 'The project service could not be started.' });
    await checkWorkerProcess(identity);
  }
  if (project.serviceType !== 'worker' && project.healthCheckEnabled !== false) {
    const deadline = Date.now() + 30_000;
    let healthy = false;
    while (!healthy && Date.now() < deadline) {
      healthy = await healthCheck(project.port, project.healthCheckPath ?? '/');
      if (!healthy) await delay(250);
    }
    if (!healthy) throw new HelperError('The started project did not pass its configured HTTP health check. Inspect the project logs.');
  }
  return { state: 'active', releaseId };
}

async function setAdminPassword(password) {
  try {
    await updateStoredPassword(password, CONFIG_PATH);
    return {};
  } catch {
    throw new HelperError('Dashboard password could not be updated.');
  }
}

async function installTool(tool) {
  if (tool === 'pnpm') {
    // Only an explicit Setup install request enters this branch. The Portal
    // installer, updater and project deploy never install a package manager.
    await run(NPM, ['install', '--global', '--prefix', '/usr/local', '--ignore-scripts', '--engine-strict', '--no-audit', '--no-fund', `pnpm@${PNPM_VERSION}`], { cwd: '/tmp', timeout: 300_000, failure: 'pnpm installation failed. pnpm 11 requires Node 22.13 or newer.' });
    const version = await run(PNPM_PATH, ['--config.manage-package-manager-versions=false', '--config.pm-on-fail=error', '--config.verify-deps-before-run=false', '--version'], { cwd: '/tmp' });
    if (version.trim() !== PNPM_VERSION) throw new HelperError('Installed pnpm version did not match the requested version.');
    return { version: version.trim() };
  }
  const packages = { nginx: ['nginx'], certbot: ['certbot', 'python3-certbot-nginx'], git: ['git'], docker: ['docker.io', 'docker-compose-v2'], mail: ['postfix', 'dovecot-imapd', 'dovecot-lmtpd', 'opendkim', 'opendkim-tools'] };
  if (!Object.hasOwn(packages, tool)) throw new HelperError('Unsupported tool installation request.');
  if (tool === 'mail' && !await exists(MAIL_INSTALL_MARKER) && (await exists('/etc/postfix/main.cf') || await exists('/etc/dovecot'))) {
    throw new HelperError('Existing mail configuration was found. Portal will not take it over automatically.');
  }
  const env = tool === 'mail' ? { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } : undefined;
  await run('/usr/bin/apt-get', ['update'], { timeout: 180_000, env });
  await run('/usr/bin/apt-get', ['install', '-y', '--no-install-recommends', ...packages[tool]], { timeout: 300_000, env });
  if (tool === 'mail') {
    await mkdir(MAIL_ROOT, { recursive: true, mode: 0o750 });
    await chmod(MAIL_ROOT, 0o750);
    await writeFile(MAIL_INSTALL_MARKER, 'Installed by Dashboard Portal. Managed mail configuration may replace package defaults.\n', { mode: 0o640 });
    await chmod(MAIL_INSTALL_MARKER, 0o640);
  }
  return { version: 'Installed' };
}

async function mailPortReadiness() {
  const unknown = (source, detail) => ({ scope: 'local-firewall', checkedAt: new Date().toISOString(), externalReachability: 'unverified', ports: [25, 587, 993].map((port) => ({ port, status: 'unknown', source, detail })) });
  if (!await exists('/usr/sbin/ufw')) return unknown('firewall-unmanaged', 'UFW is not installed; Portal will not expose this port automatically.');
  const output = await run('/usr/sbin/ufw', ['status'], { failure: 'Could not inspect the host firewall.' }).catch(() => null);
  if (!output) return unknown('ufw-unavailable', 'Could not read UFW policy.');
  if (/^Status:\s*inactive/im.test(output)) {
    return { scope: 'local-firewall', checkedAt: new Date().toISOString(), externalReachability: 'unverified', ports: [25, 587, 993].map((port) => ({ port, status: 'allowed', source: 'ufw-inactive', detail: 'UFW is inactive; provider/network firewall is still unverified.' })) };
  }
  if (!/^Status:\s*active/im.test(output)) return unknown('ufw-unknown', 'UFW did not report an active or inactive policy.');
  const ports = [25, 587, 993].map((port) => {
    const allowed = new RegExp(`^\\s*${port}(?:/tcp)?\\s+ALLOW\\s+`, 'im').test(output);
    const blocked = new RegExp(`^\\s*${port}(?:/tcp)?\\s+(?:DENY|REJECT)\\s+`, 'im').test(output);
    if (allowed) return { port, status: 'allowed', source: 'ufw', detail: 'Allowed by UFW; provider/network firewall is still unverified.' };
    if (blocked) return { port, status: 'blocked', source: 'ufw', detail: 'Blocked by UFW.' };
    return { port, status: 'blocked', source: 'ufw-default', detail: 'No matching UFW allow rule was found.' };
  });
  return { scope: 'local-firewall', checkedAt: new Date().toISOString(), externalReachability: 'unverified', ports };
}

async function configureMail() {
  await assertMailInstallation();
  const mail = await readManagedMailState();
  assertMailActivationReady(mail);
  let plan = validatedMailPlan(mail);
  const vmail = await ensureVmailAccount();
  let certificate = null;
  let certificateNotice = null;
  if (plan.needsPublicCertificate) {
    try { certificate = await issueMailCertificate(mail.hostname); }
    catch {
      plan = { ...plan, inbound: { smtp: false, submission: false, imaps: false }, needsPublicCertificate: false, disabledPorts: [25, 587, 993] };
      certificateNotice = 'Mail services remain loopback-only because a public TLS certificate could not be issued.';
    }
  }
  await mkdir(MAIL_ROOT, { recursive: true, mode: 0o750 });
  await chmod('/etc/hostmgr', 0o711);
  await chown(MAIL_ROOT, 0, await lookupGroupId('dovecot'));
  await chmod(MAIL_ROOT, 0o750);
  await mkdir(MAIL_POSTFIX_ROOT, { recursive: true, mode: 0o755 });
  await mkdir(MAIL_VMAIL_ROOT, { recursive: true, mode: 0o750 });
  await chown(MAIL_VMAIL_ROOT, vmail.uid, vmail.gid);
  await chmod(MAIL_VMAIL_ROOT, 0o750);
  await writeFile('/etc/mailname', `${mail.hostname}\n`, { mode: 0o644 });
  await writeMailMaps(mail);
  await writeDkimMaterial(mail);
  await writeRelayCredentials(mail);
  await writeFile('/etc/postfix/main.cf', renderPostfixMain({ hostname: mail.hostname, domains: mail.domains.map((item) => item.domain), outboundMode: mail.outboundMode, relay: mail.relay, plan, certificate, vmail }), { mode: 0o644 });
  await writeFile('/etc/postfix/master.cf', renderPostfixMaster(plan), { mode: 0o644 });
  await writeFile('/etc/dovecot/conf.d/99-hostmgr-mail.conf', renderDovecotConfiguration({ plan, certificate, vmail }), { mode: 0o640 });
  await writeFile('/etc/opendkim.conf', renderOpenDkimConfiguration(), { mode: 0o644 });
  await run('/usr/sbin/postfix', ['check'], { failure: 'Postfix configuration validation failed.' });
  await run('/usr/bin/systemctl', ['enable', 'opendkim', 'dovecot', 'postfix'], { failure: 'Mail services could not be enabled.' });
  await run('/usr/bin/systemctl', ['restart', 'opendkim', 'dovecot', 'postfix'], { failure: 'Mail services could not be restarted with the managed configuration.' });
  return { inbound: plan.inbound, externalReachability: plan.externalReachability, notice: certificateNotice, configVersion: MAIL_CONFIG_VERSION };
}

async function authenticateMailbox(request) {
  assertOnlyFields(request, ['operation', 'domain', 'localPart', 'password']);
  await assertMailInstallation();
  const address = `${validateMailLocalPart(request.localPart)}@${validateMailDomain(request.domain)}`;
  const password = request.password;
  if (typeof password !== 'string' || !password.length || password.length > 128 || /[\r\n\0]/.test(password)) {
    return { authenticated: false };
  }
  try {
    await run('/usr/bin/doveadm', ['auth', 'test', '-x', 'service=imap', address], {
      input: `${password}\n`, timeout: 10_000, failure: 'Mailbox authentication unavailable.'
    });
    return { authenticated: true };
  } catch (error) {
    if (error.commandOutput?.includes(' auth failed')) return { authenticated: false };
    throw new HelperError('Mailbox authentication unavailable.');
  }
}

let submissionPolicyWrite = Promise.resolve();
function writeMailSubmissionPolicy() {
  const write = async () => {
    const { mailboxes } = await readManagedMailState();
    const entries = mailboxes.filter((item) => item.sendEnabled === false)
      .map((item) => `${item.localPart}@${item.domain} REJECT Sending is disabled for this mailbox`);
    // Build the hash database beside its final path and replace it atomically.
    const temporary = `${MAIL_SUBMISSION_POLICY_MAP}.${randomUUID()}`;
    try {
      await writeFile(temporary, renderMap(entries), { mode: 0o644 });
      await rebuildPostfixMap(temporary);
      await rename(`${temporary}.db`, `${MAIL_SUBMISSION_POLICY_MAP}.db`);
      await rename(temporary, MAIL_SUBMISSION_POLICY_MAP);
    } finally {
      await rm(temporary, { force: true });
      await rm(`${temporary}.db`, { force: true });
    }
  };
  submissionPolicyWrite = submissionPolicyWrite.then(write, write);
  return submissionPolicyWrite;
}

async function syncMailSubmissionPolicy() {
  await assertMailInstallation();
  const master = await readFile('/etc/postfix/master.cf', 'utf8');
  if (!master.includes(MAIL_CONFIG_MARKER)) throw new HelperError('Apply the mail configuration again before changing mailbox policy.');
  await writeMailSubmissionPolicy();
  await run('/usr/bin/systemctl', ['reload', 'postfix'], { failure: 'Postfix could not reload the mailbox policy.' });
  return {};
}

async function createMailbox(domain, localPart, password) {
  await assertMailInstallation();
  const mail = await readManagedMailState();
  const safeDomain = validateMailDomain(domain);
  const safeLocalPart = validateMailLocalPart(localPart);
  if (!mail.domains.some((item) => item.domain === safeDomain)) throw new HelperError('Mail domain is not configured.');
  validateMailboxPassword(password);
  const address = `${safeLocalPart}@${safeDomain}`;
  const users = await readTextOrEmpty(MAIL_USERS);
  if (users.split('\n').some((line) => line.startsWith(`${address}:`))) throw new HelperError('Mailbox already exists.');
  const vmail = await ensureVmailAccount();
  const hash = await hashMailPassword(password);
  const domainRoot = join(MAIL_VMAIL_ROOT, safeDomain);
  await mkdir(domainRoot, { recursive: true, mode: 0o750 });
  const domainDirectory = await open(domainRoot, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    await domainDirectory.chown(0, vmail.gid);
    await domainDirectory.chmod(0o750);
  } finally {
    await domainDirectory.close();
  }
  await writeFile(MAIL_USERS, `${users.replace(/\s*$/, '')}${users.trim() ? '\n' : ''}${address}:${hash}:${vmail.uid}:${vmail.gid}::${MAIL_VMAIL_ROOT}/${safeDomain}/${safeLocalPart}::\n`, { mode: 0o640 });
  await chown(MAIL_USERS, 0, await lookupGroupId('dovecot'));
  await chmod(MAIL_USERS, 0o640);
  await addMailboxMap(address);
  await writeSenderLoginMap(mail);
  await writeMailSubmissionPolicy();
  const home = join(domainRoot, safeLocalPart);
  await mkdir(join(home, 'Maildir'), { recursive: true, mode: 0o750 });
  await chown(home, vmail.uid, vmail.gid);
  await chown(join(home, 'Maildir'), vmail.uid, vmail.gid);
  await chmod(home, 0o750);
  await chmod(join(home, 'Maildir'), 0o750);
  await run('/usr/bin/systemctl', ['reload', 'dovecot', 'postfix'], { failure: 'Mailbox services could not be reloaded.' });
  return { address };
}

async function deleteMailbox(domain, localPart) {
  await assertMailInstallation();
  const address = `${validateMailLocalPart(localPart)}@${validateMailDomain(domain)}`;
  const users = await readTextOrEmpty(MAIL_USERS);
  const nextUsers = users.split('\n').filter((line) => line && !line.startsWith(`${address}:`));
  if (nextUsers.length === users.split('\n').filter(Boolean).length) throw new HelperError('Mailbox was not found.');
  await writeFile(MAIL_USERS, renderMap(nextUsers), { mode: 0o640 });
  const maps = (await readTextOrEmpty(MAIL_MAILBOXES)).split('\n').filter((line) => line && !line.startsWith(`${address} `));
  await writeFile(MAIL_MAILBOXES, renderMap(maps), { mode: 0o644 });
  await rebuildPostfixMap(MAIL_MAILBOXES, 0o644);
  await writeSenderLoginMap(await readManagedMailState().catch(() => null));
  await run('/usr/bin/systemctl', ['reload', 'dovecot', 'postfix'], { failure: 'Mailbox services could not be reloaded.' });
  return { address };
}

// doveadm reads the password and its confirmation from stdin, never from its arguments.
async function hashMailPassword(password) {
  const hash = await run('/usr/bin/doveadm', ['pw', '-s', 'SHA512-CRYPT'], {
    input: `${password}\n${password}\n`,
    failure: 'Mailbox password could not be secured.'
  });
  if (!validDovecotHash(hash)) throw new HelperError('Mailbox password could not be secured.');
  return hash;
}

// A Dovecot password file is replaced in one rename, so Dovecot never reads half of it.
async function writeDovecotFile(path, content) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o640, flag: 'wx' });
    await chown(temporary, 0, await lookupGroupId('dovecot'));
    await chmod(temporary, 0o640);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error instanceof HelperError ? error : new HelperError('Mail password file could not be written.');
  }
}

// Same password policy and hashing as create-mailbox; only the hash of the one line changes.
async function setMailboxPassword(request) {
  assertOnlyFields(request, ['operation', 'domain', 'localPart', 'password']);
  await assertMailInstallation();
  const address = `${validateMailLocalPart(request.localPart)}@${validateMailDomain(request.domain)}`;
  const password = validateMailboxPassword(request.password);
  const users = await readTextOrEmpty(MAIL_USERS);
  if (!users.split('\n').some((line) => line.startsWith(`${address}:`))) throw new HelperError('Mailbox was not found.', null, 'not_found');
  const hash = await hashMailPassword(password);
  // Read again: the file may have changed while doveadm ran.
  const next = replacePasswdHash(await readTextOrEmpty(MAIL_USERS), address, hash);
  if (!next) throw new HelperError('Mailbox was not found.', null, 'not_found');
  await writeDovecotFile(MAIL_USERS, next);
  await run('/usr/bin/systemctl', ['reload', 'dovecot'], { failure: 'Mailbox services could not be reloaded.' });
  return { address };
}

// Delivery state of recent mail this one mailbox sent. Postfix log lines are read
// from journald and parsed here; only records whose envelope sender is this
// mailbox's address leave the helper, and only their parsed fields.
async function mailDeliveryReport(request) {
  assertOnlyFields(request, ['operation', 'domain', 'localPart', 'limit', 'sinceHours']);
  const limit = boundedInteger(request.limit, { min: 1, max: DELIVERY_LIMIT_MAX, fallback: DELIVERY_LIMIT_DEFAULT, label: 'Limit' });
  const hours = boundedInteger(request.sinceHours, { min: 1, max: DELIVERY_HOURS_MAX, fallback: DELIVERY_HOURS_DEFAULT, label: 'Time window' });
  return mailboxOperation(request, async () => {
    const sender = `${validateMailLocalPart(request.localPart)}@${validateMailDomain(request.domain)}`;
    const now = Date.now();
    const since = now - hours * 60 * 60 * 1000;
    const collector = createDeliveryCollector({ sender, since, limit, now });
    const args = ['--no-pager', '--quiet', '--output=short-unix', `--since=@${Math.floor(since / 1000)}`, `--lines=${DELIVERY_LOG_LINES_MAX}`, ...POSTFIX_LOG_IDENTIFIERS.flatMap((name) => ['-t', name])];
    await streamLines('/usr/bin/journalctl', args, { timeout: MAIL_LOG_READ_TIMEOUT_MS, maxLineLength: 64 * 1024, okCodes: [0, 1], failure: 'The mail log could not be read.' }, (line) => collector.push(line));
    const report = collector.result();
    return { address: sender, since: new Date(since).toISOString(), records: report.records, truncated: report.truncated };
  });
}

// Counts only. postqueue -j lists every message with its addresses; none of them is returned.
async function mailQueueSummary(request) {
  assertOnlyFields(request, ['operation']);
  await assertMailInstallation();
  const summary = createQueueSummary({ now: Date.now() });
  await streamLines('/usr/sbin/postqueue', ['-j'], { timeout: MAIL_LOG_READ_TIMEOUT_MS, maxLineLength: 1024 * 1024, failure: 'The mail queue could not be read.' }, (line) => summary.push(line));
  return summary.result();
}

// A project credential may only be provisioned on a host whose generated
// configuration enforces sender addresses and has the submission passdb; otherwise
// the login could send as anyone.
async function assertSubmissionConfigurationActive() {
  const main = await readTextOrEmpty('/etc/postfix/main.cf');
  const master = await readTextOrEmpty('/etc/postfix/master.cf');
  const dovecot = await readTextOrEmpty('/etc/dovecot/conf.d/99-hostmgr-mail.conf');
  const current = [main, master, dovecot].every((text) => text.split('\n').includes(MAIL_CONFIG_MARKER));
  if (!current || !master.includes('smtpd_sender_restrictions=reject_authenticated_sender_login_mismatch') || !main.includes(`smtpd_sender_login_maps = hash:${MAIL_SENDER_LOGINS}`) || !dovecot.includes(MAIL_SUBMISSION_USERS)) {
    throw new HelperError('Apply the mail configuration again before creating project SMTP credentials.');
  }
  if (!/^submission inet /m.test(master)) throw new HelperError('Project SMTP needs the submission port (587) enabled on this host.');
}

// The Portal stores the credential (project, From address) first; the helper takes
// those from the stored state, never from the request, and receives only the password.
async function createSubmissionCredential(request) {
  assertOnlyFields(request, ['operation', 'projectSlug', 'password']);
  await assertMailInstallation();
  const projectSlug = validateMailProjectSlug(request.projectSlug);
  const password = validateMailboxPassword(request.password);
  const mail = await readManagedMailState();
  const credential = mail.submissionCredentials.find((item) => item.projectSlug === projectSlug);
  if (!credential) throw new HelperError('Project SMTP credential was not found.', null, 'not_found');
  await assertSubmissionConfigurationActive();
  const hash = await hashMailPassword(password);
  const lines = (await readTextOrEmpty(MAIL_SUBMISSION_USERS)).split('\n').filter((line) => line && line.split(':', 1)[0] !== credential.login);
  lines.push(`${credential.login}:${hash}`);
  await writeDovecotFile(MAIL_SUBMISSION_USERS, renderMap(lines));
  await writeSenderLoginMap(mail);
  await run('/usr/bin/systemctl', ['reload', 'dovecot', 'postfix'], { failure: 'Mail services could not be reloaded.' });
  return { login: credential.login, from: credential.from };
}

async function revokeSubmissionCredential(request) {
  assertOnlyFields(request, ['operation', 'projectSlug']);
  await assertMailInstallation();
  const login = submissionLogin(request.projectSlug);
  const mail = await readManagedMailState();
  const lines = (await readTextOrEmpty(MAIL_SUBMISSION_USERS)).split('\n').filter((line) => line && line.split(':', 1)[0] !== login);
  await writeDovecotFile(MAIL_SUBMISSION_USERS, renderMap(lines));
  await writeSenderLoginMap(mail, { exclude: login });
  await run('/usr/bin/systemctl', ['reload', 'dovecot', 'postfix'], { failure: 'Mail services could not be reloaded.' });
  return { login };
}

// Rebuilt from what exists on the host: mailbox addresses from the Dovecot user file,
// project logins from the submission file, each project's From address from the state.
async function writeSenderLoginMap(mail, { exclude = null } = {}) {
  await mkdir(MAIL_POSTFIX_ROOT, { recursive: true, mode: 0o755 });
  const mailboxes = (await readTextOrEmpty(MAIL_USERS)).split('\n').map((line) => line.split(':', 1)[0]).filter((address) => /^[^\s@,]+@[^\s@,]+$/.test(address));
  const provisioned = new Set((await readTextOrEmpty(MAIL_SUBMISSION_USERS)).split('\n').map((line) => line.split(':', 1)[0]).filter(Boolean));
  const credentials = (mail?.submissionCredentials ?? []).filter((item) => item.login !== exclude && provisioned.has(item.login));
  await writeFile(MAIL_SENDER_LOGINS, renderSenderLoginMap({ mailboxes, credentials }), { mode: 0o644 });
  await rebuildPostfixMap(MAIL_SENDER_LOGINS, 0o644);
}

async function removeMailDomain(domain, force) {
  await assertMailInstallation();
  const safeDomain = validateMailDomain(domain);
  const mail = await readManagedMailState();
  const attached = mail.mailboxes.filter((item) => item.domain === safeDomain);
  if (attached.length && !force) throw new HelperError('Delete mailboxes before removing this domain.');
  const remaining = mail.domains.filter((item) => item.domain !== safeDomain);
  if (remaining.length === mail.domains.length) throw new HelperError('Mail domain was not found.');
  const nextMail = { ...mail, domains: remaining, mailboxes: mail.mailboxes.filter((item) => item.domain !== safeDomain), submissionCredentials: mail.submissionCredentials.filter((item) => item.domain !== safeDomain) };
  await writeMailMaps(nextMail);
  const tables = renderDkimTables(remaining);
  await writeFile('/etc/opendkim/KeyTable', tables.keyTable, { mode: 0o644 });
  await writeFile('/etc/opendkim/SigningTable', tables.signingTable, { mode: 0o644 });
  await writeFile('/etc/opendkim/TrustedHosts', tables.trustedHosts, { mode: 0o644 });
  await rm(join(MAIL_DKIM_ROOT, safeDomain), { recursive: true, force: true });
  await run('/usr/bin/systemctl', ['reload', 'opendkim', 'postfix'], { failure: 'Mail services could not be reloaded.' });
  return { domain: safeDomain };
}

// Adding or removing a mail domain changes only the address maps and the DKIM
// tables. It needs no certificate, no service restart and no DNS evidence, so
// it is not a reason to run the whole mail configuration again.
async function syncMailDomains() {
  await assertMailInstallation();
  const mail = await readManagedMailState();
  await writeMailMaps(mail);
  await writeDkimMaterial(mail);
  await run('/usr/bin/systemctl', ['reload', 'opendkim', 'postfix'], { failure: 'Mail services could not be reloaded.' });
  return { domains: mail.domains.map((item) => item.domain) };
}

let vmailIdentity = null;
async function vmailOwner() {
  vmailIdentity ??= { uid: await lookupUserId('vmail'), gid: await lookupGroupId('vmail') };
  // lchown: a new mailbox file is handed to the mail account, never the target of a link.
  return (path) => lchown(path, vmailIdentity.uid, vmailIdentity.gid);
}

// The mailbox reader may only open a mailbox this Portal created, and only
// through the Maildir operations: no path from the request reaches the file system.
async function mailboxOperation(request, work) {
  const domain = validateMailDomain(request.domain);
  const localPart = validateMailLocalPart(request.localPart);
  const users = await readTextOrEmpty(MAIL_USERS);
  if (!users.split('\n').some((line) => line.startsWith(`${localPart}@${domain}:`))) throw new HelperError('Mailbox was not found.', null, 'not_found');
  const root = join(MAIL_VMAIL_ROOT, domain, localPart, 'Maildir');
  for (const path of [join(MAIL_VMAIL_ROOT, domain), join(MAIL_VMAIL_ROOT, domain, localPart), root]) {
    if (!(await lstat(path).catch(() => null))?.isDirectory()) throw new HelperError('Mailbox storage was not found.', null, 'not_found');
  }
  try { return await work(root); }
  catch (error) {
    if (error instanceof MaildirError) throw new HelperError(error.message, null, error.code);
    throw error;
  }
}

async function storeSpooledMessage(root, folder, spool, flags) {
  if (typeof spool !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(spool)) throw new HelperError('Mail spool reference is invalid.');
  const portalUid = await lookupUserId(PORTAL_USER);
  let handle;
  let content;
  try {
    // The Portal owns this directory, so trust nothing but the opened file itself:
    // a regular file with one name, written by the Portal account, within the size limit.
    handle = await open(join(MAIL_SPOOL_ROOT, `${spool}.eml`), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== portalUid || info.nlink !== 1 || info.size < 1 || info.size > MAIL_MESSAGE_MAX_BYTES) throw new HelperError('Mail spool file is not acceptable.');
    content = await handle.readFile();
  } catch (error) {
    if (error instanceof HelperError) throw error;
    throw new HelperError('Mail spool file could not be read.');
  } finally { await handle?.close(); }
  return appendMailMessage(root, folder, content, { flags: typeof flags === 'string' ? flags : '', own: await vmailOwner() });
}

async function assertMailInstallation() {
  if (await exists(MAIL_INSTALL_MARKER)) return;
  if (!await hasManualMailToolCertification()) throw new HelperError('Install mail packages through Strckro before configuring mail.');
  if (!await mailPackagesAvailable()) throw new HelperError('Certified mail packages are no longer available on this host.');
  await mkdir(MAIL_ROOT, { recursive: true, mode: 0o750 });
  await chmod(MAIL_ROOT, 0o750);
  await writeFile(MAIL_INSTALL_MARKER, 'Certified by Dashboard Portal after manual SSH installation. Managed mail configuration may replace package defaults.\n', { mode: 0o640 });
  await chmod(MAIL_INSTALL_MARKER, 0o640);
}

async function hasManualMailToolCertification() {
  let database;
  try {
    database = new DatabaseSync(STATE_DATABASE_PATH, { readOnly: true });
    const raw = database.prepare('SELECT payload FROM tools WHERE id = ?').get('mail')?.payload;
    if (!raw) return false;
    const tool = JSON.parse(raw);
    return tool?.status === 'Installed' && tool.simulated === false;
  } catch {
    return false;
  } finally { database?.close(); }
}

async function mailPackagesAvailable() {
  const postfix = await run('/usr/sbin/postconf', ['mail_version']).then(() => true).catch(() => false);
  const dovecot = await run('/usr/sbin/dovecot', ['--version']).then(() => true).catch(() => false);
  const opendkim = await exists('/usr/sbin/opendkim');
  return postfix && dovecot && opendkim;
}

async function readManagedMailState() {
  let database;
  try {
    database = new DatabaseSync(STATE_DATABASE_PATH, { readOnly: true });
    const raw = database.prepare('SELECT value FROM portal_meta WHERE key = ?').get('mail')?.value;
    if (!raw) throw new HelperError('Mail configuration was not found.');
    const mail = JSON.parse(raw);
    validateMailState(mail);
    return mail;
  } catch (error) {
    if (error instanceof HelperError) throw error;
    throw new HelperError('Mail configuration could not be read.');
  } finally { database?.close(); }
}

function validateMailState(mail) {
  if (!mail || typeof mail !== 'object') throw new HelperError('Mail configuration is invalid.');
  mail.hostname = validateMailDomain(mail.hostname);
  if (!['direct', 'relay-587', 'relay-2525'].includes(mail.outboundMode)) throw new HelperError('Mail outbound mode is invalid.');
  if (!Array.isArray(mail.domains) || !mail.domains.length || mail.domains.length > 10) throw new HelperError('Mail domains are invalid.');
  mail.domains = mail.domains.map((entry) => {
    const domain = validateMailDomain(entry?.domain);
    const selector = entry?.dkim?.selectors?.find((item) => item?.state === 'active') ?? entry?.dkim?.selectors?.[0];
    if (!selector || !/^[a-z][a-z0-9-]{1,63}$/i.test(selector.selector) || !validEncryptedSecret(selector.encryptedPrivateKey)) throw new HelperError('Mail DKIM configuration is invalid.');
    // MX, SPF, DKIM and DMARC decide whether other servers deliver to and trust a
    // domain. They do not decide whether this host may be configured (ADR 0033).
    return { ...entry, domain, dkim: { selectors: [selector] } };
  });
  if (mail.outboundMode !== 'direct') {
    if (!mail.relay || typeof mail.relay.host !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/i.test(mail.relay.host) || !Number.isInteger(mail.relay.port) || !validEncryptedSecret(mail.relay.encryptedSecret)) throw new HelperError('Mail relay configuration is invalid.');
  }
  mail.mailboxes = Array.isArray(mail.mailboxes) ? mail.mailboxes.map((item) => ({ ...item, domain: validateMailDomain(item?.domain), localPart: validateMailLocalPart(item?.localPart) })) : [];
  // Project SMTP credentials: the login is derived from the project, never stored
  // free-form, and a credential on a domain no longer managed here is dropped.
  const managed = new Set(mail.domains.map((item) => item.domain));
  const credentials = Array.isArray(mail.submissionCredentials) ? mail.submissionCredentials : [];
  if (credentials.length > 200) throw new HelperError('Project SMTP credentials are invalid.');
  mail.submissionCredentials = credentials.flatMap((item) => {
    let projectSlug;
    try { projectSlug = validateMailProjectSlug(item?.projectSlug); } catch { throw new HelperError('Project SMTP credentials are invalid.'); }
    const domain = validateMailDomain(item?.domain);
    const from = `${validateMailLocalPart(item?.localPart)}@${domain}`;
    if (item?.login !== submissionLogin(projectSlug) || item?.from !== from) throw new HelperError('Project SMTP credentials are invalid.');
    return managed.has(domain) ? [{ projectSlug, login: item.login, from, domain }] : [];
  });
}

// Checked once, when the mail service is configured: the certificate request
// needs the hostname to reach this host, and direct delivery needs its PTR.
function assertMailActivationReady(mail) {
  if (mail.hostnameCheck?.status !== 'ok') throw new HelperError('Mail hostname DNS must resolve directly to this host.');
  if (mail.outboundMode === 'direct' && mail.ptr?.status !== 'verified') throw new HelperError('Direct mail requires a verified PTR record.');
}

function validatedMailPlan(mail) {
  try { return buildMailPortPlan({ outboundMode: mail.outboundMode, outbound: mail.readiness?.outbound, inbound: mail.readiness?.inbound }); }
  catch (error) { throw new HelperError(String(error?.message ?? 'Mail readiness check is required.')); }
}

function validateMailDomain(value) {
  const domain = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^(?=.{1,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/.test(domain)) throw new HelperError('Mail domain is invalid.');
  return domain;
}

function validateMailLocalPart(value) {
  const localPart = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[a-z0-9](?:[a-z0-9.!#$%&'*+/=?^_`{|}~-]{0,62}[a-z0-9])?$/.test(localPart) || localPart.includes('..')) throw new HelperError('Mailbox local part is invalid.');
  return localPart;
}

function validEncryptedSecret(value) {
  return value && typeof value === 'object' && value.algorithm === 'aes-256-gcm' && [value.iv, value.tag, value.ciphertext].every((item) => typeof item === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(item));
}

async function ensureVmailAccount() {
  const groupExists = await run('/usr/bin/getent', ['group', 'vmail'], { failure: 'Could not inspect the mail account.' }).then(() => true).catch(() => false);
  if (!groupExists) await run('/usr/sbin/groupadd', ['--system', 'vmail'], { failure: 'Mail account could not be created.' });
  const userExists = await run('/usr/bin/getent', ['passwd', 'vmail'], { failure: 'Could not inspect the mail account.' }).then(() => true).catch(() => false);
  if (!userExists) await run('/usr/sbin/useradd', ['--system', '--gid', 'vmail', '--home-dir', MAIL_VMAIL_ROOT, '--shell', '/usr/sbin/nologin', 'vmail'], { failure: 'Mail account could not be created.' });
  return { uid: await lookupUserId('vmail'), gid: await lookupGroupId('vmail') };
}

async function writeMailMaps(mail) {
  await mkdir(MAIL_POSTFIX_ROOT, { recursive: true, mode: 0o755 });
  await chmod(MAIL_POSTFIX_ROOT, 0o755);
  await writeFile(MAIL_DOMAINS, renderMap(mail.domains.map((item) => `${item.domain} OK`)), { mode: 0o644 });
  await writeFile(MAIL_MAILBOXES, renderMap(mail.mailboxes.map((item) => `${item.localPart}@${item.domain} ${item.localPart}@${item.domain}`)), { mode: 0o644 });
  await writeFile(MAIL_USERS, await preserveUsersFor(mail.mailboxes), { mode: 0o640 });
  await chown(MAIL_USERS, 0, await lookupGroupId('dovecot'));
  await chmod(MAIL_USERS, 0o640);
  await rebuildPostfixMap(MAIL_DOMAINS, 0o644);
  await rebuildPostfixMap(MAIL_MAILBOXES, 0o644);
  // Dovecot's second passdb names this file, so it always exists, even empty. Only
  // project logins the Portal still lists, on a domain it still manages, are kept.
  const logins = new Set((mail.submissionCredentials ?? []).map((item) => item.login));
  await writeDovecotFile(MAIL_SUBMISSION_USERS, renderMap((await readTextOrEmpty(MAIL_SUBMISSION_USERS)).split('\n').filter((line) => line && logins.has(line.split(':', 1)[0]))));
  await writeSenderLoginMap(mail);
  await writeMailSubmissionPolicy();
}

async function preserveUsersFor(mailboxes) {
  const allowed = new Set(mailboxes.map((item) => `${item.localPart}@${item.domain}`));
  return renderMap((await readTextOrEmpty(MAIL_USERS)).split('\n').filter((line) => line && allowed.has(line.split(':', 1)[0])));
}

async function addMailboxMap(address) {
  const maps = (await readTextOrEmpty(MAIL_MAILBOXES)).split('\n').filter(Boolean);
  maps.push(`${address} ${address}`);
  await writeFile(MAIL_MAILBOXES, renderMap(maps), { mode: 0o644 });
  await rebuildPostfixMap(MAIL_MAILBOXES, 0o644);
}

async function rebuildPostfixMap(path, mode = 0o644) {
  await run('/usr/sbin/postmap', [path], { failure: 'Postfix address map could not be rebuilt.' });
  await chmod(`${path}.db`, mode).catch(() => {});
}

async function writeDkimMaterial(mail) {
  const opendkimGid = await lookupGroupId('opendkim');
  const tables = renderDkimTables(mail.domains);
  await chmod('/etc/opendkim', 0o711);
  await mkdir(MAIL_DKIM_ROOT, { recursive: true, mode: 0o750 });
  await chown(MAIL_DKIM_ROOT, 0, opendkimGid);
  await chmod(MAIL_DKIM_ROOT, 0o750);
  for (const domain of mail.domains) {
    const selector = domain.dkim.selectors[0];
    const directory = join(MAIL_DKIM_ROOT, domain.domain);
    const keyPath = join(directory, `${selector.selector}.private`);
    await mkdir(directory, { recursive: true, mode: 0o750 });
    await chown(directory, 0, opendkimGid);
    await chmod(directory, 0o750);
    await writeFile(keyPath, await decryptMailSecret(selector.encryptedPrivateKey), { mode: 0o640 });
    await chown(keyPath, 0, opendkimGid);
    await chmod(keyPath, 0o640);
  }
  await writeFile('/etc/opendkim/KeyTable', tables.keyTable, { mode: 0o644 });
  await writeFile('/etc/opendkim/SigningTable', tables.signingTable, { mode: 0o644 });
  await writeFile('/etc/opendkim/TrustedHosts', tables.trustedHosts, { mode: 0o644 });
}

async function writeRelayCredentials(mail) {
  if (mail.outboundMode === 'direct') {
    await rm(MAIL_SASL, { force: true });
    await rm(`${MAIL_SASL}.db`, { force: true });
    return;
  }
  const password = await decryptMailSecret(mail.relay.encryptedSecret);
  await writeFile(MAIL_SASL, `[${mail.relay.host}]:${mail.relay.port} ${mail.relay.username}:${password}\n`, { mode: 0o600 });
  await rebuildPostfixMap(MAIL_SASL, 0o600);
  await chmod(MAIL_SASL, 0o600);
  await chmod(`${MAIL_SASL}.db`, 0o600).catch(() => {});
}

async function decryptMailSecret(payload) {
  const config = await readFile(CONFIG_PATH, 'utf8').catch(() => '');
  const encodedKey = config.match(/^HOSTMGR_SECRET_KEY=([^\r\n]+)$/m)?.[1] ?? '';
  const key = Buffer.from(encodedKey, 'base64');
  if (key.length !== 32 || !validEncryptedSecret(payload)) throw new HelperError('Mail secret could not be read.');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  } catch { throw new HelperError('Mail secret could not be read.'); }
}

async function issueMailCertificate(hostname) {
  await ensureUnmatchedNginx();
  await mkdir(ACME_ROOT, { recursive: true, mode: 0o755 });
  await testAndReloadNginx();
  const email = await acmeEmail();
  await run('/usr/bin/certbot', ['certonly', '--webroot', '--webroot-path', ACME_ROOT, '--non-interactive', '--agree-tos', '--email', email, '--keep-until-expiring', '--expand', '--cert-name', 'hostmgr-mail', '-d', hostname], {
    timeout: 180_000,
    failure: 'Mail TLS certificate request failed.'
  });
  return { fullchain: `${MAIL_CERTIFICATE}/fullchain.pem`, privateKey: `${MAIL_CERTIFICATE}/privkey.pem` };
}

async function readTextOrEmpty(path) { return readFile(path, 'utf8').catch(() => ''); }

async function optionalSnapshot(read) {
  try { return await read(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function activateProject(slug, releaseId) {
  const project = await loadProject(slug);
  validateReleaseId(releaseId);
  if (project.service?.enabled === false) throw new HelperError('The project is turned off. Turn it on before deploying.');
  const release = project.deployment?.releases?.find((item) => item.id === releaseId);
  if (!release || !['candidate', 'healthy'].includes(release.status)) throw new HelperError('The requested release is not eligible for activation.');
  if ((release.serviceType ?? 'web') !== (project.serviceType ?? 'web')) throw new HelperError('The release service type does not match this project.');
  if (project.runtime === 'node' && (!release.runtime || release.runtime === 'node')) {
    project.nodePackageManager = release.nodePackageManager ?? 'auto';
    try { project.nodeMajor = nodeMajorForProject(release.nodeMajor); }
    catch (error) { throw new HelperError(error.message); }
  }
  if (project.runtime === 'python' && release.runtime === 'python') Object.assign(project, pythonSettings(release));
  if (project.runtime === 'php' && release.runtime === 'php') Object.assign(project, phpSettings(release));
  if (project.serviceType === 'worker') {
    if (release.runtime !== project.runtime) throw new HelperError('The worker release runtime does not match this project.');
    if (['node', 'bun'].includes(project.runtime)) project.startScript = release.startScript;
    validateProject(project);
  }
  // Domains added through the Add/Verify flow stay pending across deployments.
  // Legacy projects without activeHosts keep their existing activation contract.
  if (Array.isArray(project.domains?.activeHosts)) project.domains.hosts = project.domains.hosts.filter(host => project.domains.activeHosts.includes(host));
  const environment = await readTextOrEmpty(join(PROJECT_ROOT, slug, 'releases', releaseId, '.env'));
  let transaction;
  try {
    transaction = project.runtime === 'docker-compose'
      ? await prepareDockerProjectRelease(project, releaseId)
      : await prepareProjectRelease(project, releaseId);
  } catch (error) {
    throw helperFailure(error, 'Host preparation failed before the project service could be activated.', environment);
  }
  const activationStartedAt = new Date().toISOString();
  try {
    if (project.runtime === 'docker-compose') await startAndCheckDockerProject(project, transaction);
    else await startAndCheckProject(project, transaction);
  } catch (error) {
    const failure = helperFailure(error, 'The project service could not be started or did not pass its host health check.', environment);
    await captureActivationDiagnostics(project, transaction, activationStartedAt, failure, environment);
    await rollbackFailedActivation(transaction, failure, environment);
    throw failure;
  }
  try {
    await applyDomains(project);
    const cleanedReleases = project.runtime === 'docker-compose'
      ? 0
      : await pruneHistoricalReleases(transaction.identity, releaseId, transaction.previousTarget).catch(() => 0);
    return { releaseId, domains: project.domains.hosts, cleanedReleases };
  } catch (error) {
    const failure = helperFailure(error, 'Domain or TLS activation failed.', environment);
    await captureActivationDiagnostics(project, transaction, activationStartedAt, failure, environment);
    await rollbackFailedActivation(transaction, failure, environment);
    throw failure;
  }
}

async function captureActivationDiagnostics(project, transaction, since, failure, environment) {
  const runtimeOutput = await (project.runtime === 'docker-compose'
    ? runDockerCompose(project, transaction.releaseRoot, ['logs', '--tail', '150', '--no-color', '--since', since])
    : run('/usr/bin/journalctl', ['-u', transaction.identity.service, '--since', since, '-n', '150', '--no-pager', '-o', 'short-iso'])).catch(() => 'Runtime diagnostics could not be read.');
  failure.buildOutput = redactBuildOutput([failure.buildOutput, 'Candidate runtime diagnostics (before rollback):', runtimeOutput].filter(Boolean).join('\n\n'), environment);
}

async function rollbackFailedActivation(transaction, failure, environment) {
  try { await transaction.rollback(); }
  catch (error) {
    const rollback = helperFailure(error, 'Rollback failed.', environment);
    failure.buildOutput = redactBuildOutput([failure.buildOutput, `Rollback error: ${rollback.message}`, rollback.buildOutput].filter(Boolean).join('\n\n'), environment);
    failure.message += ' Rollback also failed; inspect the project service before retrying.';
  }
}

async function syncProjectDomains(slug, hosts, nginxDirectives) {
  const project = await loadProject(slug);
  if (!project.deployment?.activeReleaseId) throw new HelperError('No active release is available for domain sync.');
  if (nginxDirectives !== undefined) {
    renderAdvancedNginx(nginxDirectives);
    project.nginxDirectives = nginxDirectives;
  }
  if (hosts !== undefined) {
    if (!Array.isArray(hosts) || !hosts.length || hosts.length > 10 || hosts.some(host => !project.domains.hosts.includes(host))) throw new HelperError('Domain activation must use saved project domains.');
    project.domains.hosts = [...new Set(hosts.map(validateDomain))];
  }
  await applyDomains(project);
  return { domains: project.domains.hosts };
}

async function removeProjectDomains(slug) {
  await loadProjectForDeletion(slug);
  await removeManagedNginx(slug);
  return { domains: [] };
}

async function deleteProject(slug) {
  const project = await loadProjectForDeletion(slug);
  const identity = projectIdentity(slug);
  if (project.runtime === 'docker-compose') {
    const current = await readlink(identity.current).catch(() => null);
    if (current) await runDockerCompose(project, current, ['down', '--remove-orphans']).catch(() => {});
  } else {
    await run('/usr/bin/systemctl', ['disable', '--now', identity.service]).catch(() => {});
    await rm(identity.unitFile, { force: true });
    await run('/usr/bin/systemctl', ['daemon-reload']);
  }
  await removeManagedNginx(slug);
  await rm(identity.environmentFile, { force: true });
  await rm(identity.root, { recursive: true, force: true });
  await run('/usr/sbin/userdel', [identity.user]).catch(() => {});
  await clearPasswordLock();
  return { slug };
}

// The connector token arrives only when the tunnel is created; later calls change routes alone.
async function applyTunnel(routes, token) {
  let next;
  try { next = validateTunnelRoutes(routes); }
  catch (error) { throw new HelperError(error.message); }
  if (token !== undefined && !validTunnelToken(token)) throw new HelperError('The tunnel token is invalid.');
  if (token === undefined && !await exists(TUNNEL_ENVIRONMENT)) throw new HelperError('No tunnel is configured on this host.');
  const sites = tunnelSites(next, { strict: true });
  await ensureUnmatchedNginx();
  await prepareTunnelHost();
  await writeTunnelSite(sites);
  await mkdir(TUNNEL_ROOT, { recursive: true, mode: 0o700 });
  await writeFile(TUNNEL_ROUTES, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  if (token !== undefined) {
    // Restart only for a new token: the request may itself be arriving through this connector.
    const environment = `TUNNEL_TOKEN=${token}\n`;
    const changed = await readTextOrEmpty(TUNNEL_ENVIRONMENT) !== environment;
    await writeFile(TUNNEL_ENVIRONMENT, environment, { mode: 0o600 });
    await chmod(TUNNEL_ENVIRONMENT, 0o600);
    await writeFile(TUNNEL_UNIT_FILE, tunnelUnit(TUNNEL_ENVIRONMENT), { mode: 0o644 });
    await run('/usr/bin/systemctl', ['daemon-reload']);
    await run('/usr/bin/systemctl', ['enable', TUNNEL_SERVICE]);
    await run('/usr/bin/systemctl', [changed ? 'restart' : 'start', TUNNEL_SERVICE], { failure: 'The Cloudflare Tunnel connector could not be started.' });
  }
  return tunnelStatus();
}

async function prepareTunnelHost() {
  if (!await exists(CLOUDFLARED)) await installCloudflared();
  const known = await run('/usr/bin/id', ['-u', TUNNEL_USER]).then(() => true, () => false);
  if (!known) await run('/usr/sbin/useradd', ['--system', '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', TUNNEL_USER]);
  await writeFile(TUNNEL_TMPFILES, tmpfilesConfig(), { mode: 0o644 });
  await run('/usr/bin/systemd-tmpfiles', ['--create', TUNNEL_TMPFILES]);
  await mkdir(TUNNEL_NGINX_DROP_IN.slice(0, TUNNEL_NGINX_DROP_IN.lastIndexOf('/')), { recursive: true, mode: 0o755 });
  await writeFile(TUNNEL_NGINX_DROP_IN, nginxDropIn(), { mode: 0o644 });
  await run('/usr/bin/systemctl', ['daemon-reload']);
}

async function installCloudflared() {
  const response = await fetch('https://pkg.cloudflare.com/cloudflare-main.gpg', { signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!response?.ok) throw new HelperError('The Cloudflare package key could not be downloaded.');
  await mkdir('/usr/share/keyrings', { recursive: true, mode: 0o755 });
  await writeFile(CLOUDFLARE_KEYRING, Buffer.from(await response.arrayBuffer()), { mode: 0o644 });
  await writeFile(CLOUDFLARE_APT_LIST, `deb [signed-by=${CLOUDFLARE_KEYRING}] https://pkg.cloudflare.com/cloudflared any main\n`, { mode: 0o644 });
  const env = { ...process.env, DEBIAN_FRONTEND: 'noninteractive' };
  await run('/usr/bin/apt-get', ['update'], { timeout: 180_000, env, failure: 'The cloudflared package list could not be read.' });
  await run('/usr/bin/apt-get', ['install', '-y', '--no-install-recommends', 'cloudflared'], { timeout: 300_000, env, failure: 'cloudflared installation failed.' });
}

// Ports and Nginx settings come from the Portal's database, never from the request.
function tunnelSites(routes, { strict = false } = {}) {
  return routes.flatMap((route) => {
    if (route.target === TUNNEL_PORTAL_TARGET) return [{ hostname: route.hostname, portal: true }];
    const project = readProject(route.target);
    if (!project || project.serviceType === 'worker' || !Number.isInteger(project.port) || project.port < 1024 || project.port > 65535) {
      if (strict) throw new HelperError(`Project ${route.target} has no web port for the tunnel.`);
      return [];
    }
    let directives;
    try { directives = renderAdvancedNginx(project.nginxDirectives ?? ''); }
    catch (error) { throw new HelperError(error.message); }
    return [{ hostname: route.hostname, port: project.port, directives }];
  });
}

async function writeTunnelSite(sites) {
  if (sites.some((site) => site.portal)) {
    const config = await readTextOrEmpty(CONFIG_PATH);
    const port = Number(config.match(/^PORT=(\d{2,5})$/m)?.[1] ?? 3000);
    for (const site of sites) if (site.portal) site.port = port;
  }
  await assertDomainsAreAvailableForTunnel(sites.map((site) => site.hostname));
  const snapshot = await snapshotNginx(TUNNEL_SITE, TUNNEL_SITE_ENABLED);
  try {
    await writeNginx(TUNNEL_SITE, TUNNEL_SITE_ENABLED, renderTunnelSite(sites, {
      proxySnippet: await exists(PORTAL_PROXY_SNIPPET) ? PORTAL_PROXY_SNIPPET : null,
      limits: await exists(PORTAL_LIMITS_CONF)
    }));
    await testAndReloadNginx();
  } catch (error) {
    await restoreNginx(TUNNEL_SITE, TUNNEL_SITE_ENABLED, snapshot);
    throw error;
  }
}

// A hostname that a site of the operator's own already serves stays theirs; Portal-managed files may share it.
async function assertDomainsAreAvailableForTunnel(hosts) {
  const configuration = await run('/usr/sbin/nginx', ['-T']);
  let file = null;
  for (const line of configuration.split('\n')) {
    const marker = line.match(/^# configuration file (.+):$/);
    if (marker) { file = marker[1]; continue; }
    const names = line.match(/^\s*server_name\s+([^;]+);/);
    if (!names || /\/(?:hostmgr-[a-z0-9-]+\.conf|dashboard-portal|strckro-tunnel\.conf)$/.test(file ?? '')) continue;
    if (names[1].trim().split(/\s+/).some((name) => hosts.includes(name))) throw new HelperError('A requested domain is already owned by an external Nginx configuration.');
  }
}

async function readTunnelRoutes() {
  const content = await readTextOrEmpty(TUNNEL_ROUTES);
  if (!content) return null;
  try { return validateTunnelRoutes(JSON.parse(content)); }
  catch { throw new HelperError('The tunnel route list on this host could not be read.'); }
}

// A deployment or domain change can move a project's port or Nginx settings.
async function thenTunnel(work) {
  const result = await work;
  await refreshTunnelSite();
  return result;
}

// A tunnel problem must not fail a deployment; the Portal's tunnel screen reports and repairs it.
async function refreshTunnelSite() {
  try {
    const routes = await readTunnelRoutes();
    if (routes) await writeTunnelSite(tunnelSites(routes));
  } catch (error) { console.error('tunnel site refresh failed', error.message); }
}

async function dropTunnelRoutes(slug) {
  try {
    const routes = await readTunnelRoutes();
    if (!routes?.some((route) => route.target === slug)) return;
    const next = routes.filter((route) => route.target !== slug);
    await writeFile(TUNNEL_ROUTES, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    await writeTunnelSite(tunnelSites(next));
  } catch (error) { console.error('tunnel route cleanup failed', error.message); }
}

async function removeTunnel() {
  await run('/usr/bin/systemctl', ['disable', '--now', TUNNEL_SERVICE]).catch(() => {});
  await rm(TUNNEL_UNIT_FILE, { force: true });
  await run('/usr/bin/systemctl', ['daemon-reload']);
  await rm(TUNNEL_SITE_ENABLED, { force: true });
  await rm(TUNNEL_SITE, { force: true });
  await testAndReloadNginx();
  await rm(TUNNEL_ROOT, { recursive: true, force: true });
  await rm(TUNNEL_NGINX_DROP_IN, { force: true });
  await run('/usr/bin/systemctl', ['daemon-reload']);
  return { configured: false, installed: await exists(CLOUDFLARED), active: false };
}

async function tunnelStatus() {
  return {
    configured: await exists(TUNNEL_ENVIRONMENT),
    installed: await exists(CLOUDFLARED),
    active: await run('/usr/bin/systemctl', ['is-active', TUNNEL_SERVICE]).then((value) => value === 'active', () => false)
  };
}

async function loadProject(slug) {
  validateSlug(slug);
  const project = readProject(slug);
  if (!project) throw new HelperError('Project was not found.');
  validateProject(project);
  return project;
}

async function loadProjectForDeletion(slug) {
  validateSlug(slug);
  const project = readProject(slug);
  if (!project) throw new HelperError('Project was not found.');
  return project;
}

function readProject(slug) {
  let database;
  try {
    database = new DatabaseSync(STATE_DATABASE_PATH, { readOnly: true });
    const row = database.prepare('SELECT payload FROM projects WHERE slug = ?').get(slug);
    return row ? JSON.parse(row.payload) : null;
  } catch {
    throw new HelperError('Dashboard database could not be read.');
  } finally { database?.close(); }
}

function validateProject(project) {
  validateSlug(project.slug);
  project.serviceType ??= 'web';
  if (!['web', 'worker'].includes(project.serviceType)) throw new HelperError('Project service type is invalid.');
  if (project.serviceType === 'worker') {
    if (project.port !== null || project.autoPort !== false) throw new HelperError('Workers must not reserve a project port.');
  } else if (!Number.isInteger(project.port) || project.port < 1024 || project.port > 65535) throw new HelperError('Project port is invalid.');
  project.runtime ??= 'node';
  if (!['node', 'bun', 'go', 'python', 'php', 'docker-compose'].includes(project.runtime)) throw new HelperError('Project runtime is invalid.');
  if (project.serviceType === 'worker' && ['php', 'docker-compose'].includes(project.runtime)) throw new HelperError('Workers currently require Node.js, Bun, Go or a Python script.');
  if (project.runtime === 'node') {
    try { project.nodeMajor = nodeMajorForProject(project.nodeMajor); }
    catch (error) { throw new HelperError(error.message); }
  }
  if (project.runtime === 'python') {
    try { Object.assign(project, pythonSettings(project)); }
    catch (error) { throw new HelperError(error.message); }
    if (project.serviceType === 'worker' && project.pythonMode !== 'script') throw new HelperError('Python workers must use script mode.');
  }
  if (project.runtime === 'php') {
    try { Object.assign(project, phpSettings(project)); }
    catch (error) { throw new HelperError(error.message); }
  }
  if (['node', 'bun'].includes(project.runtime) && (typeof project.startScript !== 'string' || !/^[a-zA-Z0-9:_-]{1,64}$/.test(project.startScript))) throw new HelperError('Project start script is invalid.');
  if (project.runtime === 'docker-compose') {
    if (typeof project.composeFile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,239}\.ya?ml$/i.test(project.composeFile) || project.composeFile.includes('..')) throw new HelperError('Docker Compose file is invalid.');
    if (typeof project.composeService !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(project.composeService)) throw new HelperError('Docker Compose service is invalid.');
  }
  if (project.serviceType !== 'worker' && project.healthCheckEnabled !== false && !/^\/(?!\/)[^\s]*$/.test(project.healthCheckPath ?? '/')) throw new HelperError('Project health-check path is invalid.');
  if (project.storagePath != null) {
    if (project.runtime === 'docker-compose') throw new HelperError('Docker Compose projects keep their data in named volumes.');
    try { project.storagePath = validateStoragePath(project.storagePath); }
    catch (error) { throw new HelperError(error.message); }
  }
  project.domains ??= { hosts: [] };
  if (!Array.isArray(project.domains.hosts) || project.domains.hosts.length > 10) throw new HelperError('Project has no valid domain configuration.');
  if (project.serviceType === 'worker' && project.domains.hosts.length) throw new HelperError('Workers cannot use domains.');
  project.domains.hosts = [...new Set(project.domains.hosts.map(validateDomain))];
}

async function prepareProjectRelease(project, releaseId) {
  const identity = projectIdentity(project.slug);
  await ensureProjectUser(identity);
  await mkdir(identity.releases, { recursive: true, mode: 0o750 });
  // mkdir runs as the root-owned helper after ensureProjectUser has corrected
  // the project root. Ensure a newly-created releases parent remains
  // traversable by the project's systemd account as well.
  await run('/usr/bin/chown', ['--no-dereference', `${identity.user}:${identity.user}`, identity.releases]);
  await chmod(identity.releases, 0o750);
  await mkdir(ENVIRONMENT_ROOT, { recursive: true, mode: 0o750 });
  const source = join(PROJECT_ROOT, project.slug, 'releases', releaseId);
  await assertDirectory(source, 'Candidate release is unavailable.');
  const destination = join(identity.releases, releaseId);
  if (!(await exists(destination))) {
    const staging = join(identity.root, `.release-${releaseId}.staging`);
    await rm(staging, { recursive: true, force: true });
    await cp(source, staging, { recursive: true, dereference: false, verbatimSymlinks: true, filter: (entry) => !['.git', ...(project.runtime === 'python' ? ['.venv', 'venv', '__pycache__', '.hostmgr-python-ready'] : []), ...(project.runtime === 'php' ? ['vendor', '.composer', '.hostmgr-php-ready'] : [])].includes(basename(entry)) });
    await run('/usr/bin/chown', ['-R', '--no-dereference', `${identity.user}:${identity.user}`, staging]);
    await rename(staging, destination);
  }
  if (project.storagePath) await mountStorage(project, identity, destination);
  if (project.runtime === 'go') {
    const binary = await lstat(join(destination, 'hostmgr-app')).catch(() => null);
    if (!binary?.isFile() || !(binary.mode & 0o111)) throw new HelperError('Go release binary is missing or not executable.');
  }
  if (project.runtime === 'python') {
    // Build at the final release path: venv console scripts contain absolute
    // shebangs. Drop uid/gid before starting Python, pip or a build backend.
    try {
      const options = pythonUserOptions(identity, destination);
      await preparePythonEnvironment(destination, project, (command, args) => run(command, args, {
        ...options, failure: 'Python venv installation failed. Check dependencies and the Python version.'
      }));
    } catch (error) {
      const environment = await readFile(join(destination, '.env'), 'utf8').catch(() => '');
      throw new HelperError('Python venv installation failed before activation. Check project files, dependencies and python3-venv on the host.', redactBuildOutput(error?.commandOutput || `${error?.name || 'Error'}: ${error?.message || 'Python preparation failed.'}`, environment));
    }
  }
  if (project.runtime === 'php') {
    try {
      const options = phpUserOptions(identity, destination);
      await preparePhpEnvironment(destination, project, (command, args) => run(command, args, {
        ...options, failure: 'PHP Composer installation failed. Check composer.json and the PHP version.'
      }));
    } catch (error) {
      const environment = await readFile(join(destination, '.env'), 'utf8').catch(() => '');
      throw new HelperError('PHP Composer installation failed before activation. Check project files, dependencies and PHP/Composer on the host.', redactBuildOutput(error?.commandOutput || `${error?.name || 'Error'}: ${error?.message || 'PHP preparation failed.'}`, environment));
    }
  }
  if (project.runtime === 'node') {
    project.packageManager = await readNodePackageManager(destination, project.nodeMajor || 24, project.nodePackageManager);
    if (project.packageManager.name === 'pnpm') {
      // Project config is untrusted code; never run pnpm as the root helper.
      await assertPnpmAvailable(project, run, { cwd: destination, uid: identity.uid, gid: identity.gid, timeout: 10_000, env: nodeRuntimeEnvironment(project.nodeMajor, { ...process.env, HOME: identity.root }) });
    }
  }
  const environmentSource = join(destination, '.env');
  if (!(await exists(environmentSource))) throw new HelperError('Candidate environment file is unavailable.');
  if (project.serviceType === 'worker') {
    return prepareWorkerActivation({ identity, releaseId, releaseRoot: destination, environmentSource, unit: renderProjectUnit(project, identity), run,
      readState: () => readWorkerState(identity), assertStable: () => checkWorkerProcess(identity) });
  }
  const previousUnit = await optionalSnapshot(() => readFile(identity.unitFile, 'utf8'));
  const previousEnvironment = await optionalSnapshot(() => readFile(identity.environmentFile));
  const previousTarget = await optionalSnapshot(() => readlink(identity.current));
  const previousService = await readWorkerState(identity);
  const previousActive = ['active', 'activating'].includes(previousService.active);
  if (previousActive && (!previousTarget || previousUnit === null || previousEnvironment === null)) throw new HelperError('Active native service has no complete previous release configuration to restore.');
  const environmentTemp = `${identity.environmentFile}.${releaseId}.tmp`;
  const nextLink = `${identity.current}.${releaseId}.next`;
  const restoreFiles = async () => {
    if (previousUnit !== null) await writeFile(identity.unitFile, previousUnit, { mode: 0o644 });
    else await rm(identity.unitFile, { force: true });
    if (previousEnvironment === null) await rm(identity.environmentFile, { force: true });
    else {
      await writeFile(identity.environmentFile, previousEnvironment, { mode: 0o640 });
      await chown(identity.environmentFile, 0, identity.gid);
      await chmod(identity.environmentFile, 0o640);
    }
    if (previousTarget) {
      const revert = `${identity.current}.rollback`;
      await rm(revert, { force: true });
      await symlink(previousTarget, revert);
      await rename(revert, identity.current);
    } else await rm(identity.current, { force: true });
    await rm(environmentTemp, { force: true });
    await rm(nextLink, { force: true });
  };
  const transaction = {
    identity,
    previousTarget,
    restarted: false,
    enabledAttempted: false,
    rollback: async () => {
      if (transaction.restarted) {
        await run('/usr/bin/systemctl', ['stop', identity.service]);
      }
      if (transaction.enabledAttempted && !previousService.enabled) await run('/usr/bin/systemctl', ['disable', identity.service]);
      await restoreFiles();
      await run('/usr/bin/systemctl', ['daemon-reload']);
      if (transaction.enabledAttempted && previousService.enabled) await run('/usr/bin/systemctl', ['enable', identity.service]);
      if (previousTarget && transaction.restarted && previousActive) {
        await run('/usr/bin/systemctl', ['restart', identity.service]);
        await checkWorkerProcess(identity);
      }
    }
  };
  try {
    await copyFile(environmentSource, environmentTemp);
    await chown(environmentTemp, 0, identity.gid);
    await chmod(environmentTemp, 0o640);
    await rename(environmentTemp, identity.environmentFile);
    await writeFile(identity.unitFile, renderProjectUnit(project, identity), { mode: 0o644 });
    await rm(nextLink, { force: true });
    await symlink(destination, nextLink);
    await rename(nextLink, identity.current);
  } catch (error) {
    try { await restoreFiles(); }
    catch { throw new HelperError('Host preparation failed and the prior live files could not be restored.'); }
    throw error;
  }
  return transaction;
}

// Every change under the release is made as the project's own user (see scripts/project-storage.mjs).
async function mountStorage(project, identity, releaseRoot) {
  const failure = 'The persistent storage folder could not be linked into the release. Check that the storage path is not a file in the repository.';
  try {
    await mountProjectStorage({
      identity, releaseRoot, storagePath: project.storagePath,
      runAsProject: (command, commandArguments) => run(command, commandArguments, { cwd: identity.root, uid: identity.uid, gid: identity.gid, failure })
    });
  } catch (error) { throw error instanceof HelperError ? error : new HelperError(error.message); }
}

async function prepareDockerProjectRelease(project, releaseId) {
  const identity = projectIdentity(project.slug);
  await mkdir(identity.root, { recursive: true, mode: 0o750 });
  await mkdir(identity.releases, { recursive: true, mode: 0o750 });
  const source = join(PROJECT_ROOT, project.slug, 'releases', releaseId);
  await assertDirectory(source, 'Candidate release is unavailable.');
  const destination = join(identity.releases, releaseId);
  if (!(await exists(destination))) {
    const staging = join(identity.root, `.release-${releaseId}.staging`);
    await rm(staging, { recursive: true, force: true });
    await cp(source, staging, { recursive: true, dereference: false, filter: (entry) => basename(entry) !== '.git' });
    await rename(staging, destination);
  }
  const composePath = join(destination, project.composeFile);
  await assertComposeProject(project, composePath);
  const previousTarget = await readlink(identity.current).catch(() => null);
  const nextLink = `${identity.current}.${releaseId}.next`;
  await rm(nextLink, { force: true });
  await symlink(destination, nextLink);
  await rename(nextLink, identity.current);
  return {
    identity,
    previousTarget,
    releaseRoot: destination,
    rollback: async () => {
      await runDockerCompose(project, destination, ['down', '--remove-orphans']).catch(() => {});
      if (previousTarget) {
        const revert = `${identity.current}.rollback`;
        await rm(revert, { force: true });
        await symlink(previousTarget, revert);
        await rename(revert, identity.current);
        await runDockerCompose(project, previousTarget, ['up', '--detach', '--remove-orphans']).catch(() => {});
      } else await rm(identity.current, { force: true });
    }
  };
}

async function startAndCheckProject(project, transaction) {
  if (project.serviceType === 'worker') {
    await transaction.activate();
    return;
  }
  await run('/usr/bin/systemctl', ['daemon-reload']);
  transaction.enabledAttempted = true;
  await run('/usr/bin/systemctl', ['enable', transaction.identity.service], { failure: 'The project systemd service could not be enabled.' });
  transaction.restarted = true;
  await run('/usr/bin/systemctl', ['restart', transaction.identity.service], { failure: 'The project systemd service could not be restarted.' });
  if (project.healthCheckEnabled === false) return;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await healthCheck(project.port, project.healthCheckPath ?? '/')) return;
    await delay(250);
  }
  throw new HelperError('Project did not pass its host health check.');
}

async function startAndCheckDockerProject(project, transaction) {
  try {
    await runDockerCompose(project, transaction.releaseRoot, ['up', '--build', '--detach', '--remove-orphans'], { timeout: 600_000, failure: 'Docker Compose could not build or start the project.' });
  } catch (error) {
    const environment = await readTextOrEmpty(join(transaction.releaseRoot, '.env'));
    throw new HelperError('Docker Compose could not build or start the project.', redactBuildOutput(error?.commandOutput, environment));
  }
  if (project.healthCheckEnabled === false) return;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await healthCheck(project.port, project.healthCheckPath ?? '/')) return;
    await delay(250);
  }
  throw new HelperError('Docker Compose project did not pass its host health check.');
}

async function assertComposeProject(project, composePath) {
  const output = await run(DOCKER, ['compose', '--project-name', dockerProjectName(project.slug), '--file', composePath, 'config', '--format', 'json'], { timeout: 120_000, failure: 'Docker Compose configuration is invalid.' });
  let config;
  try { config = JSON.parse(output); } catch { throw new HelperError('Docker Compose configuration is invalid.'); }
  const service = config?.services?.[project.composeService];
  if (!service || typeof service !== 'object') throw new HelperError('The configured Docker Compose service was not found.');
  for (const item of Object.values(config.services ?? {})) {
    if (!item || typeof item !== 'object') continue;
    if (item.privileged === true || item.network_mode === 'host' || item.pid === 'host' || item.ipc === 'host') throw new HelperError('Docker Compose host/privileged isolation options are not allowed.');
    if (Array.isArray(item.volumes) && item.volumes.some(isHostBindMount)) throw new HelperError('Docker Compose host bind mounts are not allowed. Use named volumes instead.');
  }
  const exposesProjectPort = Array.isArray(service.ports) && service.ports.some((port) => composePortPublishes(port, project.port));
  if (!exposesProjectPort) throw new HelperError('Docker Compose service must publish the configured project port.');
}

function dockerProjectName(slug) { return `hostmgr-${slug}`; }
function isHostBindMount(volume) {
  if (typeof volume === 'string') return /^(?:\.?\.?(?:\/|\\)|\/|[A-Za-z]:[\\/])/.test(volume);
  return volume?.type === 'bind';
}
function composePortPublishes(port, expected) {
  if (typeof port === 'number') return port === expected;
  if (typeof port === 'string') return new RegExp(`(^|:)${expected}(?:\/tcp)?$`).test(port.replace(/^\d+\.\d+\.\d+\.\d+:/, ''));
  const published = Number(port?.published ?? port?.target);
  return published === expected;
}
async function runDockerCompose(project, releaseRoot, args, options = {}) {
  // ProtectHome=true intentionally makes /root read-only for this helper.
  // Docker Compose otherwise lazily creates /root/.docker before it contacts
  // the daemon, so use a root-only managed client directory instead.
  await mkdir(DOCKER_CONFIG_ROOT, { recursive: true, mode: 0o700 });
  await chmod(DOCKER_CONFIG_ROOT, 0o700);
  return run(DOCKER, ['compose', '--project-name', dockerProjectName(project.slug), '--file', join(releaseRoot, project.composeFile), ...args], {
    ...options,
    env: { ...process.env, DOCKER_CONFIG: DOCKER_CONFIG_ROOT }
  });
}

async function applyDomains(project) {
  if (!project.domains.hosts.length) {
    const site = join(NGINX_AVAILABLE, `hostmgr-${project.slug}.conf`);
    const enabled = join(NGINX_ENABLED, `hostmgr-${project.slug}.conf`);
    if (await exists(site) || await exists(enabled)) await removeManagedNginx(project.slug);
    return;
  }
  await ensureUnmatchedNginx();
  const site = join(NGINX_AVAILABLE, `hostmgr-${project.slug}.conf`);
  const enabled = join(NGINX_ENABLED, `hostmgr-${project.slug}.conf`);
  await assertDomainsAreAvailable(project.domains.hosts, site, enabled);
  const snapshot = await snapshotNginx(site, enabled);
  const certificate = certificateName(project.slug);
  try {
    await mkdir(ACME_ROOT, { recursive: true, mode: 0o755 });
    const certificates = new Map();
    const pending = [];
    for (const host of project.domains.hosts) {
      const individual = domainCertificateName(project.slug, host);
      if (await canReuseProjectCertificate(individual, [host])) certificates.set(host, individual);
      else if (await canReuseProjectCertificate(certificate, [host], true)) certificates.set(host, certificate);
      else {
        pending.push(host);
        certificates.set(host, individual);
      }
    }
    if (pending.length) {
      await writeNginx(site, enabled, preserveManagedTlsForChallenge(renderHttpSite(project, ACME_ROOT), snapshot.site, ACME_ROOT));
      await testAndReloadNginx();
      for (const host of pending) await issueCertificate({ ...project, domains: { hosts: [host] } }, certificates.get(host));
    }
    await writeNginx(site, enabled, renderTlsSite(project, ACME_ROOT, certificates));
    await testAndReloadNginx();
    await Promise.all(project.domains.hosts.map(host =>
      assertProjectEdge({ ...project, domains: { ...project.domains, hosts: [host] } })));
  } catch (error) {
    await restoreNginx(site, enabled, snapshot);
    throw error;
  }
}

async function ensureUnmatchedNginx() {
  const site = join(NGINX_AVAILABLE, 'hostmgr-unmatched.conf');
  const enabled = join(NGINX_ENABLED, 'hostmgr-unmatched.conf');
  // The installer creates this certificate only on Nginx without ssl_reject_handshake (< 1.19.4).
  const legacyTlsDir = await exists(join(UNMATCHED_TLS_DIR, 'cert.pem')) ? UNMATCHED_TLS_DIR : null;
  await writeNginx(site, enabled, renderUnmatchedNginx(ACME_ROOT, { legacyTlsDir }));
}

async function inspectProjectEdge(slug, hostname) {
  const project = await loadProject(slug);
  if (hostname !== undefined) {
    const host = validateDomain(hostname);
    if (!project.domains.hosts.includes(host)) throw new HelperError('Domain is not configured for this project.');
    project.domains.hosts = [host];
  }
  return inspectLoadedProjectEdge(project);
}

async function inspectLoadedProjectEdge(project) {
  const hosts = project.domains?.hosts ?? [];
  if (!hosts.length) throw new HelperError('No project domain is configured.');
  const site = join(NGINX_AVAILABLE, `hostmgr-${project.slug}.conf`);
  const enabled = join(NGINX_ENABLED, `hostmgr-${project.slug}.conf`);
  const siteExists = await exists(site);
  const enabledOk = await readlink(enabled).then((target) => target === site).catch(() => false);
  const dump = await run('/usr/sbin/nginx', ['-T']).catch(() => '');
  const upstreamPath = project.healthCheckPath ?? '/';
  const [httpProbe, upstreamProbe, tlsProbe] = await Promise.all([
    probeLoopbackHttp(hosts[0], { url: 'http://127.0.0.1/' }),
    probeLoopbackHttp(hosts[0], { url: `http://127.0.0.1:${project.port}${upstreamPath}` }),
    probeLoopbackTls(hosts[0])
  ]);
  return publicEdgeResult(buildEdgeEvaluation({
    siteExists,
    enabled: enabledOk,
    nginx: dump,
    hosts,
    port: project.port,
    httpProbe,
    upstreamProbe,
    tlsProbe,
    sitePath: site,
    enabledPath: enabled
  }));
}

async function assertProjectEdge(project, { timeoutMs = 30_000, intervalMs = 500 } = {}) {
  const startedAt = Date.now();
  let attempts = 0;
  let result;
  let structureFailed = false;
  do {
    result = await inspectLoadedProjectEdge(project);
    attempts += 1;
    if (result.status === 'ok') return;
    // nginx -s reload returns after sending a signal, before the new workers
    // necessarily serve requests. Old workers may still return 404/default-site
    // or reject the new SNI. Retry live probes only when the config is sound.
    const structuralIds = ['site', 'enabled', 'loaded', 'conflict', 'tls'];
    structureFailed = structuralIds.some(id => result.checks?.some(check => check.id === id && !check.ok));
    const structureReady = structuralIds.every(id => result.checks?.some(check => check.id === id && check.ok));
    if (structureFailed || !(result.status === 'upstream-down' || (structureReady && ['error', 'default-site'].includes(result.status)))) break;
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) break;
    await delay(Math.min(intervalMs, remaining));
  } while (Date.now() - startedAt < timeoutMs);
  const diagnostics = [
    `Edge readiness: ${attempts} attempts over ${Date.now() - startedAt} ms (retry window ${timeoutMs} ms).`,
    `Upstream: http://127.0.0.1:${project.port}${project.healthCheckPath ?? '/'}`,
    `Last status: ${result.status}`,
    ...(result.checks ?? []).filter(check => !check.ok).map(check => `${check.id}: ${check.detail}`)
  ].join('\n');
  if (structureFailed) throw new HelperError('Nginx did not load the managed reverse proxy for this domain after reload.', diagnostics);
  if (result.status === 'default-site') throw new HelperError('Nginx still serves the default site for this domain after reload.', diagnostics);
  if (result.status === 'upstream-down') throw new HelperError('The project process is not answering on its port after waiting for startup.', diagnostics);
  if (result.checks?.some(check => check.id === 'certificate' && !check.ok)) throw new HelperError('Origin TLS certificate verification did not pass after waiting for Nginx reload. Check the certificate hostname, trust chain, and port 443.', diagnostics);
  if (result.checks?.some(check => check.id === 'http' && !check.ok)) throw new HelperError('HTTP routing for this domain did not become ready after waiting for Nginx reload. Check port 80 and the HTTPS redirect.', diagnostics);
  throw new HelperError('Nginx did not load the managed reverse proxy for this domain after reload.', diagnostics);
}

async function assertDomainsAreAvailable(hosts, site, enabled) {
  const configuration = await run('/usr/sbin/nginx', ['-T']);
  let file = null;
  for (const line of configuration.split('\n')) {
    const marker = line.match(/^# configuration file (.+):$/);
    if (marker) { file = marker[1]; continue; }
    const names = line.match(/^\s*server_name\s+([^;]+);/);
    if (!names || file === site || file === enabled || file?.endsWith(`/${TUNNEL_SITE_NAME}`)) continue;
    const claimed = names[1].trim().split(/\s+/);
    if (claimed.some((name) => hosts.includes(name))) throw new HelperError('A requested domain is already owned by an external Nginx configuration.');
  }
}

async function canReuseProjectCertificate(name, hosts, allowAdditional = false) {
  const directory = `/etc/letsencrypt/live/${name}`;
  try {
    const [pem] = await Promise.all([readFile(`${directory}/fullchain.pem`), access(`${directory}/privkey.pem`)]);
    const certificate = new X509Certificate(pem);
    const now = Date.now();
    const renewalWindow = 30 * 24 * 60 * 60 * 1000;
    if (!(Date.parse(certificate.validFrom) <= now && Date.parse(certificate.validTo) > now + renewalWindow)) return false;
    // Only split a SAN string composed entirely of unquoted DNS names.
    const names = certificate.subjectAltName ?? '';
    if (!/^DNS:[a-z0-9.-]+(?:, DNS:[a-z0-9.-]+)*$/i.test(names)) return false;
    const certifiedHosts = names.toLowerCase().split(', ').map(entry => entry.slice(4));
    return (allowAdditional || certifiedHosts.length === hosts.length) && hosts.every(host => certifiedHosts.includes(host));
  } catch {
    return false;
  }
}

async function issueCertificate(project, certificate) {
  const email = await acmeEmail();
  await Promise.all(project.domains.hosts.map(async host => {
    let dnsFailure;
    const dns = await run('/usr/bin/getent', ['ahosts', host], { timeout: 5000 }).catch((error) => { dnsFailure = error; return ''; });
    if (!dns.trim()) {
      const publicAddresses = await resolvePublicDomainAddresses(host);
      if (!publicAddresses.length) throw new HelperError(`Domain ${host} does not resolve through the host or public DNS resolvers. Verify its A/AAAA records and DNS propagation before retrying.`, dnsFailure?.commandOutput);
    }
  }));
  // A project keeps its certificate name when domains are replaced or removed.
  // --expand only handles a strict superset of the previous certificate names.
  const args = ['certonly', '--webroot', '--webroot-path', ACME_ROOT, '--non-interactive', '--agree-tos', '--email', email, '--keep-until-expiring', '--renew-with-new-domains', '--cert-name', certificate];
  for (const host of project.domains.hosts) args.push('-d', host);
  const deadline = Date.now() + 180_000;
  const retryDelayMs = 5_000;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await run('/usr/bin/certbot', args, {
        timeout: Math.max(1, deadline - Date.now()),
        env: { ...process.env, LC_ALL: 'C' },
        failure: 'TLS certificate request failed. Confirm DNS reaches this host and port 80 serves /.well-known/acme-challenge/. If using a proxy, check its origin target, redirect, cache and firewall rules for this path; Proxy may remain enabled.'
      });
      return;
    } catch (error) {
      if (!error.commandOutput?.includes('Another instance of Certbot is already running.')) {
        const reason = error.commandOutput?.match(/^\s*Type:\s*([\w-]+)/m)?.[1];
        throw new HelperError(`Certbot failed for ${project.domains.hosts[0]}${reason ? ' (' + reason + ')' : ''}. Check the ACME challenge on HTTP and HTTPS.`);
      }
      if (attempt === 7 || Date.now() + retryDelayMs >= deadline) {
        throw new HelperError('Certbot is busy with another certificate operation. Retry once it finishes.', error.commandOutput);
      }
      await delay(retryDelayMs);
    }
  }
}

async function acmeEmail() {
  const content = await readFile(CONFIG_PATH, 'utf8').catch(() => '');
  const match = content.match(/^HOSTMGR_ACME_EMAIL=([^\r\n]+)$/m);
  if (!match || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(match[1])) throw new HelperError('The ACME email is not configured. Re-run the Strckro installer.');
  return match[1];
}

function renderHttpSite(project, acmeRoot) {
  const hosts = project.domains.hosts.join(' ');
  return `# Managed by Dashboard Portal. Do not edit.\nserver {\n    listen 80;\n    listen [::]:80;\n    server_name ${hosts};\n    location ^~ /.well-known/acme-challenge/ { root ${acmeRoot}; }\n    location / { return 308 https://$host$request_uri; }\n}\n`;
}

function domainCertificateName(slug, hostname) {
  const suffix = createHash('sha256').update(hostname).digest('hex').slice(0, 24);
  return `hostmgr-domain-${slug}-${suffix}`;
}

function renderTlsSite(project, acmeRoot, certificates) {
  const directives = renderAdvancedNginx(project.nginxDirectives ?? '');
  const servers = project.domains.hosts.map(host => {
    const certificate = certificates.get(host);
    return `server {\n    listen 443 ssl;\n    listen [::]:443 ssl;\n    server_name ${host};\n    ssl_certificate /etc/letsencrypt/live/${certificate}/fullchain.pem;\n    ssl_certificate_key /etc/letsencrypt/live/${certificate}/privkey.pem;\n${directives}    add_header X-Content-Type-Options "nosniff" always;\n    add_header Referrer-Policy "no-referrer" always;\n    location ^~ /.well-known/acme-challenge/ { root ${acmeRoot}; }\n    location / {\n        proxy_pass http://127.0.0.1:${project.port};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n    }\n}\n`;
  });
  return renderHttpSite(project, acmeRoot) + '\n' + servers.join('\n');
}

async function writeNginx(site, enabled, content) {
  const temp = `${site}.tmp`;
  await writeFile(temp, content, { mode: 0o644 });
  await rename(temp, site);
  await rm(enabled, { force: true });
  await symlink(site, enabled);
}

async function removeManagedNginx(slug) {
  const site = join(NGINX_AVAILABLE, `hostmgr-${slug}.conf`);
  const enabled = join(NGINX_ENABLED, `hostmgr-${slug}.conf`);
  const snapshot = await snapshotNginx(site, enabled);
  try {
    await rm(enabled, { force: true });
    await rm(site, { force: true });
    await testAndReloadNginx();
  } catch (error) {
    await restoreNginx(site, enabled, snapshot);
    throw error;
  }
}

async function snapshotNginx(site, enabled) {
  return { site: await optionalSnapshot(() => readFile(site, 'utf8')), enabled: await optionalSnapshot(() => readlink(enabled)) };
}

async function restoreNginx(site, enabled, snapshot) {
  if (snapshot.site === null) await rm(site, { force: true });
  else await writeFile(site, snapshot.site, { mode: 0o644 });
  await rm(enabled, { force: true });
  if (snapshot.enabled) await symlink(snapshot.enabled, enabled);
  await testAndReloadNginx();
}

async function testAndReloadNginx() {
  await run('/usr/sbin/nginx', ['-t']);
  await run('/usr/bin/systemctl', ['reload', 'nginx']);
}

function projectIdentity(slug) {
  validateSlug(slug);
  const user = projectServiceUser(slug);
  const root = join(RUNTIME_ROOT, slug);
  const runtimeDirectory = `hostmgr-project-${slug}`;
  return { user, root, releases: join(root, 'releases'), current: join(root, 'current'), runtimeDirectory, runtimeApplicationPath: join('/run', runtimeDirectory, 'app'), service: `hostmgr-project-${slug}.service`, unitFile: join('/etc/systemd/system', `hostmgr-project-${slug}.service`), environmentFile: join(ENVIRONMENT_ROOT, `${slug}.env`), gid: null };
}

async function ensureProjectUser(identity) {
  const accountExists = await run('/usr/bin/id', ['-u', identity.user]).then(() => true).catch(() => false);
  if (!accountExists) {
    await run('/usr/sbin/useradd', ['--system', '--create-home', '--home-dir', identity.root, '--shell', '/usr/sbin/nologin', identity.user], { failure: 'The project service account could not be created.' });
    await clearPasswordLock();
  }
  identity.gid = await lookupUserGroupId(identity.user);
  identity.uid = Number(await run('/usr/bin/id', ['-u', identity.user]));
  await mkdir(identity.root, { recursive: true, mode: 0o750 });
  const owner = await lstat(identity.root);
  // New releases get their own ownership before activation. Walk existing
  // releases only when repairing a project root owned by another account.
  if (owner.uid === identity.uid && owner.gid === identity.gid) return;
  try {
    await run('/usr/bin/chown', ['-R', '--no-dereference', `${identity.user}:${identity.user}`, identity.root]);
  } catch (error) {
    // A partially successful walk can change the root owner too. Keep the
    // original owner so the next deployment retries the repair.
    await lchown(identity.root, owner.uid, owner.gid).catch(() => {});
    throw error;
  }
}

async function clearPasswordLock() {
  // Some shadow-utils versions can leave this zero-byte file after a completed
  // account operation. Clear it only after this helper's account operation.
  await rm('/etc/.pwd.lock', { force: true });
}

// Containment for a deployed project, which is code the Portal did not write. Chosen so that
// ordinary web apps, workers and build tools keep working:
//  - MemoryMax / TasksMax bound a runaway or hostile project to its own cgroup, so it is
//    killed there instead of starving the Portal, the helper and every other project.
//  - The kernel-facing switches close interfaces no application needs. AF_NETLINK stays
//    allowed because getifaddrs(), and with it os.networkInterfaces(), uses it.
// Deliberately absent: IPAddressDeny (Nginx reaches the project over loopback, and an
// app on a cloud host may legitimately call its metadata service), RestrictNamespaces
// (Chromium-based tools need it) and MemoryDenyWriteExecute (it breaks JIT runtimes such as Node).
const PROJECT_UNIT_LIMITS = [
  'ProtectControlGroups=true', 'ProtectKernelModules=true', 'ProtectKernelTunables=true', 'ProtectKernelLogs=true',
  'LockPersonality=true', 'RestrictSUIDSGID=true', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
  'MemoryMax=85%', 'TasksMax=4096'
].join('\n') + '\n';

function renderProjectUnit(project, identity) {
  const start = project.runtime === 'python'
    ? `${identity.current}/.venv/bin/python ${pythonStartArgs(project, project.port).join(' ')}`
    : project.runtime === 'php'
      ? `${phpExecutable()} ${phpStartArgs(project, project.port).join(' ')}`
      : project.runtime === 'go'
        ? `${identity.current}/hostmgr-app`
        : project.runtime === 'node' && project.packageManager?.name === 'pnpm'
          ? pnpmServiceStart(project)
          : project.runtime === 'node' && project.nodeMajor !== 24
          ? `/usr/bin/env PATH=${nodeBin(project.nodeMajor)}:/usr/local/bin:/usr/bin:/bin ${nodeBin(project.nodeMajor)}/npm run ${project.startScript}`
          : `${project.runtime === 'bun' ? BUN : NPM} run ${project.startScript}`;
  const bunRuntime = project.runtime === 'bun';
  const workingDirectory = bunRuntime ? identity.runtimeApplicationPath : identity.current;
  const bunSandbox = bunRuntime ? `RuntimeDirectory=${identity.runtimeDirectory}/app\nRuntimeDirectoryMode=0750\nBindPaths=${identity.current}:${identity.runtimeApplicationPath}\n` : '';
  const portEnvironment = project.serviceType === 'worker' ? '' : `Environment=PORT=${project.port}\n`;
  return `[Unit]\nDescription=Dashboard Portal project ${project.slug}\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nUser=${identity.user}\nGroup=${identity.user}\n${bunSandbox}WorkingDirectory=${workingDirectory}\nEnvironmentFile=${identity.environmentFile}\n${portEnvironment}ExecStart=${start}\nRestart=on-failure\nRestartSec=5\nNoNewPrivileges=true\nPrivateTmp=true\nProtectHome=true\nProtectSystem=strict\nReadWritePaths=${identity.root}\n${PROJECT_UNIT_LIMITS}\n[Install]\nWantedBy=multi-user.target\n`;
}

async function readWorkerState(identity) {
  const output = await run('/usr/bin/systemctl', ['show', identity.service, '--property=ActiveState,SubState,MainPID,NRestarts,UnitFileState'], { failure: 'Worker process state could not be read.' });
  return parseWorkerServiceState(output);
}

async function checkWorkerProcess(identity) {
  try { await assertWorkerStable(() => readWorkerState(identity)); }
  catch (error) { throw new HelperError(error.message); }
}

async function pruneHistoricalReleases(identity, activeReleaseId, previousTarget) {
  const keep = new Set([activeReleaseId]);
  const previousReleaseId = previousTarget ? basename(previousTarget) : null;
  if (/^[a-f0-9-]{36}$/i.test(previousReleaseId ?? '')) keep.add(previousReleaseId);
  const entries = await readdir(identity.releases, { withFileTypes: true });
  let cleaned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/i.test(entry.name) || keep.has(entry.name)) continue;
    const historicalRelease = join(identity.releases, entry.name);
    if (await lstat(historicalRelease).catch(() => null)) {
      await rm(historicalRelease, { recursive: true, force: true, maxRetries: 2 });
      cleaned += 1;
    }
  }
  return cleaned;
}

function validateSlug(slug) {
  if (typeof slug !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(slug)) throw new HelperError('Project slug is invalid.');
}

function validateReleaseId(releaseId) {
  if (typeof releaseId !== 'string' || !/^[a-f0-9-]{36}$/i.test(releaseId)) throw new HelperError('Release id is invalid.');
}

function validateDomain(host) {
  if (typeof host !== 'string' || !/^(?=.{1,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/.test(host)) throw new HelperError('Project domain is invalid.');
  return host;
}

function certificateName(slug) { return `hostmgr-${slug}`; }
async function lookupUserGroupId(user) { return Number(await run('/usr/bin/id', ['-g', user])); }
async function lookupUserId(user) {
  const value = await run('/usr/bin/id', ['-u', user]);
  if (!/^\d+$/.test(value)) throw new HelperError('Mail service user is invalid.');
  return Number(value);
}
async function lookupGroupId(group) {
  const fields = (await run('/usr/bin/getent', ['group', group])).split(':');
  if (!/^\d+$/.test(fields[2] ?? '')) throw new HelperError('Dashboard service group is invalid.');
  return Number(fields[2]);
}

async function assertDirectory(path, message) {
  const item = await lstat(path).catch(() => null);
  if (!item?.isDirectory()) throw new HelperError(message);
}

async function exists(path) { return access(path).then(() => true).catch(() => false); }
function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
async function healthCheck(port, path) { try { const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1_000), redirect: 'manual' }); return response.status >= 200 && response.status < 400; } catch { return false; } }

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { failure = 'A required host operation failed.', input, ...spawnOptions } = options;
    let stdout = '';
    let stderr = '';
    const failedToStart = (cause) => {
      const error = new HelperError(failure);
      error.commandOutput = `Command: ${basename(command)}\nError: ${cause.code || 'spawn failed'}\n${stdout}\n${stderr}`;
      reject(error);
    };
    let child;
    try { child = spawn(command, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000, ...spawnOptions }); }
    catch (cause) { failedToStart(cause); return; }
    child.stdout.on('data', (chunk) => { stdout = appendCommandOutput(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = appendCommandOutput(stderr, chunk); });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(typeof input === 'string' ? input : undefined);
    child.once('error', failedToStart);
    child.once('close', (code, signal) => {
      if (code === 0) return resolve(stdout.trim());
      const error = new HelperError(failure);
      error.commandOutput = `${stdout}\n${stderr}\n\nCommand: ${basename(command)}\nExit code: ${code ?? 'none'}${signal ? `\nSignal: ${signal}` : ''}`;
      reject(error);
    });
  });
}

function appendCommandOutput(existing, chunk) {
  const merged = Buffer.concat([Buffer.from(existing), Buffer.from(chunk)]);
  return (merged.length > MAX_COMMAND_OUTPUT_BYTES ? merged.subarray(-MAX_COMMAND_OUTPUT_BYTES) : merged).toString('utf8');
}

function helperFailure(error, fallback, environment = '') {
  const detail = error?.buildOutput || error?.commandOutput || `${error?.code || error?.name || 'Error'}: ${error?.message || fallback}`;
  return new HelperError(error instanceof HelperError ? error.message : fallback, redactBuildOutput(detail, environment));
}

function parseArgs(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 2) {
    if (values[index] !== '--socket' || typeof values[index + 1] !== 'string' || !values[index + 1].startsWith('/')) throw new Error('Invalid helper command line.');
    result.socket = values[index + 1];
  }
  return result;
}

function redactBuildOutput(output, environment) {
  let safe = String(output ?? '').replace(/\r\n?/g, '\n').trim();
  if (!safe) return null;
  const values = String(environment ?? '').split(/\r?\n/)
    .map((line) => {
      const value = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/.exec(line)?.[1]?.trim() ?? '';
      if (value.startsWith('"')) { try { return JSON.parse(value); } catch { return value.slice(1, value.lastIndexOf('"')); } }
      if (value.startsWith("'")) return value.slice(1, value.lastIndexOf("'"));
      return value.replace(/\s+#.*$/, '').trim();
    })
    .filter((value) => value.length >= 3)
    .sort((left, right) => right.length - left.length);
  for (const value of new Set(values)) safe = safe.split(value).join('<redacted>');
  safe = safe
    .replace(/\b(authorization\s*:\s*(?:bearer\s+)?)[^\s'"\\]+/gi, '$1<redacted>')
    .replace(/\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*([=:])\s*([^\s'"\\]+)/g, '$1$2<redacted>');
  const maxBytes = 48 * 1024;
  const marker = '… earlier deployment output omitted …\n';
  if (Buffer.byteLength(safe, 'utf8') > maxBytes) safe = marker + Buffer.from(safe, 'utf8').subarray(-(maxBytes - Buffer.byteLength(marker) - 3)).toString('utf8');
  return safe;
}

// MailRequestError carries only the static messages of mail-host-config.mjs.
function safeError(error) { return error instanceof HelperError || error instanceof MailRequestError ? error.message : 'Host helper operation failed.'; }
class HelperError extends Error {
  constructor(message, buildOutput = null, code = null) {
    super(message);
    this.buildOutput = typeof buildOutput === 'string' && buildOutput ? buildOutput : null;
    this.code = typeof code === 'string' && code ? code : null;
  }
}
