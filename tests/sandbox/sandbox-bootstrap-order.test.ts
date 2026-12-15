/**
 * Regression guard for the one ordering rule sandbox isolation rests on: the
 * bootstrap must be evaluated before ANY module that computes a path at import
 * time (the logger's log dir, persistence-paths' global files). A reordered
 * import silently sends a sandbox's logs and config to the real app-data dir.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
});
