import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs script, no declarations
import { copyArtifactTree } from '../../scripts/copy-artifact-tree.mjs';

let root: string;
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function tree(): string {
  root = mkdtempSync(join(tmpdir(), 'helm-copy-tree-'));
  const art = join(root, 'src', 's1', 'a1');
  mkdirSync(art, { recursive: true });
  writeFileSync(join(art, 'v1.md'), 'one');
  writeFileSync(join(art, 'v2.md'), 'two');
  writeFileSync(join(art, 'meta.json'), '{"id":"a1"}');
  writeFileSync(join(root, 'src', 'layout.json'), '{"format":1}');
  return join(root, 'src');
}

describe('copyArtifactTree', () => {
  it('copies every folder and file, taking each meta.json before its version bodies', () => {
    const src = tree();
    const order: string[] = [];
    copyArtifactTree(src, join(root, 'dst'), {
      readdirSync, mkdirSync,
      copyFileSync: (from: string, to: string) => { order.push(from.split(/[\\/]/).pop()!); writeFileSync(to, readFileSync(from)); },
    });

    expect(readFileSync(join(root, 'dst', 's1', 'a1', 'v2.md'), 'utf8')).toBe('two');
    expect(order.indexOf('meta.json')).toBeLessThan(order.indexOf('v1.md'));
    expect(order.indexOf('meta.json')).toBeLessThan(order.indexOf('v2.md'));
  });

  it('skips what the app removes mid-copy instead of dying with a half-written point', () => {
    const src = tree();
    copyArtifactTree(src, join(root, 'dst'), {
      readdirSync, mkdirSync,
      copyFileSync: (from: string, to: string) => {
        if (from.endsWith('v1.md')) throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
        writeFileSync(to, readFileSync(from));
      },
    });

    const copied = readdirSync(join(root, 'dst', 's1', 'a1')).sort();
    expect(copied).toEqual(['meta.json', 'v2.md']);
  });

  it('still surfaces an error that is not a vanished file', () => {
    const src = tree();
    expect(() => copyArtifactTree(src, join(root, 'dst'), {
      readdirSync, mkdirSync,
      copyFileSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
    })).toThrow(/EACCES/);
  });
});
