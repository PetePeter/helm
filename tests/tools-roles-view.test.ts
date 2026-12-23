/**
 * The Tools / Roles pages' logic: role edit validation, the enforcement display and the
 * Account card's reading. Real modules, real backend types; no Vue.
 */
import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../src/session/role-manager.js';
import type { RoleDefinition, RoleEnforcementTable } from '../src/types/factory.js';
import { roleIsDeletable, roleIsLocked } from '../renderer/components/settings/tools/role-form.js';
import { rolePickerOptions } from '../renderer/components/settings/tools/enforcement-view.js';

const roles: RoleDefinition[] = BUILTIN_ROLES.map(r => ({ ...r, skills: [...r.skills] }));

describe('role form', () => {

  it('locks ad hoc, keeps built-ins undeletable, and lets custom roles go', () => {
    expect(roleIsLocked('adhoc')).toBe(true);
    expect(roleIsLocked('worker')).toBe(false);
    expect(roleIsDeletable('worker')).toBe(false);
    expect(roleIsDeletable('tester')).toBe(true);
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

  it('disables a role session_create cannot start, with the shared reason', () => {
    const worker = rolePickerOptions(roles, table, 'copilot').find(o => o.id === 'worker');
    expect(worker?.disabledHint).toMatch(/factory_spawn/);
    expect(rolePickerOptions(roles, table, 'copilot').find(o => o.id === 'reviewer')?.disabledHint).toBeUndefined();
  });
});
