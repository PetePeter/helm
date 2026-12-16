/**
 * SessionSelectionBar.vue — key hints only while the session list has the keyboard.
 *
 * @vitest-environment jsdom
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import SessionSelectionBar from '../../../renderer/components/sidebar/SessionSelectionBar.vue';
import { useSessionSelectionStore } from '../../../renderer/stores/session-selection.js';

function mountWithSelection(keysLive: boolean) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSessionSelectionStore().toggle('s1');
  return mount(SessionSelectionBar, { props: { keysLive }, global: { plugins: [pinia] } });
}

describe('SessionSelectionBar.vue', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('shows the Esc / Enter hints while the session list has focus', () => {
    const w = mountWithSelection(true);
    expect(w.findAll('kbd').map(k => k.text())).toEqual(['Enter', 'Esc']);
    w.unmount();
  });

  it('hides the hints while a terminal has the keyboard: Esc goes to the CLI there (E12c)', () => {
    const w = mountWithSelection(false);
    expect(w.text()).toContain('Clear');
    expect(w.findAll('kbd')).toHaveLength(0);
    w.unmount();
  });
});
