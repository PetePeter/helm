/**
 * SettingsScreen — grouped nav plus the gamepad pane model.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { h } from 'vue';
import SettingsPane from '../../../renderer/components/settings/primitives/SettingsPane.vue';
import SettingsScreen from '../../../renderer/components/settings/SettingsScreen.vue';
import { SETTINGS_PAGES, resolveSettingsPage } from '../../../renderer/components/settings/settings-registry.js';

let wrapper: VueWrapper | null = null;
afterEach(() => { wrapper?.unmount(); wrapper = null; });

/** A master/detail page: list pane, detail pane with sub-tab pills. */
const MASTER_DETAIL = () => [
  h(SettingsPane, null, () => [
    h('button', { class: 'focusable', id: 'row-1' }, 'one'),
    h('button', { class: 'focusable', id: 'row-2' }, 'two'),
  ]),
  h(SettingsPane, null, () => [
    h('button', { class: 'focusable', id: 'tab-a' }, 'A'),
    h('button', { class: 'focusable', id: 'tab-b' }, 'B'),
    h('input', { class: 'focusable', id: 'field' }),
  ]),
];

function mountScreen(activeTab = 'tools', slot = MASTER_DETAIL) {
  wrapper = mount(SettingsScreen, {
    props: { activeTab },
    slots: { default: slot },
    attachTo: document.body,
  });
  return wrapper;
}

const press = (w: VueWrapper, button: string) => (w.vm as unknown as { handleButton(b: string): boolean }).handleButton(button);

describe('settings registry', () => {
  it('maps legacy and unknown ids to a real page', () => {
    expect(resolveSettingsPage('profiles').id).toBe('tools');
    expect(resolveSettingsPage('auto-memory').id).toBe('skills');
    expect(SETTINGS_PAGES.some((page) => page.id === 'auto-memory')).toBe(false);
    expect(resolveSettingsPage('nope').id).toBe('tools');
    expect(resolveSettingsPage('peers').id).toBe('peers');
  });
});

describe('SettingsScreen', () => {
  it('right walks nav → list → detail, focusing the first item of each pane', () => {
    const w = mountScreen();
    press(w, 'DPadRight');
    expect(document.activeElement?.id).toBe('row-1');
    press(w, 'DPadRight');
    expect(document.activeElement?.id).toBe('tab-a');
    press(w, 'DPadRight');
    expect(document.activeElement?.id).toBe('tab-a');
  });

  it('A in the nav enters the first pane; A in a pane clicks the focused item', () => {
    let clicked = 0;
    const w = mountScreen('tools', () => [
      h(SettingsPane, null, () => [h('button', { class: 'focusable', id: 'go', onClick: () => clicked++ }, 'go')]),
    ]);
    press(w, 'A');
    expect(document.activeElement?.id).toBe('go');
    press(w, 'A');
    expect(clicked).toBe(1);
  });

  it('A on the focused active nav item enters the first content pane', () => {
    const w = mountScreen('tools', () => [
      h(SettingsPane, null, () => [h('button', { class: 'focusable', id: 'go' }, 'go')]),
    ]);
    w.find('.settings-nav__item--active').element.focus();
    press(w, 'A');
    expect(document.activeElement?.id).toBe('go');
  });

  it('B steps back detail → list → nav → close', () => {
    const w = mountScreen();
    press(w, 'DPadRight');
    press(w, 'DPadDown');
    press(w, 'DPadRight');
    press(w, 'B');
    expect(document.activeElement?.id).toBe('row-2');
    press(w, 'B');
    expect(document.activeElement?.classList.contains('settings-nav__item--active')).toBe(true);
    expect(w.emitted('close')).toBeUndefined();
    press(w, 'B');
    expect(w.emitted('close')).toHaveLength(1);
  });

  it('keyboard arrows are left to a focused text field', () => {
    const w = mountScreen();
    press(w, 'DPadRight');
    press(w, 'DPadRight');
    const field = document.getElementById('field') as HTMLInputElement;
    field.focus();
    expect(press(w, 'ArrowLeft')).toBe(false);
    expect(document.activeElement).toBe(field);
  });
});
