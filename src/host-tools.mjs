import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { TOOLS, SUPPORTED_NODE_MAJOR } from './core.mjs';
import { NODE_VERSIONS } from '../scripts/node-versions.mjs';
import { pnpmPaths, PNPM_PATH } from '../scripts/node-package-manager.mjs';
import { collectHostMetrics } from './metrics.mjs';
import { here } from './paths.mjs';

const HOST_TOOL_COMMANDS = {
  pnpm: [[PNPM_PATH, ['--config.manage-package-manager-versions=false', '--config.pm-on-fail=error', '--config.verify-deps-before-run=false', '--version']]],
  nginx: [['/usr/sbin/nginx', ['-v']]],
  certbot: [['/usr/bin/certbot', ['--version']]],
  git: [['/usr/bin/git', ['--version']]],
  docker: [['/usr/bin/docker', ['--version']], ['/usr/bin/docker', ['compose', 'version']]],
  go: [['/usr/local/bin/go', ['version']]],
  python: [['/usr/bin/python3', ['--version']], ['/usr/bin/python3', ['-c', 'import venv']]],
  php: [['/usr/bin/php', ['-v']]],
  mail: [['/usr/sbin/postconf', ['mail_version']], ['/usr/sbin/dovecot', ['--version']], ['/usr/sbin/opendkim', ['-V']]]
};

export async function installedSoftwareVersion() {
  const packageInfo = JSON.parse(await readFile(join(here, '..', 'package.json'), 'utf8'));
  if (typeof packageInfo.version !== 'string') throw new Error('package.json version is missing.');
  return packageInfo.version;
}

export async function doctorReport(state, mode, toolProbe = probeHostTools) {
  const tools = mode === 'host' ? await toolProbe(Object.values(state.tools)) : Object.values(state.tools);
  const resources = await collectHostMetrics();
  return {
    generatedAt: new Date().toISOString(),
    mode,
    supportedNodeMajor: SUPPORTED_NODE_MAJOR,
    supportedNodeMajors: Object.keys(NODE_VERSIONS).map(Number),
    portalNodeVersion: process.version,
    host: {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      memoryBytes: resources.memoryTotalBytes,
      memoryUsedBytes: resources.memoryUsedBytes,
      diskUsedBytes: resources.diskUsedBytes,
      diskTotalBytes: resources.diskTotalBytes,
      cpuPercent: resources.cpuPercent,
      uptimeSeconds: resources.uptimeSeconds
    },
    tools,
    warning: mode === 'demo' ? 'Sandbox mode: installer operations are simulated and do not change the Docker host.' : null
  };
}

/**
 * Host mode deliberately does not trust the persisted install state. Package
 * state can change outside this service, so every doctor refresh probes the
 * fixed executable paths used by the Ubuntu installer.
 */

export async function probeHostTools(storedTools, execute = probeExecutable) {
  return Promise.all(storedTools.map(async (tool) => {
    const commands = HOST_TOOL_COMMANDS[tool.id];
    if (!commands) return { ...tool, simulated: false, observedAt: new Date().toISOString() };
    let results;
    if (tool.id === 'pnpm') {
      let observed = { ok: false, output: '' };
      for (const path of pnpmPaths(Number(process.versions.node.split('.')[0]))) {
        observed = await execute(path, commands[0][1]);
        if (observed.ok) break;
      }
      results = [observed];
    } else results = await Promise.all(commands.map(([command, args]) => execute(command, args)));
    let extra = [];
    if (tool.id === 'php') {
      const composerPaths = process.env.HOSTMGR_COMPOSER_PATH ? [process.env.HOSTMGR_COMPOSER_PATH] : ['/usr/local/bin/composer', '/usr/bin/composer'];
      let composer = { ok: false, output: '' };
      for (const path of composerPaths) {
        composer = await execute(path, ['--version']);
        if (composer.ok) break;
      }
      extra = [composer];
    }
    const combined = [...results, ...extra];
    const installed = combined.every((result) => result.ok);
    return {
      ...tool,
      status: installed ? 'Installed' : 'Missing',
      version: installed ? combined.map((result) => compactVersion(result.output)).filter(Boolean).join(' · ') || 'Installed' : null,
      simulated: false,
      observedAt: new Date().toISOString()
    };
  }));
}

function probeExecutable(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.once('error', () => resolve({ ok: false, output: '' }));
    child.once('close', (code) => resolve({ ok: code === 0, output: `${stdout}\n${stderr}` }));
  });
}

function compactVersion(output) {
  return String(output ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function demoInstall(tool) {
  return { version: 'sandbox-simulated', detail: `Validated allowlisted install request for ${TOOLS[tool].package}; no host package was changed.` };
}

// Only these fields, each checked, cross from the root helper to the browser.
