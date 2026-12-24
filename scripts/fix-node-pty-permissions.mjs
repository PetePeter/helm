// node-pty 1.1.0 publishes its macOS spawn-helper without the executable bit, so every terminal
// fails with "posix_spawnp failed". Runs after npm install; packaging copies the mode it sets.
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Returns the helpers it made executable. */
export function fixNodePtyPermissions(nodePtyDir = defaultNodePtyDir(), platform = process.platform) {
  const prebuilds = join(nodePtyDir, 'prebuilds');
  if (platform !== 'darwin' || !existsSync(prebuilds)) return [];
  const helpers = readdirSync(prebuilds)
    .filter(name => name.startsWith('darwin-'))
    .map(name => join(prebuilds, name, 'spawn-helper'))
    .filter(helper => existsSync(helper));
  for (const helper of helpers) chmodSync(helper, 0o755);
  return helpers;
}

function defaultNodePtyDir() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'node-pty');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) fixNodePtyPermissions();
