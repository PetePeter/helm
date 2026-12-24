/**
 * Recursive dock renderer behavior. The registered pane implementations are
 * replaced with a tiny stateful stub so this suite exercises the shell's tree,
 * tab, splitter, rail, and focus contracts without bootstrapping app singletons.
 *
 * @vitest-environment jsdom
 */
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import DockWorkspace from '../../../renderer/components/dock/DockWorkspace.vue';
import { validateLayout } from '../../../renderer/dock-layout.js';
import type { DockWorkspaceLayout } from '../../../renderer/dock-types';
import {
  DOCK_LAYOUT_VERSION,
  DOCK_PANES,
  PANE_ARTIFACTS,
  PANE_CHAT,
  PANE_DRAFT,
  PANE_PLAN_SCREEN,
  PANE_TERMINAL,
} from '../../../renderer/dock-types';

const PaneStub = defineComponent({
  name: 'PaneStub',
  props: { paneId: { type: String, required: true } },
  setup(props) {
    const visits = ref(0);
    return () => h('div', {
      class: 'pane-stub-content',
      'data-pane-content': props.paneId,
      onClick: () => { visits.value++; },
    }, `${props.paneId}:${visits.value}`);
  },
});

function layout(root: DockWorkspaceLayout['root']): DockWorkspaceLayout {
  return {
    version: DOCK_LAYOUT_VERSION,
    root,
    closed: [],
  };
}

describe('DockWorkspace', () => {
  it('renders an old saved layout without its retired Mess pane', () => {
    const open = ['terminal', 'chat', 'mess'];
    const saved = validateLayout({
      version: DOCK_LAYOUT_VERSION,
      root: { type: 'group', tabs: open, activeTab: 'mess' },
      closed: DOCK_PANES.filter(pane => !open.includes(pane.id)).map(pane => pane.id),
    });
    const wrapper = mount(DockWorkspace, {
      props: {
        layout: saved,
        focusedPaneId: PANE_TERMINAL,
        paneComponents: { [PANE_CHAT]: PaneStub, [PANE_TERMINAL]: PaneStub },
      },
    });

    expect(wrapper.findAll('[role="tab"]').map(tab => tab.attributes('aria-controls')))
      .toEqual(['dock-pane-terminal', 'dock-pane-chat']);
    expect(wrapper.find('[data-dock-pane-id="mess"]').exists()).toBe(false);
  });

  describe('tab group collapse', () => {
    function mountSplit(direction: 'horizontal' | 'vertical', collapsed: boolean, activeTab = PANE_ARTIFACTS) {
      return mount(DockWorkspace, {
        props: {
          layout: layout({
            type: 'split',
            direction,
            sizes: [0.7, 0.3],
            children: [
              { type: 'group', tabs: [PANE_TERMINAL, PANE_DRAFT], activeTab: PANE_TERMINAL },
              { type: 'group', tabs: [PANE_ARTIFACTS, PANE_PLAN_SCREEN], activeTab, ...(collapsed ? { collapsed: true as const } : {}) },
            ],
          }),
          focusedPaneId: PANE_TERMINAL,
          paneComponents: { [PANE_TERMINAL]: PaneStub, [PANE_DRAFT]: PaneStub, [PANE_ARTIFACTS]: PaneStub, [PANE_PLAN_SCREEN]: PaneStub },
        },
      });
    }
    const tab = (paneId: string) => `[role="tab"][aria-controls="dock-pane-${paneId}"]`;
    async function tap(wrapper: ReturnType<typeof mountSplit>, paneId: string, detail: number) {
      wrapper.get(tab(paneId)).element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
      await nextTick();
    }

    it('double tap collapses any group, the main one included', async () => {
      const wrapper = mountSplit('vertical', false);
      await tap(wrapper, PANE_TERMINAL, 1);
      await tap(wrapper, PANE_TERMINAL, 2);
      expect(wrapper.emitted('set-group-collapsed')).toEqual([[PANE_TERMINAL, true]]);
    });

    it('single tap on a collapsed group selects (activation restores it)', async () => {
      const wrapper = mountSplit('vertical', true);
      await tap(wrapper, PANE_PLAN_SCREEN, 1);
      expect(wrapper.emitted('activate-pane')).toEqual([[PANE_PLAN_SCREEN]]);
      expect(wrapper.emitted('set-group-collapsed')).toBeUndefined();
    });

    it('double tap on a workspace-filling group does nothing', async () => {
      const wrapper = mount(DockWorkspace, {
        props: {
          layout: layout({ type: 'group', tabs: [PANE_TERMINAL, PANE_DRAFT], activeTab: PANE_TERMINAL }),
          focusedPaneId: PANE_TERMINAL,
          paneComponents: { [PANE_TERMINAL]: PaneStub, [PANE_DRAFT]: PaneStub },
        },
      });
      await tap(wrapper, PANE_TERMINAL, 1);
      await tap(wrapper, PANE_TERMINAL, 2);
      expect(wrapper.emitted('set-group-collapsed')).toBeUndefined();
    });
  });

  it('exposes keyboard tab semantics and an accessible splitter', async () => {
    const wrapper = mount(DockWorkspace, {
      props: { layout: layout({
        type: 'split',
        direction: 'vertical',
        sizes: [0.5, 0.5],
        children: [
          { type: 'group', tabs: [PANE_TERMINAL, PANE_DRAFT], activeTab: PANE_TERMINAL },
          { type: 'group', tabs: [PANE_ARTIFACTS], activeTab: PANE_ARTIFACTS },
        ],
      }), focusedPaneId: PANE_TERMINAL, paneComponents: {
        [PANE_TERMINAL]: PaneStub,
        [PANE_DRAFT]: PaneStub,
        [PANE_ARTIFACTS]: PaneStub,
      } },
    });

    const splitter = wrapper.find('[role="separator"]');
    expect(splitter.attributes('aria-orientation')).toBe('vertical');
    await wrapper.find('[role="tab"][aria-controls="dock-pane-terminal"]').trigger('keydown', { key: 'ArrowRight' });
    expect(wrapper.emitted('focus-pane')?.at(-1)).toEqual([PANE_DRAFT, 'tab:draft']);
    await splitter.trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.emitted('resize-split')).toBeTruthy();
    expect(wrapper.emitted('resize-split')?.at(-1)?.[1]).toEqual([0.55, 0.45]);
  });

  it('asks the workspace to reveal an autohide dock and to collapse it when focus leaves', async () => {
    const wrapper = mount(DockWorkspace, {
      props: { layout: layout({ type: 'dock', side: 'right', mode: 'autohide', child: { type: 'group', tabs: [PANE_ARTIFACTS], activeTab: PANE_ARTIFACTS } }), focusedPaneId: PANE_TERMINAL, revealedPaneIds: [], paneComponents: {
        [PANE_ARTIFACTS]: PaneStub,
      } },
    });

    const rail = wrapper.find('[data-dock-rail="right"]');
    expect(rail.exists()).toBe(true);
    expect(wrapper.find('.dock-node__content').attributes('style')).toContain('display: none');

    await rail.get(`[data-dock-rail-pane="${PANE_ARTIFACTS}"]`).trigger('click');
    expect(wrapper.emitted('reveal-pane')).toEqual([[PANE_ARTIFACTS]]);

    // Reveal is workspace state, so the rail only asks; the prop drives the DOM.
    await wrapper.setProps({ revealedPaneIds: [PANE_ARTIFACTS] });
    await nextTick();
    expect(wrapper.find('.dock-node__content').attributes('style')).not.toContain('display: none');
    expect(wrapper.find('.dock-node--dock').classes()).not.toContain('dock-node--collapsed');

    await wrapper.find('.dock-node--dock').trigger('focusout', { relatedTarget: document.body });
    expect(wrapper.emitted('autohide-close')).toEqual([[PANE_ARTIFACTS]]);

    await wrapper.setProps({ revealedPaneIds: [] });
    await nextTick();
    expect(wrapper.find('.dock-node__content').attributes('style')).toContain('display: none');
    expect(wrapper.find('.dock-node--dock').classes()).toContain('dock-node--collapsed');
  });
});
