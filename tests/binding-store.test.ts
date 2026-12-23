import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BindingStore } from '../src/config/binding-store.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let TEST_DIR: string;

beforeEach(() => { TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-binding-store-')); });
afterEach(() => fs.rmSync(TEST_DIR, { recursive: true, force: true }));

function fresh(): BindingStore {
  const store = new BindingStore(TEST_DIR);
  store.load();
  return store;
}

describe('BindingStore', () => {
  it('create seeds from bindings without sharing references', () => {
    const store = fresh();
    const seed = { A: { action: 'keyboard' as const, sequence: 'x' } };
    const id = store.create('Copy', seed);
    store.setButton(id, 'A', { action: 'keyboard', sequence: 'changed' });
    expect(seed.A.sequence).toBe('x');
  });

  it('stages a legacy per-CLI file for migration instead of treating it as profiles', () => {
    fs.writeFileSync(path.join(TEST_DIR, 'bindings.yaml'), 'cc:\n  A:\n    action: context-menu\n');
    const store = fresh();
    expect(store.list()).toEqual([]);
    expect(store.takeLegacy()).toEqual({ cc: { A: { action: 'context-menu' } } });
    expect(store.takeLegacy()).toBeNull();
  });

  it('drops bindings to retired actions from legacy maps', () => {
    fs.writeFileSync(
      path.join(TEST_DIR, 'bindings.yaml'),
      'cc:\n  Y:\n    action: sequence-list\n  X:\n    action: context-menu\n',
    );
    expect(fresh().takeLegacy()?.cc).toEqual({ X: { action: 'context-menu' } });
  });

  it('drops prompt-tree and new-draft bindings inside profiles and persists it', () => {
    fs.writeFileSync(
      path.join(TEST_DIR, 'bindings.yaml'),
      'profiles:\n  p1:\n    name: P\n    bindings:\n      Y:\n        action: prompt-tree\n      B:\n        action: new-draft\n      X:\n        action: context-menu\n',
    );
    expect(fresh().get('p1')).toEqual({ X: { action: 'context-menu' } });
    const saved = fs.readFileSync(path.join(TEST_DIR, 'bindings.yaml'), 'utf8');
    expect(saved).not.toContain('prompt-tree');
    expect(saved).not.toContain('new-draft');
  });

  it('importLegacy is ignored once profiles exist', () => {
    const store = fresh();
    store.create('P');
    store.importLegacy({ cc: { A: { action: 'context-menu' } } });
    expect(store.takeLegacy()).toBeNull();
  });
});
