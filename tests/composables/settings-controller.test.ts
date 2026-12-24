/**
 * Settings controller tests.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  configGetCliTypes: vi.fn(),
  toolsGetAll: vi.fn(),
  configGetWorkingDirs: vi.fn(),
  configGetChipbarActions: vi.fn(),
  configGetSortPrefs: vi.fn(),
  configGetBindingProfiles: vi.fn(),
  configRemoveBinding: vi.fn(),
  configDeleteBindingProfile: vi.fn(),
  configGetMcpConfig: vi.fn(),
  toolsAddCliType: vi.fn(),
  toolsUpdateCliType: vi.fn(),
  toolsReorderCliType: vi.fn(),
  initConfigCache: vi.fn(),
  systemRunInExternalShell: vi.fn(),
}));

vi.mock('../../renderer/bindings.js', () => ({
  initConfigCache: mocks.initConfigCache,
}));

vi.mock('../../renderer/ipc/clients.js', () => ({
  configClient: {
    configGetCliTypes: mocks.configGetCliTypes,
    configGetWorkingDirs: mocks.configGetWorkingDirs,
    configGetChipbarActions: mocks.configGetChipbarActions,
    configGetSortPrefs: mocks.configGetSortPrefs,
    configGetBindingProfiles: mocks.configGetBindingProfiles,
    configRemoveBinding: mocks.configRemoveBinding,
    configDeleteBindingProfile: mocks.configDeleteBindingProfile,
    configGetMcpConfig: mocks.configGetMcpConfig,
  },
  systemClient: {
    systemRunInExternalShell: mocks.systemRunInExternalShell,
  },
  toolsClient: {
    toolsGetAll: mocks.toolsGetAll,
    toolsAddCliType: mocks.toolsAddCliType,
    toolsUpdateCliType: mocks.toolsUpdateCliType,
    toolsReorderCliType: mocks.toolsReorderCliType,
  },
}));

import { useSettingsController, denyRulesByProvider } from '../../renderer/composables/useSettingsController.js';
import { sessionsState } from '../../renderer/screens/sessions-state.js';
import { state } from '../../renderer/state.js';

const CODEX_ID = '11111111-2222-4333-8444-555566667777';
const CLAUDE_ID = '99999999-8888-4777-8666-555544443333';

/** Two real CLI types, uuid-keyed exactly as tools:getAll returns them post-migration. */
function twoCliTypes(): Record<string, any> {
  return {
    [CODEX_ID]: { id: CODEX_ID, displayName: 'Codex', name: 'Codex', spawnCommand: 'codex' },
    [CLAUDE_ID]: { id: CLAUDE_ID, displayName: 'Claude', name: 'Claude', spawnCommand: 'claude' },
  };
}

describe('useSettingsController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.cliTypes = [];
    state.settingsTab = 'tools';
    state.projects = [];
    state.cliBindingsCache = {};
    sessionsState.directories = [];

    mocks.configGetCliTypes.mockResolvedValue(['codex']);
    mocks.toolsGetAll.mockResolvedValue({
      cliTypes: {
        codex: {
          name: 'Codex',
          spawnCommand: 'codex',
          initialPrompt: [{ label: 'hello', sequence: 'hi' }],
        },
      },
    });
    mocks.configGetWorkingDirs.mockResolvedValue([{ name: 'Hub', path: 'X:\\coding\\gamepad-cli-hub' }]);
    mocks.configGetChipbarActions.mockResolvedValue({ actions: [{ label: 'Save', sequence: 'save' }] });
    mocks.configGetSortPrefs.mockResolvedValue({ field: 'button', direction: 'asc' });
    mocks.configGetBindingProfiles.mockResolvedValue([]);
    mocks.configGetMcpConfig.mockResolvedValue({ enabled: true, port: 47400, authToken: 'token' });
    window.helmPlatform = undefined;
  });

  it('keeps tools loaded when MCP config loading fails', async () => {
    mocks.configGetMcpConfig.mockRejectedValue(new Error('mcp down'));
    const controller = useSettingsController({ refreshProjects: vi.fn().mockResolvedValue(undefined) });

    await controller.loadSettingsData();

    expect(controller.settingsTools.value).toHaveLength(1);
    expect(controller.settingsMcpConfig.value).toEqual({ enabled: false, port: 47373, authToken: '' });
  });

  // ------------------------------------------------------------------------
  // Display-name uniqueness. Two CLI types sharing a label make the resolver
  // ambiguous (AmbiguousCliTypeError at spawn time), so the UI blocks it.
  // ------------------------------------------------------------------------
  describe('duplicate display names', () => {
    async function loadedController() {
      mocks.configGetCliTypes.mockResolvedValue([CODEX_ID, CLAUDE_ID]);
      mocks.toolsGetAll.mockResolvedValue({ cliTypes: twoCliTypes() });
      const controller = useSettingsController({ refreshProjects: vi.fn().mockResolvedValue(undefined) });
      await controller.loadSettingsData();
      return controller;
    }

    it('rejects a duplicate display name, ignoring case and whitespace', async () => {
      const controller = await loadedController();

      expect(controller.validateCliTypeName('Codex')).toMatch(/already exists/i);
      expect(controller.validateCliTypeName('  cODEx  ')).toMatch(/already exists/i);
      expect(controller.validateCliTypeName('')).toMatch(/required/i);
      expect(controller.validateCliTypeName('Gemini')).toBeNull();
    });

    it('rejects a rename onto another type but allows a type to keep its own name', async () => {
      const controller = await loadedController();

      expect(controller.validateCliTypeName('Claude', CODEX_ID)).toMatch(/already exists/i);
      expect(controller.validateCliTypeName('CODEX', CODEX_ID)).toBeNull();
    });

    it('saveTool refuses a clashing rename without writing', async () => {
      const controller = await loadedController();

      await expect(controller.saveTool(CODEX_ID, { name: 'Claude', _promptItems: [] })).rejects.toThrow(/already exists/i);
      expect(mocks.toolsUpdateCliType).not.toHaveBeenCalled();
    });
  });

  it('renames through the uuid identity without re-keying the CLI type', async () => {
    mocks.configGetCliTypes.mockResolvedValue([CODEX_ID, CLAUDE_ID]);
    mocks.toolsGetAll.mockResolvedValue({ cliTypes: twoCliTypes() });
    mocks.toolsUpdateCliType.mockResolvedValue({ success: true });
    const controller = useSettingsController({ refreshProjects: vi.fn().mockResolvedValue(undefined) });
    await controller.loadSettingsData();

    await expect(controller.saveTool(CODEX_ID, {
      name: 'Codex Next',
      env: [],
      initialPromptDelay: 0,
      _promptItems: [{ label: 'x', sequence: '  ' }, { label: 'y', sequence: 'go' }],
      helmActions: {},
    })).resolves.toBe(true);

    const [key, name, items] = mocks.toolsUpdateCliType.mock.calls[0];
    expect(key).toBe(CODEX_ID);
    expect(name).toBe('Codex Next');
    expect(items).toEqual([{ label: 'y', sequence: 'go' }]);
  });

  it('shows the first profile, and falls back to it when the selected one disappears', async () => {
    const profiles = [
      { id: 'p1', name: 'Default', bindings: { A: { action: 'keyboard', sequence: '{Enter}' } } },
      { id: 'p2', name: 'Codex', bindings: { B: { action: 'context-menu' } } },
    ];
    mocks.configGetBindingProfiles.mockResolvedValue(profiles);
    const controller = useSettingsController({ refreshProjects: vi.fn().mockResolvedValue(undefined) });
    await controller.loadSettingsData();
    expect(controller.settingsBindingProfileId.value).toBe('p1');
    expect(controller.settingsBindings.value.map((b) => b.button)).toEqual(['A']);

    controller.onBindingProfileSelect('p2');
    expect(controller.settingsBindings.value.map((b) => b.button)).toEqual(['B']);

    mocks.configDeleteBindingProfile.mockResolvedValue({ success: true });
    mocks.configGetBindingProfiles.mockResolvedValue([profiles[0]]);
    await controller.onBindingProfileDelete();
    expect(mocks.configDeleteBindingProfile).toHaveBeenCalledWith('p2');
    // Tools that pointed at p2 lost their bindings — the runtime cache must be rebuilt.
    expect(mocks.initConfigCache).toHaveBeenCalled();
    expect(controller.settingsBindingProfileId.value).toBe('p1');
  });
});

describe('denyRulesByProvider', () => {
  it('takes each provider\'s rules from the first type whose hooks block names it, as the hook policy does', () => {
    const rule = (tool: string) => ({ tools: [tool], reason: tool });
    expect(denyRulesByProvider({
      a: { hooks: { provider: 'claude', denyRules: [rule('first')] } },
      b: { hooks: { provider: 'claude', denyRules: [rule('second')] } },
      c: { hooks: { provider: 'codex' } },
      d: { provider: 'copilot' },
    })).toEqual({ claude: [rule('first')], codex: [] });
  });
});
