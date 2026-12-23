// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { useFirstRunOnboarding } from '../renderer/composables/useFirstRunOnboarding';

function setup(overrides: Record<string, unknown> = {}) {
  const deps = {
    getCompleted: vi.fn().mockResolvedValue(false),
    setCompleted: vi.fn().mockResolvedValue({ success: true }),
    getTools: vi.fn().mockResolvedValue([{ id: 'claude-id', name: 'Claude Code' }]),
    getProjects: vi.fn().mockResolvedValue([{ name: 'Demo', canonicalPath: 'C:\\work\\demo', alternatePaths: [] }]),
    browseDirectory: vi.fn().mockResolvedValue(null),
    createProject: vi.fn().mockResolvedValue({ success: true }),
    spawnSession: vi.fn().mockResolvedValue(true),
    openSettings: vi.fn(),
    openPane: vi.fn(),
    ...overrides,
  };
  return { onboarding: useFirstRunOnboarding(deps), deps };
}

describe('useFirstRunOnboarding', () => {

  it('does not interrupt an existing install whose onboarding setting is complete', async () => {
    const { onboarding } = setup({ getCompleted: vi.fn().mockResolvedValue(true) });

    await onboarding.initialize();

    expect(onboarding.visible.value).toBe(false);
  });

  it('keeps the user in onboarding and offers Tools settings when spawn fails', async () => {
    const { onboarding, deps } = setup({ spawnSession: vi.fn().mockResolvedValue(false) });
    await onboarding.initialize();
    onboarding.selectedDirectory.value = 'C:\\work\\demo';
    onboarding.stage.value = 'prompt';

    await onboarding.startSession();

    expect(onboarding.stage.value).toBe('prompt');
    expect(onboarding.error.value).toMatch(/could not start/i);
    expect(deps.setCompleted).not.toHaveBeenCalled();
  });
});
