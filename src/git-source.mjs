import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { InputError } from './core.mjs';
import { scanProjectRuntimeDirectory } from './project-runtime.mjs';
import { AccessError } from './access-api.mjs';
import { prepareGitCredentials, assertSafeGitRepositoryConfig } from './git-credentials.mjs';
import { projectWorkspace, repositoryRoot } from './candidate-runtime.mjs';
import { run } from './process-runner.mjs';
import { assertRequestAuthorization } from './http.mjs';

export async function cloneInSandbox(project, credential, vault, projectRoot, prepareAuthentication = prepareGitCredentials) {
  if (project.protocol === 'ssh') return { status: 'needs_ssh_key', at: new Date().toISOString(), detail: 'Create and register the project deploy key before cloning with SSH.' };
  const workspace = projectWorkspace(project, projectRoot);
  const target = repositoryRoot(project, projectRoot);
  await mkdir(workspace, { recursive: true, mode: 0o750 });
  let authentication;
  try {
    authentication = await prepareAuthentication({ repository: project.repository, credential, vault, scratchRoot: workspace });
    const { env, args, cwd } = authentication;
    const exists = await stat(join(target, '.git')).then(() => true).catch(() => false);
    if (!exists) {
      // The target directory belongs exclusively to this project. A prior
      // interrupted clone can leave files without .git, which makes every
      // retry fail with "destination path already exists".
      const incompleteTarget = await stat(target).then(() => true).catch(() => false);
      if (incompleteTarget) await rm(target, { recursive: true, force: true });
      await run('git', [...args, 'clone', '--branch', project.branch, '--single-branch', authentication.repository, target], { env, cwd });
    }
    else {
      // The project's repository URL can change after the first sync (an
      // edit). Without repointing origin first, fetch/reset would silently
      // keep pulling the previously configured repository.
      await assertSafeGitRepositoryConfig(target, authentication);
      await run('git', [...args, '-C', target, 'remote', 'set-url', 'origin', authentication.repository], { env, cwd });
      await run('git', [...args, '-C', target, 'fetch', '--prune', 'origin', project.branch], { env, cwd });
      await run('git', [...args, '-C', target, 'checkout', '--force', project.branch], { env, cwd });
      await run('git', [...args, '-C', target, 'reset', '--hard', `origin/${project.branch}`], { env, cwd });
    }
    const revision = await run('git', [...args, '-C', target, 'rev-parse', 'HEAD'], { env, cwd });
    return { status: 'synced', at: new Date().toISOString(), revision, detail: 'Repository cloned or pulled in the sandbox.' };
  } catch (error) {
    return { status: 'failed', at: new Date().toISOString(), detail: `Repository sync failed: ${safeGitSyncFailure(error)}` };
  } finally { await authentication?.cleanup(); }
}

export function safeGitSyncFailure(error) {
  if (error instanceof InputError) return error.message;
  const message = String(error?.message ?? '');
  if (/requested URL returned error:\s*30[12378]|redirect.*(?:refused|not allowed)|redirection/i.test(message)) return 'repository redirect was refused; use the canonical HTTPS repository URL.';
  if (/could not resolve host|network is unreachable|connection timed out|failed to connect/i.test(message)) return 'network connection to the repository failed.';
  if (/remote branch .* not found|couldn.t find remote ref/i.test(message)) return 'the configured branch was not found.';
  if (/authentication failed|could not read username|terminal prompts disabled/i.test(message)) return 'repository authentication was rejected.';
  if (/permission denied|eacces/i.test(message)) return 'the project workspace is not writable.';
  if (/enoent|spawn git/i.test(message)) return 'the Git executable is unavailable to the service.';
  if (/destination path .* already exists|not an empty directory/i.test(message)) return 'an incomplete project workspace could not be reset.';
  if (/timed out/i.test(message)) return 'the Git operation timed out.';
  return 'Git exited without a classified error.';
}

export async function listRemoteBranches({ repository, credential, vault, scratchRoot }) {
  const directory = join(scratchRoot, `.git-branches-${randomUUID()}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let authentication;
  try {
    authentication = await prepareGitCredentials({ repository, credential, vault, scratchRoot: directory });
    const output = await run('git', [...authentication.args, 'ls-remote', '--heads', authentication.repository], { env: authentication.env, cwd: authentication.cwd, timeout: 30_000 });
    return output.split('\n').map((line) => line.split('\t')[1]?.replace(/^refs\/heads\//, '')).filter(Boolean);
  } finally {
    await authentication?.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function detectProjectRuntime({ repository, protocol, branch, directory, credential, vault, scratchRoot }) {
  if (protocol === 'ssh') {
    return {
      available: false,
      recommendedRuntime: null,
      confidence: 'unknown',
      evidence: [],
      composeFile: null,
      composeService: null,
      composeServices: [],
      buildScript: null,
      startScript: null,
      notice: 'ตรวจอัตโนมัติผ่าน SSH จะใช้ได้หลัง Portal รองรับ deploy key สำหรับการอ่าน repository'
    };
  }
  const workspace = join(scratchRoot, `.git-runtime-${randomUUID()}`);
  const checkout = join(workspace, 'repository');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  let authentication;
  try {
    authentication = await prepareGitCredentials({ repository, credential, vault, scratchRoot: workspace });
    await run('git', [...authentication.args, 'clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', branch, authentication.repository, checkout], { env: authentication.env, cwd: authentication.cwd, timeout: 120_000 });
    return await scanProjectRuntimeDirectory(checkout, directory);
  } finally {
    await authentication?.cleanup();
    await rm(workspace, { recursive: true, force: true });
  }
}

export function safeGitBranchFailure(error) {
  if (error instanceof InputError) return error.message;
  const message = String(error?.message ?? '');
  if (/requested URL returned error:\s*30[12378]|redirect.*(?:refused|not allowed)|redirection/i.test(message)) return 'repository redirect was refused; use the canonical HTTPS repository URL.';
  if (/could not resolve host|network is unreachable|connection timed out|failed to connect/i.test(message)) return 'network connection to the repository failed.';
  if (/authentication failed|could not read username|terminal prompts disabled/i.test(message)) return 'repository authentication was rejected.';
  if (/permission denied|eacces/i.test(message)) return 'repository access was denied.';
  if (/enoent|spawn git/i.test(message)) return 'the Git executable is unavailable to the service.';
  if (/timed out/i.test(message)) return 'the Git operation timed out.';
  return 'Git could not read the remote branch list.';
}

export function normalizeBranches(branches) {
  if (!Array.isArray(branches)) throw new InputError('Git returned an invalid branch list.');
  return [...new Set(branches.filter((branch) => typeof branch === 'string' && /^[A-Za-z0-9._/-]{1,100}$/.test(branch) && !branch.startsWith('-')))].sort((left, right) => left.localeCompare(right));
}

export function credentialForRepository(state, credentialId, repository, organizationId) {
  assertRequestAuthorization(state);
  const credential = state.credentials.find((item) => item.id === credentialId);
  if (!credential) throw new InputError('Selected credential was not found.');
  if (credential.organizationId && credential.organizationId !== organizationId) throw new AccessError('Selected credential is not available for this organization.');
  const host = repositoryHost(repository);
  if (credential.host && host && credential.host !== host) throw new InputError(`Selected credential is scoped to ${credential.host}, not ${host}.`);
  if (!credential.host) throw new InputError('Selected credential has no Git host scope. Recreate it before use.');
  return credential;
}

function repositoryHost(repository) {
  const value = String(repository ?? '').trim();
  const ssh = value.match(/^git@([^:]+):/i);
  if (ssh) return ssh[1].toLowerCase();
  try { return new URL(value).hostname.toLowerCase(); }
  catch { return null; }
}
