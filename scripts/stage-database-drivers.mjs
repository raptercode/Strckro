import { spawnSync } from 'node:child_process';
import { access, mkdir, readFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATABASE_DRIVERS } from '../src/database-drivers.mjs';

const [liveRoot, npm] = process.argv.slice(2);
if (!liveRoot || !npm) throw new Error('Expected the live application directory and npm executable.');

const stagedRoot = fileURLToPath(new URL('..', import.meta.url));
const drivers = [];
for (const driver of Object.values(DATABASE_DRIVERS)) {
  const manifest = join(resolve(liveRoot), 'node_modules', driver.install, 'package.json');
  const source = await readFile(manifest, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (source === null) continue;
  const { name, version } = JSON.parse(source);
  if (name !== driver.install || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) {
    throw new Error(`Invalid installed package metadata for ${driver.install}.`);
  }
  drivers.push({ ...driver, spec: `${name}@${version}` });
}

if (drivers.length) {
  const driverDir = join(stagedRoot, '.database-drivers');
  await mkdir(driverDir);
  // Keep registry dependencies away from the pinned SQLite adapter on Node 20.
  const install = spawnSync(process.execPath, [
    npm, 'install', '--prefix', driverDir, '--omit=dev', '--no-save', '--ignore-scripts',
    '--no-audit', '--no-fund', ...drivers.map(({ spec }) => spec)
  ], { cwd: driverDir, stdio: 'inherit' });
  if (install.error) throw install.error;
  if (install.status !== 0) throw new Error('Could not restore the installed database drivers.');

  const modules = join(stagedRoot, 'node_modules');
  await mkdir(modules, { recursive: true });
  for (const driver of drivers) {
    const destination = join(modules, driver.install);
    await symlink(join('..', '.database-drivers', 'node_modules', driver.install), destination, 'dir');
    await access(fileURLToPath(import.meta.resolve(driver.import)));
  }
}
