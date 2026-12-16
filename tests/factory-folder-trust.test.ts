/**
 * Factory members answer the folder-trust prompt themselves; nobody else does (factory UAT blocker).
 * Real FactoryManager for the event log, real directories for the worktree check.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerFactoryFolderTrust } from '../src/session/factory-folder-trust.js';
import { FactoryManager } from '../src/session/factory-manager.js';
import { worktreePathFor } from '../src/session/factory-git.js';
import { CLAUDE_FOLDER_TRUST, CODEX_FOLDER_TRUST, COPILOT_FOLDER_TRUST, LEGACY_TRUST_FOLDER_PROMPT } from '../src/config/startup-prompt-rules.js';
import type { HookProvider } from '../src/session/hooks/hook-normaliser.js';
import type { SessionInfo } from '../src/types/session.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const root = mkdtempSync(join(tmpdir(), 'helm-folder-trust-'));
const projectDir = join(root, 'repo');
const worktree = worktreePathFor(projectDir, 'w1');
const elsewhere = join(root, 'other');
for (const dir of [projectDir, worktree, elsewhere]) mkdirSync(dir, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

function setup(session: Partial<SessionInfo>, provider: HookProvider = 'claude') {
  const factories = new FactoryManager({ persist: () => {}, projectExists: () => true, liveSessionCount: () => 0 });
  const factory = factories.create({ projectId: 'p1', name: 'F', targetBranch: 'main' });
  const member: SessionInfo = { id: 's1', name: 'worker-1', cliType: 'claude', processId: 1, factoryId: factory.id, workingDir: worktree, ...session };
  const writes: string[] = [];
  const answer = (rule = CLAUDE_FOLDER_TRUST.rule.regex, repeat = false) => answerFactoryFolderTrust(
    { sessionId: 's1', cliType: 'claude', excerpt: 'Yes, I trust this folder', rule, repeat },
    {
      getSession: () => member,
      providerOf: () => provider,
      getFactory: id => factories.get(id),
      projectDir: id => (id === 'p1' ? projectDir : undefined),
      write: (_id, data) => { writes.push(data); },
      recordEvent: (id, event) => { factories.recordEvent(id, event); },
      keyGapMs: 0,
    },
  );
  return { answer, writes, events: () => factories.get(factory.id)?.events ?? [] };
}

describe('answerFactoryFolderTrust', () => {
  it.each([['its own worktree', worktree], ['the project dir', projectDir]])('accepts for a factory member in %s, and logs it once', async (_label, dir) => {
    const t = setup({ workingDir: dir });
    await expect(t.answer()).resolves.toBe(true);
    // The cursor starts on "No, exit": one step down, then Enter.
    expect(t.writes).toEqual(['\x1b[B', '\r']);
    expect(t.events()).toEqual([expect.objectContaining({ kind: 'trust', text: `trusted folder ${dir} for worker-1`, sessionId: 's1' })]);
  });

  it.each([
    ['codex', CODEX_FOLDER_TRUST, ['\x1b[B', '\r']],
    ['copilot', COPILOT_FOLDER_TRUST, ['\r']],
  ] as const)('picks the least persistent yes for %s', async (provider, prompt, keys) => {
    const t = setup({}, provider);
    await expect(t.answer(prompt.rule.regex)).resolves.toBe(true);
    expect(t.writes).toEqual(keys);
  });

  it("goes by the CLI type's stored provider, not by which rule matched", async () => {
    const t = setup({}, 'codex');
    await expect(t.answer(CLAUDE_FOLDER_TRUST.rule.regex)).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it('leaves a session outside any factory to its user', async () => {
    const t = setup({ factoryId: undefined });
    await expect(t.answer()).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it('leaves a factory member in an unrelated folder to its user', async () => {
    const t = setup({ workingDir: elsewhere });
    await expect(t.answer()).resolves.toBe(false);
    expect(t.writes).toEqual([]);
    expect(t.events()).toEqual([]);
  });

  it('does not press again when the prompt outlives an answer', async () => {
    const t = setup({});
    await expect(t.answer(CLAUDE_FOLDER_TRUST.rule.regex, true)).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });

  it('only answers a prompt whose keys it knows', async () => {
    const t = setup({});
    await expect(t.answer(LEGACY_TRUST_FOLDER_PROMPT.regex)).resolves.toBe(false);
    expect(t.writes).toEqual([]);
  });
});
