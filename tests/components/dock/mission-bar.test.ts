/**
 * MissionBar.vue — the session's TL;DR pinned above its terminal.
 *
 * The IPC clients are real proxies over `window.helm`; only the preload
 * surface underneath them is faked.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import MissionBar from '../../../renderer/components/dock/MissionBar.vue';

let sessionSetMission: ReturnType<typeof vi.fn>;
let sessionSetMissionBarHeight: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sessionSetMission = vi.fn(async () => ({ success: true }));
  sessionSetMissionBarHeight = vi.fn(async () => ({ success: true }));
  (window as unknown as { helm: unknown }).helm = {
    sessions: { sessionSetMission, sessionSetMissionBarHeight },
  };
});

const aiMission = { text: 'Refactor the dock', setBy: 'ai' as const, setAt: Date.now() - 120_000 };

function mountBar(props: Record<string, unknown> = {}) {
  return mount(MissionBar, { props: { sessionId: 'sess-1', mission: aiMission, ...props }, attachTo: document.body });
}

describe('MissionBar.vue — display', () => {
  it('renders AI-authored HTML as literal text, never markup', () => {
    const w = mountBar({ mission: { ...aiMission, text: '<img src=x onerror=alert(1)><b>bold</b>' } });
    const text = w.find('.mission-bar__text');
    expect(text.find('img').exists()).toBe(false);
    expect(text.find('b').exists()).toBe(false);
    expect(text.text()).toBe('<img src=x onerror=alert(1)><b>bold</b>');
    w.unmount();
  });
});

describe('MissionBar.vue — editing', () => {
  it('Enter saves through IPC and closes the editor', async () => {
    const w = mountBar();
    await w.find('.mission-bar__edit').trigger('click');
    const ta = w.find('textarea');
    await ta.setValue('New direction');
    await ta.trigger('keydown', { key: 'Enter' });
    expect(sessionSetMission).toHaveBeenCalledWith('sess-1', 'New direction');
    await Promise.resolve();
    await w.vm.$nextTick();
    expect(w.find('textarea').exists()).toBe(false);
    w.unmount();
  });

  it('Esc cancels without saving', async () => {
    const w = mountBar();
    await w.find('.mission-bar__edit').trigger('click');
    await w.find('textarea').setValue('discard me');
    await w.find('textarea').trigger('keydown', { key: 'Escape' });
    expect(sessionSetMission).not.toHaveBeenCalled();
    expect(w.find('textarea').exists()).toBe(false);
    expect(w.find('.mission-bar__text').text()).toBe('Refactor the dock');
    w.unmount();
  });

  it('keeps the editor open and shows the error when the save is rejected', async () => {
    sessionSetMission.mockResolvedValueOnce({ success: false, error: 'Mission cannot exceed 500 characters' });
    const w = mountBar();
    await w.find('.mission-bar__edit').trigger('click');
    await w.find('textarea').trigger('keydown', { key: 'Enter' });
    await Promise.resolve();
    await w.vm.$nextTick();
    expect(w.find('textarea').exists()).toBe(true);
    expect(w.find('.mission-bar__error').text()).toContain('500');
    w.unmount();
  });
});

