/**
 * PromptCacheBanner — one stage. A session between its short and long cache
 * shows nothing (the early warning is gone); past the long cache the banner is
 * the red "expired" one; frozen wins over both.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import PromptCacheBanner from '../../../renderer/components/dock/PromptCacheBanner.vue';

const MINUTE = 60_000;
const NOW = new Date('2026-12-16T12:00:00Z').getTime();

function banner(props: { lastPromptAt?: number; frozen?: boolean }) {
  return mount(PromptCacheBanner, { props: { cliType: 'claude', ...props } });
}

describe('PromptCacheBanner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('is silent between the short cache and the long one — no early warning', () => {
    expect(banner({ lastPromptAt: NOW - 6 * MINUTE }).find('.prompt-cache-banner').exists()).toBe(false);
    expect(banner({ lastPromptAt: NOW - 59 * MINUTE }).find('.prompt-cache-banner').exists()).toBe(false);
  });

  it('shows the expired banner past the long cache, naming that cache', () => {
    const wrapper = banner({ lastPromptAt: NOW - 61 * MINUTE });

    const el = wrapper.find('.prompt-cache-banner');
    expect(el.classes()).toContain('prompt-cache-banner--expired');
    expect(el.text()).toContain('60 min cache expired');
  });

  it('shows the frozen banner for a frozen session, whatever its age', () => {
    const wrapper = banner({ lastPromptAt: NOW - MINUTE, frozen: true });

    expect(wrapper.find('.prompt-cache-banner').classes()).toContain('prompt-cache-banner--frozen');
  });
});
