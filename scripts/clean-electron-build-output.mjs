import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GENERATED_OUTPUT = /^(?:main\.js(?:\.map)?|(?:main-app|chunk|app-paths|user-data-migration)-[A-Z0-9]{8}\.js(?:\.map)?)$/;
const GENERATED_CHUNK = /^(?:main-app|chunk|app-paths|user-data-migration)-[A-Z0-9]{8}\.js(?:\.map)?$/;

export async function cleanElectronBuildOutput(distDir = defaultDistDir()) {
  const outputDir = resolve(distDir);
  const outputInfo = await lstatOrNull(outputDir);
  if (!outputInfo) return;
  if (outputInfo.isSymbolicLink() || !outputInfo.isDirectory()) {
    throw new Error('Electron build output must be a regular directory');
  }

  for (const name of await readdir(outputDir)) {
    if (!GENERATED_OUTPUT.test(name)) continue;
    const path = join(outputDir, name);
    const info = await lstatOrNull(path);
    if (info?.isFile() && !info.isSymbolicLink()) await unlink(path);
  }

  const previousChunkDir = join(outputDir, 'chunks');
  const chunkDirInfo = await lstatOrNull(previousChunkDir);
  if (!chunkDirInfo || chunkDirInfo.isSymbolicLink() || !chunkDirInfo.isDirectory()) return;
  for (const name of await readdir(previousChunkDir)) {
    if (!GENERATED_CHUNK.test(name)) continue;
    const path = join(previousChunkDir, name);
    const info = await lstatOrNull(path);
    if (info?.isFile() && !info.isSymbolicLink()) await unlink(path);
  }
  if ((await readdir(previousChunkDir)).length === 0) await rmdir(previousChunkDir);
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function defaultDistDir() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await cleanElectronBuildOutput();
}
