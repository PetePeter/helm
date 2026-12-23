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

  it('shows a visible shortcut chip on tabs that declare a shortcut', () => {
    const wrapper = mount(DockWorkspace, {
      props: {
        layout: layout({ type: 'group', tabs: [PANE_CHAT, PANE_TERMINAL], activeTab: PANE_CHAT }),
        focusedPaneId: PANE_CHAT,
        paneComponents: { [PANE_CHAT]: PaneStub, [PANE_TERMINAL]: PaneStub },
      },
    });

    expect(wrapper.findAll('.dock-tab__shortcut').map(hint => hint.text())).toEqual([
      'Ctrl+Shift+J',
      'Ctrl+Shift+T',
    ]);
  });

  it('routes a Chat tab click through pane activation and focus', async () => {
    const wrapper = mount(DockWorkspace, {
      props: {
        layout: layout({ type: 'group', tabs: [PANE_TERMINAL, PANE_CHAT], activeTab: PANE_TERMINAL }),
        focusedPaneId: PANE_TERMINAL,
        paneComponents: { [PANE_CHAT]: PaneStub, [PANE_TERMINAL]: PaneStub },
      },
    });

    await wrapper.get('[role="tab"][aria-controls="dock-pane-chat"]').trigger('click');

    expect(wrapper.emitted('activate-pane')).toEqual([[PANE_CHAT]]);
    expect(wrapper.emitted('focus-pane')).toEqual([[PANE_CHAT, 'tab:chat']]);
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

    it('single tap on an open group only selects', async () => {
      const wrapper = mountSplit('vertical', false);
      await tap(wrapper, PANE_PLAN_SCREEN, 1);
      expect(wrapper.emitted('activate-pane')).toEqual([[PANE_PLAN_SCREEN]]);
      expect(wrapper.emitted('set-group-collapsed')).toBeUndefined();
    });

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

    it('double tap on a collapsed group does not collapse it again', async () => {
      const wrapper = mountSplit('vertical', true);
      await tap(wrapper, PANE_ARTIFACTS, 1);
      await tap(wrapper, PANE_ARTIFACTS, 2);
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

    // Fractions below 1fr in total leave free space that the browser hands to the
    // `auto` track, so the splitter would not move. Open tracks must sum to 1fr.
    it('gives a collapsed group an auto track and its siblings all the space', () => {
      const wrapper = mountSplit('vertical', true);
      expect((wrapper.get('.dock-node--split').element as HTMLElement).style.gridTemplateRows)
        .toBe('minmax(96px, 1fr) 4px auto');
    });

    it('collapses stacked groups to the header and side-by-side groups to an icon strip', () => {
      expect(mountSplit('vertical', true).find('.dock-tab-group--collapsed-vertical').exists()).toBe(true);
      expect(mountSplit('horizontal', true).find('.dock-tab-group--collapsed-horizontal').exists()).toBe(true);
    });
  });

  it('renders recursive splits, docks, tabs, and all tab panes mounted', async () => {
    const wrapper = mount(DockWorkspace, {
      props: { layout: layout({
        type: 'split',
        direction: 'horizontal',
        sizes: [0.65, 0.35],
        children: [
          { type: 'group', tabs: [PANE_TERMINAL, PANE_DRAFT], activeTab: PANE_TERMINAL },
          { type: 'dock', side: 'right', mode: 'pinned', child: { type: 'group', tabs: [PANE_ARTIFACTS, PANE_PLAN_SCREEN], activeTab: PANE_ARTIFACTS } },
        ],
      }), focusedPaneId: PANE_TERMINAL, paneComponents: {
        [PANE_TERMINAL]: PaneStub,
        [PANE_DRAFT]: PaneStub,
        [PANE_ARTIFACTS]: PaneStub,
        [PANE_PLAN_SCREEN]: PaneStub,
      } },
    });

    expect(wrapper.findAll('.dock-node--split')).toHaveLength(1);
    expect(wrapper.findAll('.dock-node--dock')).toHaveLength(1);
    expect(wrapper.findAll('[role="tab"]')).toHaveLength(4);
    expect(wrapper.findAll('.dock-pane[data-dock-pane-id]')).toHaveLength(4);
    expect(wrapper.find('.dock-pane[data-dock-pane-id="draft"]').attributes('style')).toContain('display: none');

    await wrapper.find('[role="tab"][aria-controls="dock-pane-draft"]').trigger('click');
    expect(wrapper.emitted('focus-pane')?.at(-1)).toEqual([PANE_DRAFT, 'tab:draft']);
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

  // The rail used to advertise only the dock's first pane, as a rotated pane id.
  it('gives the rail one icon button per pane in the dock', async () => {
    const wrapper = mount(DockWorkspace, {
      props: {
        layout: layout({
          type: 'dock',
          side: 'right',
          mode: 'autohide',
          child: { type: 'group', tabs: [PANE_ARTIFACTS, PANE_DRAFT], activeTab: PANE_ARTIFACTS },
        }),
        focusedPaneId: PANE_TERMINAL,
        revealedPaneIds: [],
        paneComponents: { [PANE_ARTIFACTS]: PaneStub, [PANE_DRAFT]: PaneStub },
      },
    });

    const rail = wrapper.get('[data-dock-rail="right"]');
    const buttons = rail.findAll('[data-dock-rail-pane]');
    expect(buttons.map(b => b.attributes('data-dock-rail-pane'))).toEqual([PANE_ARTIFACTS, PANE_DRAFT]);
    expect(buttons.map(b => b.attributes('title'))).toEqual(['Artifacts', 'Draft']);

    // Clicking an icon opens that pane, not the dock's first one.
    await buttons[1].trigger('click');
    expect(wrapper.emitted('reveal-pane')).toEqual([[PANE_DRAFT]]);
  });

  // A pinned dock has no collapse affordance: its rail rendered as a blank
  // full-width strip at the bottom of left/right docks.
  it('renders no rail for a pinned dock, but keeps rail items for an autohide dock', () => {
    const dock = (mode: 'pinned' | 'autohide') => mount(DockWorkspace, {
      props: {
        layout: layout({
          type: 'dock',
          side: 'left',
          mode,
          child: { type: 'group', tabs: [PANE_ARTIFACTS], activeTab: PANE_ARTIFACTS },
        }),
        focusedPaneId: PANE_TERMINAL,
        revealedPaneIds: [],
        paneComponents: { [PANE_ARTIFACTS]: PaneStub },
      },
    });

    expect(dock('pinned').find('.dock-rail').exists()).toBe(false);
    const autohide = dock('autohide');
    expect(autohide.find(`[data-dock-rail="left"] [data-dock-rail-pane="${PANE_ARTIFACTS}"]`).exists()).toBe(true);
  });

  it('gives a collapsed dock a rail-sized track instead of its split share', async () => {
    const wrapper = mount(DockWorkspace, {
      props: { layout: layout({
        type: 'split',
        direction: 'horizontal',
        sizes: [0.7, 0.3],
        children: [
          { type: 'group', tabs: [PANE_TERMINAL], activeTab: PANE_TERMINAL },
          { type: 'dock', side: 'right', mode: 'autohide', child: { type: 'group', tabs: [PANE_ARTIFACTS], activeTab: PANE_ARTIFACTS } },
        ],
      }), focusedPaneId: PANE_TERMINAL, revealedPaneIds: [], paneComponents: {
        [PANE_TERMINAL]: PaneStub,
        [PANE_ARTIFACTS]: PaneStub,
      } },
    });

    const style = () => wrapper.find('.dock-node--split').attributes('style') ?? '';
    expect(style()).toContain('minmax(96px, 1fr) 4px auto');

    await wrapper.setProps({ revealedPaneIds: [PANE_ARTIFACTS] });
    await nextTick();
    expect(style()).toContain('minmax(96px, 0.7fr) 4px minmax(96px, 0.3fr)');
  });

  it('keeps a top-side rail out of the vertical writing mode used by edge rails', () => {
    const wrapper = mount(DockWorkspace, {
      props: { layout: layout({ type: 'dock', side: 'top', mode: 'autohide', child: { type: 'group', tabs: [PANE_ARTIFACTS], activeTab: PANE_ARTIFACTS } }), focusedPaneId: PANE_TERMINAL, revealedPaneIds: [], paneComponents: {
        [PANE_ARTIFACTS]: PaneStub,
      } },
    });

    const dock = wrapper.find('.dock-node--dock');
    expect(dock.classes()).toContain('dock-node--side-top');
    expect(dock.classes()).toContain('dock-node--collapsed');
    expect(wrapper.find('[data-dock-rail="top"]').exists()).toBe(true);
  });
});
