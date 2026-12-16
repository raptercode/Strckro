import { spawn } from 'node:child_process';

const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;

export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout = appendCommandOutput(stdout, data); });
    child.stderr.on('data', (data) => { stderr = appendCommandOutput(stderr, data); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) return resolve(stdout.trim());
      const error = new Error(`Privileged helper failed (${code}): ${stderr.slice(0, 200)}`);
      error.commandOutput = `${stdout}\n${stderr}`;
      reject(error);
    });
  });
}

export function appendCommandOutput(existing, chunk) {
  const merged = Buffer.concat([Buffer.from(existing), Buffer.from(chunk)]);
  return (merged.length > MAX_COMMAND_OUTPUT_BYTES ? merged.subarray(-MAX_COMMAND_OUTPUT_BYTES) : merged).toString('utf8');
}
