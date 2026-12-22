/**
 * Regression guard for the one ordering rule sandbox isolation rests on: the
 * bootstrap must be evaluated before ANY module that computes a path at import
 * time (the logger's log dir, persistence-paths' global files). A reordered
 * import silently sends a sandbox's logs and config to the real app-data dir.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { build } from 'esbuild';

const root = resolve(__dirname, '../..');
const imports = (file: string) =>
  [...readFileSync(resolve(root, file), 'utf8').matchAll(/^import\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/gm)].map(m => m[1]);

describe('sandbox bootstrap ordering', () => {
  it('main.ts imports the bootstrap before everything else', () => {
    expect(imports('src/electron/main.ts')[0]).toBe('./sandbox-bootstrap.js');
  });

  it('the bootstrap only imports leaf modules that cannot load the logger first', () => {
    const forbidden = /logger|persistence|project-store|session\/|config\/|ipc\//;
    for (const file of ['src/electron/sandbox-bootstrap.ts', 'src/utils/sandbox.ts', 'src/utils/sandbox-state.ts', 'src/utils/app-paths.ts']) {
      for (const specifier of imports(file)) {
        expect(specifier, `${file} -> ${specifier}`).not.toMatch(forbidden);
      }
    }
  });

  it('keeps the runtime in a deferred chunk in the built main bundle', async () => {
    const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const buildCommand = packageJson.scripts['build:electron'] ?? '';
    const chunkNames = buildCommand.match(/--chunk-names=([^\s]+)/)?.[1];
    expect(chunkNames).toBe('[name]-[hash]');
    const result = await build({
      entryPoints: [resolve(root, 'src/electron/main.ts')],
      bundle: true,
      platform: 'node',
      packages: 'external',
      format: 'esm',
      splitting: true,
      outdir: resolve(root, 'dist-electron'),
      entryNames: '[name]',
      chunkNames,
      metafile: true,
      write: false,
    });
    const mainBundle = result.outputFiles.find(file => basename(file.path) === 'main.js');
    expect(mainBundle).toBeDefined();
    expect(mainBundle!.text).toMatch(/import\(["']\.\/main-app-[^"']+\.js["']\)/);
    expect(mainBundle!.text).not.toContain('registerIPCHandlers');
    expect(mainBundle!.text).not.toContain('new ConfigLoader');
    const runtimeChunk = result.outputFiles.find(file => basename(file.path).startsWith('main-app-'));
    expect(runtimeChunk).toBeDefined();
    expect(dirname(runtimeChunk!.path)).toBe(dirname(mainBundle!.path));

    const outputs = Object.entries(result.metafile.outputs);
    const mainOutput = outputs.find(([path]) => basename(path) === 'main.js');
    expect(mainOutput).toBeDefined();
    const outputByAbsolutePath = new Map(outputs.map(([path, metadata]) => [resolve(root, path), metadata]));
    const staticOutputPaths = new Set<string>();
    const pending = [resolve(root, mainOutput![0])];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (staticOutputPaths.has(current)) continue;
      staticOutputPaths.add(current);
      const metadata = outputByAbsolutePath.get(current);
      expect(metadata, `built output ${basename(current)} is listed`).toBeDefined();
      for (const imported of metadata!.imports) {
        if (imported.external) continue;
        const dependency = resolve(root, imported.path);
        expect(outputByAbsolutePath.has(dependency), `${basename(current)} -> ${imported.path}`).toBe(true);
        if (imported.kind !== 'dynamic-import') pending.push(dependency);
      }
    }
    const staticInputs = [...staticOutputPaths].flatMap(path => {
      const output = outputByAbsolutePath.get(path);
      return Object.keys(output?.inputs ?? {}).map(input => input.replace(/\\/g, '/'));
    });
    for (const deferredInput of [
      'src/config/loader.ts',
      'src/session/plan-manager.ts',
      'src/session/persistence-paths.ts',
      'src/session/global-persistence-paths.mjs',
      'src/electron/ipc/handlers.ts',
    ]) {
      expect(staticInputs.some(input => input.endsWith(deferredInput))).toBe(false);
    }
  });
});
