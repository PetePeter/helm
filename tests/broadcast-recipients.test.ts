import { describe, expect, it } from 'vitest';
import { chooseBroadcastRecipients, type BroadcastCliEntry, type BroadcastFacts } from '../src/session/broadcast-recipients.js';
import type { SessionInfo } from '../src/types/session.js';

const CLI: Record<string, BroadcastCliEntry> = {
  claude: { name: 'Claude Code', provider: 'claude' },
  legacyCodex: { name: 'My tool', spawnCommand: 'codex --yolo' },
  cmd: { name: 'cmd', provider: null },
  shellNamedClaude: { name: 'claude box', provider: null },
  unknownCli: { name: 'mystery' },
  apiTool: { name: 'Local model', provider: null, api: { baseUrl: 'http://x' } },
  comfy: { name: 'Comfy', comfyUi: {} },
};

function facts(patch: Partial<BroadcastFacts> = {}): BroadcastFacts {
  return { cliEntry: id => CLI[id], isRunning: () => true, hasCliExited: () => false, isCliLive: () => true, isAtPrompt: () => false, ...patch };
}

function session(id: string, patch: Partial<SessionInfo> = {}): SessionInfo {
  return { id, name: `name-${id}`, cliType: 'claude', processId: 1, ...patch };
}

describe('chooseBroadcastRecipients', () => {
  it('picks only the roots out of a mixed list and gives a reason for every other session', () => {
    const { recipients, skipped } = chooseBroadcastRecipients([
      session('solo'),
      session('adhoc', { factoryId: 'f' }),
      session('adhocRole', { factoryId: 'f', factoryRoleId: 'adhoc' }),
      session('fm', { factoryId: 'f', factoryRoleId: 'factory-manager', createdBySessionId: 'solo' }),
      session('sm', { factoryId: 'f', factoryRoleId: 'sequence-manager', createdBySessionId: 'fm' }),
      session('worker', { factoryId: 'f', factoryRoleId: 'worker', createdBySessionId: 'sm' }),
      session('reviewer', { factoryId: 'f', factoryRoleId: 'reviewer', createdBySessionId: 'sm' }),
      session('custom', { factoryId: 'f', factoryRoleId: 'my-own-role' }),
      session('helper', { helperForFactoryId: 'f' }),
      session('operator', { role: 'operator' }),
      session('remote', { remote: { peerId: 'p', sessionId: 'r' } }),
      session('frozen', { frozen: true }),
      session('frozenFm', { factoryId: 'g', factoryRoleId: 'factory-manager', frozen: true }),
      session('subagent', { subagentOf: 'solo' }),
      session('api', { cliType: 'apiTool', apiTool: true }),
      session('legacy', { cliType: 'legacyCodex' }),
      session('cmd', { cliType: 'cmd' }),
      session('shell', { cliType: 'shell' }),
      session('fakeName', { cliType: 'shellNamedClaude' }),
      session('unknown', { cliType: 'unknownCli' }),
      session('comfy', { cliType: 'comfy' }),
      session('comfyFlag', { comfyUiTool: true }),
    ], facts());

    expect(recipients.map(r => [r.sessionId, r.kind])).toEqual([
      ['solo', 'individual'], ['adhoc', 'individual'], ['adhocRole', 'individual'], ['fm', 'factoryManager'],
      ['api', 'individual'], ['legacy', 'individual'],
    ]);
    expect(recipients[0].name).toBe('name-solo');
    expect(Object.fromEntries(skipped.map(s => [s.sessionId, s.reason]))).toEqual({
      sm: 'factoryMember', worker: 'factoryMember', reviewer: 'factoryMember', custom: 'factoryMember',
      helper: 'helper', operator: 'operator', remote: 'remotePeer', frozen: 'frozen', frozenFm: 'frozen',
      subagent: 'childSession', cmd: 'notAiChat', shell: 'notAiChat',
      fakeName: 'notAiChat', unknown: 'notAiChat', comfy: 'notAiChat', comfyFlag: 'notAiChat',
    });
  });

  it('skips a dead PTY and a CLI that quit to its shell', () => {
    const { recipients, skipped } = chooseBroadcastRecipients([session('dead'), session('quit'), session('ok')],
      facts({ isRunning: id => id !== 'dead', hasCliExited: id => id === 'quit' }));
    expect(recipients.map(r => r.sessionId)).toEqual(['ok']);
    expect(skipped.map(s => s.reason)).toEqual(['notRunning', 'cliExited']);
  });

  it('needs proof that the CLI is live, except for an API tool, which has no shell under it', () => {
    const { recipients, skipped } = chooseBroadcastRecipients(
      [session('launchFailed'), session('api', { cliType: 'apiTool', apiTool: true }), session('ok')],
      facts({ isCliLive: id => id === 'ok' }));
    expect(recipients.map(r => r.sessionId)).toEqual(['api', 'ok']);
    expect(skipped).toEqual([{ sessionId: 'launchFailed', name: 'name-launchFailed', reason: 'notReady' }]);
  });

  it('skips a session at a prompt, whether the watcher or the screen says so, until it is answered', () => {
    const startup = session('startup', { blockedOn: 'startup-prompt' });
    let open = true;
    const choose = () => chooseBroadcastRecipients([startup, session('approval'), session('ok')],
      facts({ isAtPrompt: id => open && id === 'approval' }));
    expect(choose().skipped.map(s => [s.sessionId, s.reason])).toEqual([['startup', 'atPrompt'], ['approval', 'atPrompt']]);
    open = false;
    startup.blockedOn = undefined;
    expect(choose().recipients).toHaveLength(3);
  });

  it('names a prompt last: a dialog left on the screen of a CLI that is gone is not what stops it', () => {
    const { skipped } = chooseBroadcastRecipients([session('quit'), session('killed'), session('frozen', { frozen: true })],
      facts({ isAtPrompt: () => true, hasCliExited: id => id === 'quit', isCliLive: () => false }));
    expect(skipped.map(s => s.reason)).toEqual(['cliExited', 'notReady', 'frozen']);
  });

  it('trusts neither the session nor its CLI type alone about being an API tool', () => {
    const { recipients, skipped } = chooseBroadcastRecipients([
      session('shellTypeNowApi', { cliType: 'apiTool' }), // a failed launch, its type edited into an API tool since
      session('apiTypeNowCli', { apiTool: true }),
    ], facts());
    expect(recipients).toEqual([]);
    expect(skipped.map(s => s.reason)).toEqual(['notAiChat', 'notAiChat']);
  });

  it('counts a session another one started as a root only once its parent is gone, or when the Operator started it', () => {
    const child = session('child', { createdBySessionId: 'parent', hidden: true });
    const names = (sessions: SessionInfo[]) => chooseBroadcastRecipients(sessions, facts()).recipients.map(r => r.sessionId);
    expect(names([session('parent'), child])).toEqual(['parent']);
    expect(names([child])).toEqual(['child']);
    expect(names([session('parent', { role: 'operator' }), child])).toEqual(['child']);
  });
});
