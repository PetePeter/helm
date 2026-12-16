/**
 * The Tools / Roles pages' logic: role edit validation, the enforcement display and the
 * Account card's reading. Real modules, real backend types; no Vue.
 */
import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../src/session/role-manager.js';
import { quotaCapVerdict } from '../src/session/quota-cap.js';
import type { QuotaUsageReading } from '../src/session/quota-usage.js';
import type { RoleDefinition, RoleEnforcementTable } from '../src/types/factory.js';
import { cloneRoleDraft, deleteWarning, newRoleId, roleBriefError, roleNameError, roleIsDeletable, roleIsLocked, roleIsResettable } from '../renderer/components/settings/tools/role-form.js';
import { noFullEnforcementNote, rolePickerOptions, rolePickerWarning, roleRunsOn, toolEnforcement, weakToolsNote } from '../renderer/components/settings/tools/enforcement-view.js';
import { accountCardView, quotaBarTone } from '../renderer/components/settings/tools/account-view.js';

const roles: RoleDefinition[] = BUILTIN_ROLES.map(r => ({ ...r, skills: [...r.skills] }));

describe('role form', () => {
  it('derives a valid, unused id from the name', () => {
    expect(newRoleId('Test Runner', roles)).toBe('test-runner');
    expect(newRoleId('Worker', roles)).toBe('worker-2');
    expect(newRoleId('2nd pass!', roles)).toBe('role-2nd-pass');
    expect(newRoleId('', roles)).toBe('role');
    expect(newRoleId('x'.repeat(50), roles)).toHaveLength(32);
  });

  it('requires a name that no other role uses, ignoring case and the role itself', () => {
    expect(roleNameError('  ', roles, 'worker')).toBe('A role needs a name.');
    expect(roleNameError('reviewer', roles, 'worker')).toBe('A role named "Reviewer" already exists.');
    expect(roleNameError('Worker', roles, 'worker')).toBeNull();
  });

  it('caps the brief at the backend limit', () => {
    expect(roleBriefError('a'.repeat(4000))).toBeNull();
    expect(roleBriefError('a'.repeat(4001))).toMatch(/4000/);
  });

  it('locks ad hoc, keeps built-ins undeletable, and lets custom roles go', () => {
    expect(roleIsLocked('adhoc')).toBe(true);
    expect(roleIsLocked('worker')).toBe(false);
    expect(roleIsDeletable('worker')).toBe(false);
    expect(roleIsDeletable('tester')).toBe(true);
  });

  it('offers reset only on a customised built-in', () => {
    const role = { id: 'worker', name: 'Worker', skills: [], write: 'worktree' as const, canSpawn: false, brief: '' };
    expect(roleIsResettable(role)).toBe(false);
    expect(roleIsResettable({ ...role, customised: true })).toBe(true);
    expect(roleIsResettable({ ...role, id: 'tester', customised: true })).toBe(false);
  });

  it('clones under a fresh name and id, keeping the permissions and brief', () => {
    const worker = roles.find(r => r.id === 'worker')!;
    expect(cloneRoleDraft(worker, roles)).toEqual({ ...worker, id: 'worker-copy', name: 'Worker copy' });
  });

  it('warns before deleting a role that saved sessions still use', () => {
    expect(deleteWarning('Tester', 0)).toBeNull();
    expect(deleteWarning('Tester', 1)).toBe('1 saved session uses Tester. If you delete it, it will not resume.');
    expect(deleteWarning('Tester', 2)).toBe('2 saved sessions use Tester. If you delete it, they will not resume.');
  });
});

const table: RoleEnforcementTable = {
  claude: { name: 'Claude Code', roles: { worker: { level: 'full', reason: 'Tool flags + hook policy' }, reviewer: { level: 'full', reason: 'Tool flags + hook policy' } } },
  work: { name: 'Claude Code - work', roles: { worker: { level: 'partial', reason: 'Tool flags only: hooks are missing' }, reviewer: { level: 'full', reason: 'x' } } },
  cmd: { name: 'cmd', roles: { worker: { level: 'none', reason: 'Plain shell' }, reviewer: { level: 'none', reason: 'Plain shell' } } },
};

describe('enforcement display', () => {
  it('a tool reports its weakest level over the restricted roles', () => {
    expect(toolEnforcement(table, 'claude')).toEqual({ level: 'full', reason: 'Tool flags + hook policy' });
    expect(toolEnforcement(table, 'work')).toEqual({ level: 'partial', reason: 'Tool flags only: hooks are missing' });
    expect(toolEnforcement(table, 'missing')).toBeNull();
  });

  it('lists every tool for a role, and counts the ones that cannot fully enforce it', () => {
    const rows = roleRunsOn(table, 'worker');
    expect(rows.map(r => [r.toolId, r.level])).toEqual([['claude', 'full'], ['work', 'partial'], ['cmd', 'none']]);
    expect(weakToolsNote(rows)).toBe('2 of 3 tools enforce this role only partly or not at all. You can still assign it to them; Helm warns each time.');
    expect(weakToolsNote(roleRunsOn(table, 'nope'))).toBeNull();
  });

  it('a role with no limit has nothing to enforce', () => {
    expect(roleRunsOn(table, 'adhoc')).toEqual([]);
    expect(noFullEnforcementNote('Ad hoc', [])).toBeNull();
  });

  it('flags a role that no tool enforces fully, naming the tools a hook install would fix', () => {
    const rows = roleRunsOn({ work: table.work, cmd: table.cmd }, 'worker');
    expect(noFullEnforcementNote('Worker', rows)).toBe('No tool in this profile enforces "Worker" fully: install hooks for Claude Code - work.');
    expect(noFullEnforcementNote('Worker', roleRunsOn(table, 'worker'))).toBeNull();
  });
});

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const reading = (over: Partial<QuotaUsageReading> = {}): QuotaUsageReading => ({
  fiveHour: { usedPercent: 42, resetsAtEpochMs: NOW + 130 * MIN },
  weekly: { usedPercent: 61, resetsAtEpochMs: NOW + (3 * 24 * 60 + 4 * 60) * MIN },
  measuredAt: NOW - 2 * MIN, fresh: true, valid: true, ...over,
});

describe('account card', () => {
  it('bars turn amber at 75% and red at 90%', () => {
    expect([74, 75, 89, 90].map(quotaBarTone)).toEqual(['ok', 'warn', 'warn', 'danger']);
  });

  it('a fresh reading shows both windows, their resets and the cap as allowed', () => {
    const view = accountCardView(reading(), quotaCapVerdict(reading()), NOW);
    expect(view.windows).toEqual([
      { label: '5h', percent: 42, tone: 'ok', resets: 'resets in 2h 10m' },
      { label: 'Week', percent: 61, tone: 'ok', resets: 'resets in 3d 4h' },
    ]);
    expect(view.freshness).toEqual({ badge: 'fresh', text: 'measured 2m ago' });
    expect(view.cap).toEqual({ label: 'Spawning allowed', detail: 'Weekly 61% is under 85%, 5h 42% under 90%.' });
  });

  it('a stale reading keeps its numbers, says so, and limits the cap to one worker', () => {
    const stale = reading({ measuredAt: NOW - 47 * MIN, fresh: false });
    const view = accountCardView(stale, quotaCapVerdict(stale), NOW);
    expect(view.windows.map(w => w.percent)).toEqual([42, 61]);
    expect(view.freshness).toEqual({ badge: 'stale', text: 'measured 47m ago; the windows are still open, so the numbers are kept' });
    expect(view.cap).toEqual({ label: 'Limited: 1 worker at a time', detail: 'A stale reading cannot prove there is headroom, so the account allows one concurrent worker.' });
  });

  it('a window that has reset shows no number rather than an old one', () => {
    const reset = reading({ fiveHour: { usedPercent: null, resetsAtEpochMs: NOW - MIN }, valid: false });
    expect(accountCardView(reset, quotaCapVerdict(reset), NOW).windows[0]).toEqual({ label: '5h', percent: null, tone: 'ok', resets: 'window has reset' });
  });

  it('a paused account names the window and the cap', () => {
    const hot = reading({ weekly: { usedPercent: 88, resetsAtEpochMs: NOW + 60 * MIN } });
    expect(accountCardView(hot, quotaCapVerdict(hot), NOW).cap).toEqual({ label: 'Spawning paused', detail: 'Weekly 88% is at or over the 85% cap: no new factory work on this account until it resets.' });
  });

  it('no reading yet: no windows, and the cap allows one worker', () => {
    const view = accountCardView(null, quotaCapVerdict(null), NOW);
    expect(view.windows).toEqual([]);
    expect(view.freshness).toEqual({ badge: 'none', text: 'no reading yet: it arrives from a running session' });
    expect(view.cap.label).toBe('Limited: 1 worker at a time');
  });
});

import { toolHookView } from '../renderer/components/settings/tools/tool-status-view.js';
import type { LoginFolderItem } from '../renderer/composables/useHookLoginFolders.js';

const folder = (over: Partial<LoginFolderItem>): LoginFolderItem => ({
  provider: 'claude', label: 'Claude Code', dir: 'C:/u/.claude', isDefault: true, installable: true, canInject: true,
  status: 'installed', cliTypes: [{ id: 'cc', label: 'Claude Code' }, { id: 'fast', label: 'Claude Code - fast' }], ...over,
});

describe('tool hook status', () => {
  it('installed in a shared folder names the other tools on it and offers Remove', () => {
    expect(toolHookView('cc', 'cli', 'claude', [folder({})])).toMatchObject({
      state: 'installed', label: 'Installed', detail: 'in C:/u/.claude · also used by Claude Code - fast', action: 'remove', warns: false,
    });
  });

  it('missing or outdated hooks warn and offer Install / Update into that folder', () => {
    const work = folder({ dir: 'C:/u/.claude-work', isDefault: false, status: 'not-installed', cliTypes: [{ id: 'work', label: 'Claude Code - work' }] });
    expect(toolHookView('work', 'cli', 'claude', [folder({}), work])).toMatchObject({ state: 'not-installed', action: 'install', folder: work, warns: true, detail: 'in C:/u/.claude-work' });
    expect(toolHookView('cc', 'cli', 'claude', [folder({ status: 'outdated' })])).toMatchObject({ label: 'Update available', action: 'update', warns: true });
  });

  it('no Python: Install is not offered, the reason is', () => {
    expect(toolHookView('cc', 'cli', 'claude', [folder({ status: 'interpreter-missing' })])).toMatchObject({ label: 'Python not found', action: null, warns: true });
  });

  it('an unmapped CLI, an API tool and ComfyUI have nothing to install', () => {
    expect(toolHookView('cmd', 'cli', '', [])).toMatchObject({ state: 'unmapped', action: null, warns: false });
    expect(toolHookView('llama', 'api', '', [])).toMatchObject({ state: 'not-applicable', action: null });
    expect(toolHookView('comfy', 'comfyui', '', [])).toMatchObject({ state: 'not-applicable', action: null });
  });
});

describe('New session role picker', () => {
  const table: RoleEnforcementTable = {
    copilot: { name: 'GitHub Copilot CLI', roles: {
      'factory-manager': { level: 'partial', reason: 'Hook policy only' },
      'sequence-manager': { level: 'partial', reason: 'Hook policy only' },
      worker: { level: 'partial', reason: 'Hook policy only' },
      reviewer: { level: 'partial', reason: 'Hook policy only' },
    } },
    claude: { name: 'Claude Code', roles: { reviewer: { level: 'full', reason: 'Hooks are installed' } } },
    cmd: { name: 'cmd', roles: { reviewer: { level: 'none', reason: 'Plain shell' } } },
  };

  it('lists Ad hoc first with no level, then every role with its scope and level on the chosen tool', () => {
    const options = rolePickerOptions(roles, table, 'copilot');
    expect(options[0]).toMatchObject({ id: 'adhoc', level: null });
    expect(options.find(o => o.id === 'reviewer')).toMatchObject({ scope: 'read only', level: 'partial' });
  });

  it('disables a role session_create cannot start, with the shared reason', () => {
    const worker = rolePickerOptions(roles, table, 'copilot').find(o => o.id === 'worker');
    expect(worker?.disabledHint).toMatch(/factory_spawn/);
    expect(rolePickerOptions(roles, table, 'copilot').find(o => o.id === 'reviewer')?.disabledHint).toBeUndefined();
  });

  it('warns only for a partial or none level, with the wording session_create returns', () => {
    expect(rolePickerWarning(table, 'claude', roles.find(r => r.id === 'reviewer')!)).toBeNull();
    expect(rolePickerWarning(table, 'cmd', roles.find(r => r.id === 'adhoc')!)).toBeNull();
    const none = rolePickerWarning(table, 'cmd', roles.find(r => r.id === 'reviewer')!);
    expect(none).toMatchObject({ level: 'none' });
    expect(none?.text).toMatch(/^cmd cannot enforce the Reviewer role at all: Plain shell\. .*nothing stops it from writing\.$/);
    expect(rolePickerWarning(table, 'copilot', roles.find(r => r.id === 'reviewer')!)?.level).toBe('partial');
  });
});
