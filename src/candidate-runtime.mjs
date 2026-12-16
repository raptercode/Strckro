import { createServer as createTcpServer } from 'node:net';
import { chmod, cp, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseEnvironmentDocument } from '../public/ui/environment-editor.js';
import { spawn } from 'node:child_process';
import { assertPythonSource } from '../scripts/python-project.mjs';
import { assertPhpSource } from '../scripts/php-project.mjs';
import { InputError } from './core.mjs';
import { nodeBin, nodeRuntimeEnvironment } from '../scripts/node-versions.mjs';
import { readNodePackageManager, assertPnpmAvailable, pnpmCommand } from '../scripts/node-package-manager.mjs';
import { detectPrismaProject } from '../scripts/prisma-project.mjs';
import { defaultCandidatePort, projectIdentity, validateDockerComposeProject, validateNativeProject, validatePackageScripts } from './native-project.mjs';
import { callHostHelper } from './helper-client.mjs';
import { delay, run, appendCommandOutput } from './process-runner.mjs';

export const MAX_BUILD_LOG_BYTES = 48 * 1024;

export async function pruneCandidateReleases(projectRoot, slug, activeReleaseId, previousReleaseId) {
  const releases = join(projectRoot, slug, 'releases');
  const keep = new Set([activeReleaseId, previousReleaseId].filter((id) => /^[a-f0-9-]{36}$/i.test(id ?? '')));
  const entries = await readdir(releases, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.filter((entry) => entry.isDirectory() && /^[a-f0-9-]{36}$/i.test(entry.name) && !keep.has(entry.name)).map((entry) => rm(join(releases, entry.name), { recursive: true, force: true, maxRetries: 2 })));
}

const AUTO_PORT_MIN = 12_000;

const AUTO_PORT_MAX = 45_000;

const AUTO_PORT_ATTEMPTS = 128;

export async function resolveProjectPort(project, existingProject, projects, portAvailability = isTcpPortAvailable, portRandom = randomProjectPort) {
  if (project.serviceType === 'worker') return null;
  const reserved = reservedProjectPorts(projects, project.slug);
  const requiresCandidatePort = project.runtime !== 'docker-compose';
  const available = async (port) => {
    if (reserved.has(port)) return false;
    if (!(await portAvailability(port))) return false;
    const candidatePort = requiresCandidatePort ? defaultCandidatePort(port) : null;
    return candidatePort === null || (!reserved.has(candidatePort) && await portAvailability(candidatePort));
  };

  if (project.port !== null) {
    if (project.port === existingProject?.port) return project.port;
    if (!(await available(project.port))) throw new InputError('The selected port is already in use. Leave it empty to assign an available port automatically.');
    return project.port;
  }

  for (let attempt = 0; attempt < AUTO_PORT_ATTEMPTS; attempt += 1) {
    const port = portRandom();
    if (await available(port)) return port;
  }
  throw new InputError('Could not find an available project port. Try again after releasing a port on the host.');
}

function reservedProjectPorts(projects, currentSlug) {
  const ports = new Set();
  for (const item of projects) {
    if (item?.slug === currentSlug || !Number.isInteger(item?.port)) continue;
    ports.add(item.port);
    if (item.runtime !== 'docker-compose') ports.add(defaultCandidatePort(item.port));
  }
  return ports;
}

export function randomProjectPort() {
  return AUTO_PORT_MIN + (randomBytes(4).readUInt32BE(0) % (AUTO_PORT_MAX - AUTO_PORT_MIN + 1));
}

export async function isTcpPortAvailable(port) {
  return new Promise((resolve) => {
    const listener = createTcpServer();
    listener.unref();
    listener.once('error', () => resolve(false));
    listener.listen({ host: '127.0.0.1', port, exclusive: true }, () => listener.close(() => resolve(true)));
  });
}

function goBinaryName() {
  return process.platform === 'win32' ? 'hostmgr-app.exe' : 'hostmgr-app';
}

export async function preparePythonRelease(projectInput, release, storedProject, vault, projectRoot, reportPhase = async () => {}) {
  const project = validateNativeProject(projectInput);
  if (project.runtime !== 'python') throw new InputError('This operation requires the Python runtime.');
  const source = repositoryDirectory(project, projectRoot);
  const destination = join(projectRoot, project.slug, 'releases', release.id);
  const content = storedProject.environment?.encryptedContent ? vault?.decrypt(storedProject.environment.encryptedContent) : '';
  if (content === undefined) throw new InputError('Credential vault is not configured.');
  try {
    await reportPhase('source_copy', 'started', 'Preparing Python source for a per-release venv on the host.');
    await mkdir(join(projectRoot, project.slug, 'releases'), { recursive: true, mode: 0o750 });
    await copyCandidateSource(source, destination, { python: true });
    await assertPythonSource(destination, project);
    const environment = content.split(/\r?\n/).filter((line) => !(project.serviceType === 'worker' ? /^\s*(?:PATH|VIRTUAL_ENV|PYTHONHOME|PYTHONPATH)\s*=/ : /^\s*(?:PORT|HOST|PATH|VIRTUAL_ENV|PYTHONHOME|PYTHONPATH)\s*=/).test(line)).join('\n');
    const venv = `${projectIdentity(project.slug).releases}/${release.id}/.venv`;
    await rm(join(destination, '.env'), { force: true });
    await writeFile(join(destination, '.env'), `${environment}\n${project.serviceType === 'worker' ? '' : `PORT=${project.port}\nHOST=127.0.0.1\n`}VIRTUAL_ENV=${venv}\nPATH=${venv}/bin:/usr/local/bin:/usr/bin:/bin\n`, { mode: 0o600 });
    await reportPhase('source_copy', 'passed', 'Python source is ready; the host will install and run it as the project user.');
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error instanceof InputError ? error : new InputError('Python source preflight failed. Check the entry point and dependency file in the selected directory.');
  }
}

export async function preparePhpRelease(projectInput, release, storedProject, vault, projectRoot, reportPhase = async () => {}) {
  const project = validateNativeProject(projectInput);
  if (project.runtime !== 'php') throw new InputError('This operation requires the PHP runtime.');
  const source = repositoryDirectory(project, projectRoot);
  const destination = join(projectRoot, project.slug, 'releases', release.id);
  const content = storedProject.environment?.encryptedContent ? vault?.decrypt(storedProject.environment.encryptedContent) : '';
  if (content === undefined) throw new InputError('Credential vault is not configured.');
  try {
    await reportPhase('source_copy', 'started', 'Preparing PHP source for Composer installation on the host.');
    await mkdir(join(projectRoot, project.slug, 'releases'), { recursive: true, mode: 0o750 });
    await copyCandidateSource(source, destination, { php: true });
    await assertPhpSource(destination, project);
    const environment = content.split(/\r?\n/).filter((line) => !/^\s*(?:PORT|HOST)\s*=/.test(line)).join('\n');
    await rm(join(destination, '.env'), { force: true });
    await writeFile(join(destination, '.env'), `${environment}\nPORT=${project.port}\nHOST=127.0.0.1\n`, { mode: 0o600 });
    await reportPhase('source_copy', 'passed', 'PHP source is ready; the host will install and run it as the project user.');
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error instanceof InputError ? error : new InputError('PHP source preflight failed. Check artisan, spark, document root or composer.json in the selected directory.');
  }
}

function goBaseEnvironment() {
  return Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'TZ'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
}

export async function prepareGoRelease(projectInput, release, storedProject, vault, projectRoot, reportPhase = async () => {}) {
  const project = validateNativeProject(projectInput);
  if (project.runtime !== 'go') throw new InputError('This operation requires the Go runtime.');
  const source = repositoryDirectory(project, projectRoot);
  const destination = join(projectRoot, project.slug, 'releases', release.id);
  const environmentContent = storedProject.environment?.encryptedContent ? vault?.decrypt(storedProject.environment.encryptedContent) : '';
  if (environmentContent === undefined) throw new InputError('Credential vault is not configured.');
  const moduleExists = await lstat(join(source, 'go.mod')).then((item) => item.isFile()).catch(() => false);
  if (!moduleExists) throw new InputError('The selected repository directory must contain go.mod.');
  try {
    await reportPhase('source_copy', 'started', 'Copying the Go module into an isolated candidate release.');
    await mkdir(join(projectRoot, project.slug, 'releases'), { recursive: true, mode: 0o750 });
    await copyCandidateSource(source, destination);
    const packagePath = await realpath(join(destination, project.goPackage)).catch(() => null);
    const candidateRoot = await realpath(destination);
    const packageRelative = packagePath && relative(candidateRoot, packagePath);
    if (!packagePath || packageRelative.startsWith('..') || isAbsolute(packageRelative)) throw new InputError('Go main package must stay inside the candidate release.');
    const runtimeEnvironment = project.serviceType === 'worker' ? environmentContent : environmentContent.split(/\r?\n/).filter((line) => !/^\s*(?:PORT|HOST)\s*=/.test(line)).join('\n');
    await rm(join(destination, '.env'), { force: true });
    await writeFile(join(destination, '.env'), `${runtimeEnvironment}\n${project.serviceType === 'worker' ? '' : `PORT=${project.port}\nHOST=127.0.0.1\n`}`, { mode: 0o600 });
    await reportPhase('source_copy', 'passed', 'Go candidate source was prepared.');
    // Go's default cache may live in a protected home directory under systemd.
    // Keep caches outside immutable releases and ignore ambient Go workspaces,
    // flags and automatic toolchain downloads so the host compiler is explicit.
    const cache = join(projectRoot, project.slug, 'go-cache');
    await mkdir(cache, { recursive: true, mode: 0o750 });
    const env = goBaseEnvironment();
    Object.assign(env, { GOCACHE: join(cache, 'build'), GOMODCACHE: join(cache, 'modules'), GOPATH: join(cache, 'gopath'), GOENV: 'off', GOWORK: 'off', GOTOOLCHAIN: 'local', GOFLAGS: '-modcacherw', CGO_ENABLED: '0' });
    const options = { cwd: destination, env, timeout: 300_000 };
    await runCandidateRuntime('go', ['version'], options, 'The host Go compiler is missing. Install a compatible Go compiler at /usr/local/bin/go, then retry deployment.', environmentContent);
    await reportPhase('dependencies', 'started', 'Downloading Go module dependencies.');
    await runCandidateRuntime('go', ['mod', 'download'], options, 'Go dependency download failed. Check go.mod, module access and the required Go version.', environmentContent);
    await reportPhase('dependencies', 'passed', 'Go module dependencies downloaded.');
    await reportPhase('build', 'started', `Building Go main package ${project.goPackage}.`);
    const name = await runCandidateRuntime('go', ['list', '-mod=readonly', '-f', '{{.Name}}', project.goPackage], options, 'Go package could not be loaded. Check the package path, go.mod and go.sum.', environmentContent);
    if (name.trim() !== 'main') throw new InputError('Go package must be an executable main package.');
    // Remove any repository-provided output, including a symlink, before build.
    await rm(join(destination, goBinaryName()), { force: true });
    await runCandidateRuntime('go', ['build', '-mod=readonly', '-trimpath', '-o', goBinaryName(), project.goPackage], options, 'Go build failed. Check source, module checksums and the installed Go version.', environmentContent);
    await chmod(join(destination, goBinaryName()), 0o750);
    await reportPhase('build', 'passed', 'Go binary built successfully.');
    if (project.serviceType === 'worker') await reportPhase('candidate_health', 'skipped', 'Worker candidate execution is deferred until activation to prevent duplicate processing.');
    else await healthCheckCandidate(destination, project, storedProject, vault, reportPhase);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function prepareNativeRelease(project, release, storedProject, vault, projectRoot, reportPhase = async () => {}) {
  const source = repositoryDirectory(project, projectRoot);
  const destination = join(projectRoot, project.slug, 'releases', release.id);
  const packagePath = join(source, 'package.json');
  const sourceExists = await stat(source).then((item) => item.isDirectory()).catch(() => false);
  if (!sourceExists) throw new InputError('The synced repository is missing. Sync it again before deploying.');
  let packageJson;
  try { packageJson = JSON.parse(await readFile(packagePath, 'utf8')); } catch { throw new InputError('The synced repository has no valid package.json.'); }
  validatePackageScripts(packageJson, project);
  if (project.runtime === 'node') {
    try { project.packageManager = await readNodePackageManager(source, project.nodeMajor || 24, project.nodePackageManager); }
    catch (error) { throw new InputError(error.message); }
  }
  const manager = project.packageManager?.name || project.runtime;
  const hasLockfile = await hasRuntimeLockfile(source, manager);
  try {
    await reportPhase('source_copy', 'started', 'Copying the synced repository into an isolated candidate release.');
    await mkdir(join(projectRoot, project.slug, 'releases'), { recursive: true, mode: 0o750 });
    await copyCandidateSource(source, destination);
    await reportPhase('source_copy', 'passed', 'Candidate source was prepared.');
    const environmentContent = storedProject.environment?.encryptedContent ? vault?.decrypt(storedProject.environment.encryptedContent) ?? '' : '';
    if (project.serviceType === 'worker' || storedProject.environment?.encryptedContent) {
      if (storedProject.environment?.encryptedContent && !vault) throw new InputError('Credential vault is not configured.');
      await writeFile(join(destination, '.env'), environmentContent, { mode: 0o600 });
    }
    await runCandidateRuntime(project, ['--version'], {}, `The host ${runtimeLabel(project.runtime)} runtime is missing. Re-run the Strckro installer.`);
    if (manager === 'pnpm') {
      await reportPhase('dependencies', 'started', 'Checking the optional host pnpm installation.');
      try {
        const version = await assertPnpmAvailable(project, run, {
          timeout: 10_000, env: nodeRuntimeEnvironment(project.nodeMajor || 24)
        });
        await reportPhase('dependencies', 'started', `Using installed pnpm ${version}.`);
      } catch (error) {
        throw new DeploymentFailure(error.message, redactBuildOutput(error.commandOutput || error.message, environmentContent));
      }
    }
    await installCandidateDependencies({
      hasLockfile,
      runtime: manager,
      environmentContent,
      runNpm: (args, options) => runProjectPackageCommand(project, args, options),
      options: { cwd: destination, timeout: 300_000, ...(project.runtime === 'node' ? { env: nodeRuntimeEnvironment(project.nodeMajor || 24) } : {}) },
      reportPhase
    });
    await generateCandidatePrisma(project, destination, packageJson, environmentContent, reportPhase);
    if (project.buildScript) {
      await reportPhase('build', 'started', `Running ${manager === 'pnpm' ? 'pnpm' : runtimeLabel(project.runtime)} script "${project.buildScript}".`);
      await runCandidateRuntime(project, ['run', project.buildScript], { cwd: destination, timeout: 300_000 }, `Candidate build script "${project.buildScript}" failed.`, environmentContent);
      await reportPhase('build', 'passed', `Build script "${project.buildScript}" passed.`);
    } else {
      await reportPhase('build', 'skipped', 'No build script is configured for this project.');
    }
    if (project.serviceType === 'worker') await reportPhase('candidate_health', 'skipped', 'Worker candidate execution is deferred until activation to prevent duplicate processing.');
    else await healthCheckCandidate(destination, project, storedProject, vault, reportPhase);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function generateCandidatePrisma(project, directory, manifest, environmentContent, reportPhase = async () => {}, execute = run) {
  let prisma;
  try { prisma = await detectPrismaProject(directory, manifest); }
  catch (error) { throw new DeploymentFailure(error.message, redactBuildOutput(error.message, environmentContent)); }
  if (!prisma) return;
  const contract = prisma.args[0] === 'contract';
  await reportPhase('build', 'started', contract ? 'Prisma 8 detected. Emitting the contract before build.' : 'Prisma detected. Generating the client before build.');
  let env = candidateRuntimeEnvironment({ environmentContent, candidatePort: project.candidatePort, serviceType: project.serviceType });
  if (project.runtime === 'node') env = nodeRuntimeEnvironment(project.nodeMajor || 24, env);
  env.PRISMA_GENERATE_SKIP_AUTOINSTALL = '1';
  const command = project.runtime === 'bun' ? runtimeExecutable(project) : `${nodeBin(project.nodeMajor || 24)}/node`;
  try {
    await execute(command, [prisma.cli, ...prisma.args], { cwd: directory, env, timeout: 300_000 });
  } catch (error) {
    throw new DeploymentFailure(contract ? 'Prisma contract emission failed. Check the contract, Prisma config and deployment environment.' : 'Prisma client generation failed. Check the Prisma schema, config and deployment environment.', redactBuildOutput(error.commandOutput || error.message, environmentContent));
  }
  await reportPhase('build', 'passed', contract ? 'Prisma contract emitted. Database migrations are not run automatically.' : 'Prisma client generated. Database migrations are not run automatically.');
}

// fs.cp() accepts numeric copy-file flags for `mode`; passing the string
// "preserve" fails on Node.js 24 before a candidate can be built.

export async function copyCandidateSource(source, destination, { python = false, php = false } = {}) {
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => !['.git', 'node_modules', ...(python ? ['.venv', 'venv', '__pycache__', '.hostmgr-python-ready'] : []), ...(php ? ['vendor', '.composer', '.hostmgr-php-ready'] : [])].includes(basename(path))
  });
}

export function validateDeployProject(project) {
  return project.runtime === 'docker-compose'
    ? validateDockerComposeProject({ ...project, environment: {} })
    : validateNativeProject({ ...project, environment: {} });
}

export async function prepareDockerRelease(project, release, storedProject, vault, projectRoot, reportPhase = async () => {}) {
  const source = repositoryDirectory(project, projectRoot);
  const destination = join(projectRoot, project.slug, 'releases', release.id);
  const sourceExists = await stat(source).then((item) => item.isDirectory()).catch(() => false);
  if (!sourceExists) throw new InputError('The synced repository is missing. Sync it again before deploying.');
  try {
    await reportPhase('source_copy', 'started', 'Copying the synced repository into an isolated Docker Compose release.');
    await mkdir(join(projectRoot, project.slug, 'releases'), { recursive: true, mode: 0o750 });
    await copyCandidateSource(source, destination);
    const composePath = join(destination, project.composeFile);
    if (!(await stat(composePath).then((item) => item.isFile()).catch(() => false))) throw new InputError('The configured Docker Compose file was not found in the repository directory.');
    await reportPhase('source_copy', 'passed', 'Docker Compose release source was prepared.');
    if (storedProject.environment?.encryptedContent) {
      if (!vault) throw new InputError('Credential vault is not configured.');
      await writeFile(join(destination, '.env'), vault.decrypt(storedProject.environment.encryptedContent), { mode: 0o600 });
    }
    await reportPhase('docker_preflight', 'started', 'Checking Docker Compose release files; host activation will validate the trusted project configuration.');
    await reportPhase('docker_preflight', 'passed', 'Docker Compose release files are ready for controlled host activation.');
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function healthCheckCandidate(cwd, project, storedProject, vault, reportPhase = async () => {}) {
  if (project.serviceType === 'worker') throw new InputError('Worker candidates must not be started before host activation.');
  if (!project.healthCheckEnabled) {
    await reportPhase('candidate_health', 'skipped', 'Candidate health check is disabled for this project.');
    return;
  }
  await reportPhase('candidate_health', 'started', `Starting the candidate and checking ${project.healthCheckPath}.`);
  const environmentContent = storedProject.environment?.encryptedContent ? vault?.decrypt(storedProject.environment.encryptedContent) ?? '' : '';
  let environment = candidateRuntimeEnvironment({
    environmentContent,
    ...(project.runtime === 'go' ? { baseEnvironment: goBaseEnvironment() } : {}),
    candidatePort: project.candidatePort
  });
  if (project.runtime === 'node') environment = nodeRuntimeEnvironment(project.nodeMajor || 24, environment);
  const pnpm = project.packageManager?.name === 'pnpm' ? pnpmCommand(project, ['run', project.startScript]) : null;
  const command = project.runtime === 'go' ? join(cwd, goBinaryName()) : pnpm?.command || runtimeExecutable(project);
  const args = project.runtime === 'go' ? [] : pnpm?.args || ['run', project.startScript];
  const candidate = spawn(command, args, { cwd, env: environment, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  let candidateOutput = '';
  let startupError = null;
  const appendCandidateOutput = (chunk) => { candidateOutput = appendCommandOutput(candidateOutput, chunk); };
  candidate.stdout?.on('data', appendCandidateOutput);
  candidate.stderr?.on('data', appendCandidateOutput);
  let exited = false;
  candidate.once('error', (error) => { startupError = error; exited = true; });
  candidate.once('exit', () => { exited = true; });
  try {
    const deadline = Date.now() + project.healthCheckTimeoutMs;
    while (Date.now() < deadline && !exited) {
      if (await requestHealth(project.candidatePort, project.healthCheckPath)) return;
      await delay(250);
    }
    const failureLog = redactBuildOutput([candidateOutput, startupError?.message].filter(Boolean).join('\n'), environmentContent);
    if (startupError) throw new DeploymentFailure(`The host ${runtimeLabel(project.runtime)} runtime could not start the project. Re-run the Strckro installer.`, failureLog);
    if (exited) throw new DeploymentFailure(`Candidate ${project.runtime === 'go' ? 'Go binary' : `start script "${project.startScript}"`} exited before the health check passed.`, failureLog);
    throw new DeploymentFailure(`Candidate health check did not pass before its timeout (port ${project.candidatePort}, path ${project.healthCheckPath}).`, failureLog);
  } finally {
    if (!exited) stopCandidate(candidate, 'SIGTERM');
    // Do not leave a candidate listening on its temporary port if a project
    // ignores SIGTERM during a failed health check.
    setTimeout(() => { if (!exited) stopCandidate(candidate, 'SIGKILL'); }, 2_000).unref();
  }
}

function stopCandidate(candidate, signal) {
  try {
    if (process.platform !== 'win32' && candidate.pid) process.kill(-candidate.pid, signal);
    else candidate.kill(signal);
  } catch {}
}

async function runCandidateRuntime(runtimeInput, args, options, failure, environmentContent = '') {
  try {
    const runtime = typeof runtimeInput === 'string' ? runtimeInput : runtimeInput.runtime;
    const runtimeOptions = runtime === 'node' ? { ...options, env: nodeRuntimeEnvironment(runtimeInput.nodeMajor || 24, options.env) } : options;
    return await runProjectPackageCommand(runtimeInput, args, runtimeOptions);
  } catch (error) {
    throw new DeploymentFailure(failure, redactBuildOutput(error?.commandOutput, environmentContent));
  }
}

function runProjectPackageCommand(project, args, options) {
  // Probe Node/npm separately; project install/build/start use the selected manager.
  if (project.packageManager?.name === 'pnpm' && options.cwd) {
    const invocation = pnpmCommand(project, args);
    return run(invocation.command, invocation.args, options);
  }
  return run(runtimeExecutable(project), args, options);
}

/**
 * Install dependencies for an isolated candidate without modifying the synced
 * Git checkout. A healthy lockfile uses the selected package manager's frozen
 * install. npm/Bun retain their legacy stale-lock fallback; pnpm fails closed
 * on a stale lock. An absent lock resolves only inside the candidate, leaving
 * the synced Git checkout unchanged.
 */

export async function installCandidateDependencies({ hasLockfile, runtime = 'node', runNpm, options, environmentContent = '', reportPhase = async () => {} }) {
  const bun = runtime === 'bun';
  const pnpm = runtime === 'pnpm';
  const manager = pnpm ? 'pnpm' : bun ? 'Bun' : 'npm';
  const lockfile = pnpm ? 'pnpm-lock.yaml' : bun ? 'bun.lock' : 'package-lock.json';
  const pnpmOptions = ['--prod=false', '--virtual-store-dir=node_modules/.pnpm', '--config.enable-global-virtual-store=false'];
  const frozenArgs = pnpm ? ['install', '--frozen-lockfile', ...pnpmOptions] : bun ? ['install', '--frozen-lockfile'] : ['ci'];
  const installArgs = pnpm ? ['install', '--no-frozen-lockfile', ...pnpmOptions] : ['install'];
  if (!hasLockfile) {
    await reportPhase('dependencies', 'started', `No ${lockfile} was found. Installing dependencies with ${manager} for this candidate.`);
    return installUnlockedCandidateDependencies(runNpm, options, reportPhase, manager, installArgs, environmentContent);
  }

  await reportPhase('dependencies', 'started', `Installing locked dependencies with ${manager}.`);
  try {
    await runNpm(frozenArgs, options);
    await reportPhase('dependencies', 'passed', `Locked dependencies installed with ${manager}.`);
    return 'locked';
  } catch (error) {
    // A pnpm lock mismatch must be fixed in Git; do not silently change its tree.
    if (pnpm || !isLockfileFailure(error, runtime)) throw new DeploymentFailure(`Candidate dependency installation failed. Check ${lockfile} and package dependencies.`, redactBuildOutput(error.commandOutput || error.message, environmentContent));
    await reportPhase('dependencies', 'started', `The lockfile is incompatible with package.json. Retrying ${manager} install for this candidate.`);
    return installUnlockedCandidateDependencies(runNpm, options, reportPhase, manager, installArgs, environmentContent);
  }
}

async function installUnlockedCandidateDependencies(runNpm, options, reportPhase, manager = 'npm', installArgs = ['install'], environmentContent = '') {
  try {
    await runNpm(installArgs, options);
    await reportPhase('dependencies', 'passed', `Dependencies installed with ${manager} for this candidate; the synced Git checkout was not changed.`);
    return 'unlocked';
  } catch (error) {
    throw new DeploymentFailure('Candidate dependency installation failed. Check package.json and package dependencies.', redactBuildOutput(error.commandOutput || error.message, environmentContent));
  }
}

function isLockfileFailure(error, runtime) {
  const message = String(error?.message ?? '');
  if (runtime === 'bun') return /frozen-lockfile|lockfile|package\.json.*bun\.lock|bun\.lock.*package\.json/i.test(message);
  return /npm(?: error)? code EUSAGE|package-lock\.json|package lock|missing: .* from lock file/i.test(message);
}

export async function hasRuntimeLockfile(source, runtime) {
  const names = runtime === 'pnpm' ? ['pnpm-lock.yaml'] : runtime === 'bun' ? ['bun.lock', 'bun.lockb'] : ['package-lock.json'];
  return (await Promise.all(names.map((name) => stat(join(source, name)).then((item) => item.isFile()).catch(() => false)))).some(Boolean);
}

function runtimeExecutable(runtimeInput) {
  const runtime = typeof runtimeInput === 'string' ? runtimeInput : runtimeInput.runtime;
  if (runtime === 'go') return process.env.HOSTMGR_GO_PATH || '/usr/local/bin/go';
  if (runtime === 'bun') return process.env.HOSTMGR_BUN_PATH || '/usr/local/bin/bun';
  const major = typeof runtimeInput === 'string' ? 24 : (runtimeInput.nodeMajor || 24);
  return major === 24 ? (process.env.HOSTMGR_NPM_PATH || '/usr/local/bin/npm') : `${nodeBin(major)}/npm`;
}

function runtimeLabel(runtime) {
  if (runtime === 'go') return 'Go';
  return runtime === 'bun' ? 'Bun' : 'Node.js/npm';
}

async function requestHealth(port, path) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1_000), redirect: 'manual' });
    return response.status >= 200 && response.status < 400;
  } catch { return false; }
}

export function parseEnvironment(content) {
  return Object.fromEntries(parseEnvironmentDocument(content).variables.map(({ key, value }) => [key, value]));
}

export function candidateRuntimeEnvironment({ environmentContent = '', candidatePort, baseEnvironment = process.env, serviceType = 'web' }) {
  if (serviceType === 'worker') {
    const { PORT, HOST, ...base } = baseEnvironment;
    return { ...base, ...parseEnvironment(environmentContent), HOSTMGR_CANDIDATE: 'true' };
  }
  return {
    ...baseEnvironment,
    ...parseEnvironment(environmentContent),
    PORT: String(candidatePort),
    HOST: '127.0.0.1',
    HOSTMGR_CANDIDATE: 'true'
  };
}

export function serializeEnvironment(environment) {
  return Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join('\n') + (Object.keys(environment).length ? '\n' : '');
}

export async function projectRevision(project, projectRoot) {
  try { return await run('git', ['-C', repositoryRoot(project, projectRoot), 'rev-parse', 'HEAD']); }
  catch { return null; }
}

export function projectWorkspace(project, projectRoot) {
  return join(projectRoot, project.slug);
}

export function repositoryRoot(project, projectRoot) {
  return join(projectWorkspace(project, projectRoot), 'repository');
}

export function repositoryDirectory(project, projectRoot) {
  return join(repositoryRoot(project, projectRoot), ...(project.directory ?? '/').split('/').filter(Boolean));
}

export async function activateOnHost(socketPath, slug, releaseId) {
  const result = await callHostHelper(socketPath, { operation: 'activate-project', slug, releaseId });
  if (!result.ok) throw new DeploymentFailure(result.error || 'Deployment helper rejected the activation.', result.buildOutput);
  return result;
}

export async function probeProjectRuntime({ socketPath, project }) {
  const result = await callHostHelper(socketPath, { operation: 'project-runtime-status', slug: project.slug });
  return result.ok && ['active', 'down', 'off'].includes(result.state) ? { state: result.state } : { state: 'unknown' };
}

export class DeploymentFailure extends Error {
  constructor(message, failureLog = null) {
    super(message);
    this.failureLog = typeof failureLog === 'string' && failureLog ? failureLog.slice(-MAX_BUILD_LOG_BYTES) : null;
  }
}

export function redactBuildOutput(output, environmentContent = '') {
  let safe = String(output ?? '').replace(/\r\n?/g, '\n').trim();
  if (!safe) return null;
  const values = parseEnvironmentDocument(String(environmentContent ?? '')).variables
    .map(({ value }) => value)
    .filter((value) => typeof value === 'string' && value.length >= 3)
    .sort((left, right) => right.length - left.length);
  for (const value of new Set(values)) safe = safe.split(value).join('<redacted>');
  safe = safe
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1<redacted>@')
    .replace(/((?:_authToken|_auth|password)\s*[=:]\s*)[^\s'"\\]+/gi, '$1<redacted>')
    .replace(/\b(authorization\s*:\s*(?:bearer\s+)?)[^\s'"\\]+/gi, '$1<redacted>')
    .replace(/\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*([=:])\s*([^\s'"\\]+)/g, '$1$2<redacted>');
  if (Buffer.byteLength(safe, 'utf8') > MAX_BUILD_LOG_BYTES) {
    const marker = '… earlier deployment output omitted …\n';
    const tail = Buffer.from(safe, 'utf8').subarray(-(MAX_BUILD_LOG_BYTES - Buffer.byteLength(marker) - 3)).toString('utf8');
    safe = marker + tail;
  }
  return safe;
}

export function safeDeploymentFailure(error) {
  if (error instanceof DeploymentFailure || error instanceof InputError) return error.message.slice(0, 240);
  return 'Candidate build, health check, or activation failed.';
}
