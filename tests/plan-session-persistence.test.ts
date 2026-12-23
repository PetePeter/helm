import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionInfo } from '../src/types/session.js';
import { loadSessions, saveSessions } from '../src/session/session-persistence.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('plan completion notice persistence', () => {
  it('round-trips pending plan ids through the explicit session allow-list', () => {
    const directory = mkdtempSync(join(tmpdir(), 'helm-plan-session-'));
    directories.push(directory);
    const file = join(directory, 'sessions.yaml');
    const session = {
      id: 'session-a', name: 'Worker A', cliType: 'test', processId: 10,
      currentPlanId: 'plan-a', pendingPlanCompletionIds: ['plan-a', 'plan-b'],
    } as SessionInfo;

    saveSessions([session], file);

    expect(loadSessions(file)[0]).toMatchObject({
      id: 'session-a',
      currentPlanId: 'plan-a',
      pendingPlanCompletionIds: ['plan-a', 'plan-b'],
    });
  });
});
