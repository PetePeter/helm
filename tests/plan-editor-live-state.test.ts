/**
 * An open plan editor beside a plan that changes underneath it: real editor,
 * real save paths and a real PlanManager; only the IPC hop is faked.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import ItemEditor from '../renderer/components/panels/ItemEditor.vue';
import PlannerPopOutWindow from '../renderer/components/PlannerPopOutWindow.vue';
import { useItemEditor } from '../renderer/composables/useItemEditor.js';
import { onPlanNodeComplete, onPlanNodeEdit } from '../renderer/plans/plan-screen.js';
import { setPlanEditorOpener as setChipOpener, useChipBarStore } from '../renderer/stores/chip-bar.js';
import { state } from '../renderer/state.js';
import { PlanManager } from '../src/session/plan-manager.js';

let manager: PlanManager;
let dir: string;
let planId: string;
let wrapper: VueWrapper;

/** The editor as the main window hosts it, for the chip bar. */
const ChipHost = defineComponent(() => {
  const editor = useItemEditor();
  setChipOpener(editor.openPlanEditor);
  return () => editor.itemEditorVisible.value ? h(ItemEditor, {
    visible: true,
    sessionId: editor.itemEditorSessionId.value,
    initialLabel: editor.itemEditorLabel.value,
    initialText: editor.itemEditorText.value,
    planId: editor.itemEditorPlanId.value,
    planStatus: editor.itemEditorPlanStatus.value,
    planStateInfo: editor.itemEditorPlanStateInfo.value,
    planType: editor.itemEditorPlanType.value,
    planSize: editor.itemEditorPlanSize.value,
    planCallbacks: editor.itemEditorPlanCallbacks.value,
    onClose: editor.closeItemEditor,
  }) : null;
});

const openers = {
  /** The detached planner window; the docked planner shares its plan-screen code. */
  planner: async () => {
    wrapper = mount(PlannerPopOutWindow, { props: { dirPath: dir }, attachTo: document.body });
    await flushPromises();
    onPlanNodeEdit(planId);
  },
  'chip bar': async () => {
    wrapper = mount(ChipHost, { attachTo: document.body });
    const chips = useChipBarStore();
    await chips.refresh('s1');
    await chips.openPlan(planId);
  },
};

const plan = () => manager.getItem(planId)!;
const editorOpen = () => wrapper.find('.item-editor').exists();
const value = (selector: string) => (wrapper.get(selector).element as HTMLInputElement).value;
const TITLE = '.item-editor-label';
const BODY = '.item-editor-body textarea';
const STATUS = '.item-editor-status-select';
const INFO = '.item-editor-plan-info';
const save = async () => { await wrapper.get('.item-editor-save').trigger('click'); await flushPromises(); };
const NOTES = 'Finished by the worker';

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  vi.stubGlobal('CSS', { escape: (text: string) => text }); // jsdom has none
  manager = new PlanManager();
  dir = `/live-${Math.random()}`;
  planId = manager.createWithType(dir, 'Titel', 'Body', 'bug', 'S').id;
  manager.setState(planId, 'coding');
  state.sessions = [{ id: 's1', name: 'One', cliType: 'claude-code', processId: 1, workingDir: dir }];
  state.activeSessionId = 's1';
  const ipc = <A extends unknown[], R>(call: (...args: A) => R) => async (...args: A) => structuredClone(call(...structuredClone(args)));
  (window as any).sessionStore = { load: async () => state.sessions };
  (window as any).gamepadCli = {
    sessionGetActive: async () => ({ id: 's1' }),
    planGetItem: ipc((id: string) => manager.getItem(id)),
    planList: ipc((path: string) => manager.getForDirectory(path)),
    planGetAllDoingForDir: ipc((path: string) => manager.getAllDoingForDirectory(path)),
    planStartableForDir: ipc((path: string) => manager.getStartableForDirectory(path)),
    planUpdate: ipc((id: string, updates: object) => manager.updateWithType(id, updates)),
    planSetState: ipc((id: string, status: any, info?: string) => manager.setState(id, status, info)),
    planComplete: ipc((id: string, notes?: string) => manager.completeItem(id, notes)),
    planDeps: async () => [], planSequenceList: async () => [], planAttachmentList: async () => [], planAttachmentHasAny: async () => ({}),
    onPlanChanged: (cb: (path: string) => void) => { manager.on('plan:changed', cb); return () => manager.off('plan:changed', cb); },
  };
});
afterEach(() => {
  wrapper?.unmount();
  setChipOpener(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(Object.keys(openers) as Array<keyof typeof openers>)('a plan opened from the %s', (from) => {
  beforeEach(async () => { await openers[from](); await flushPromises(); });

  it('stays in the state its worker gave it when only the text is saved', async () => {
    manager.setState(planId, 'review', 'Ready to look at');
    await flushPromises();
    await wrapper.get(TITLE).setValue('Title');
    await save();
    expect(plan()).toMatchObject({ title: 'Title', status: 'review', stateInfo: 'Ready to look at' });
    expect(editorOpen()).toBe(false);
  });

  it('stays done when it was finished meanwhile, and the text is still saved', async () => {
    const setState = vi.spyOn(manager, 'setState');
    manager.completeItem(planId, NOTES);
    await flushPromises();
    await wrapper.get(TITLE).setValue('Title');
    await save();
    expect(plan()).toMatchObject({ title: 'Title', status: 'done', completionNotes: NOTES });
    expect(setState).not.toHaveBeenCalled();
    expect(editorOpen()).toBe(false);
  });

  it('shows live values in untouched fields and keeps what was typed', async () => {
    const update = vi.spyOn(manager, 'updateWithType');
    await wrapper.get(TITLE).setValue('Mine');
    manager.updateWithType(planId, { title: 'Theirs', description: 'New body', type: 'feature', size: 'L' });
    manager.setState(planId, 'review');
    await flushPromises();
    expect(wrapper.get('.item-editor-title').text()).toContain('Review');
    expect([value(TITLE), value(BODY), value(STATUS)]).toEqual(['Mine', 'New body', 'review']);
    update.mockClear();
    await save();
    expect(update.mock.calls).toEqual([[planId, { title: 'Mine' }]]);
    expect(plan()).toMatchObject({ title: 'Mine', description: 'New body', type: 'feature', size: 'L', status: 'review' });
  });

  it('keeps and saves a state the user picked over a live change', async () => {
    await wrapper.get(STATUS).setValue('blocked');
    manager.setState(planId, 'review');
    await flushPromises();
    expect(value(STATUS)).toBe('blocked');
    await wrapper.get(INFO).setValue('Waiting for a part');
    await save();
    expect(plan()).toMatchObject({ status: 'blocked', stateInfo: 'Waiting for a part' });
  });

  it.each(['archived', 'deleted'])('says so and keeps the text when the plan is %s meanwhile', async (how) => {
    await wrapper.get(BODY).setValue('Half a page of mine');
    if (how === 'archived') manager.delete(planId);
    else { vi.spyOn(manager, 'getItem').mockReturnValue(null); vi.spyOn(manager, 'updateWithType').mockReturnValue(null); }
    // Before the editor heard of it, so the save itself has to find out.
    await wrapper.get('.item-editor').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('archived or deleted');
    expect(value(BODY)).toBe('Half a page of mine');
    await wrapper.findAll('button').find(button => button.text() === 'Cancel')!.trigger('click');
    expect(editorOpen()).toBe(false);
  });
});

it('keeps the editor open with the text when a save fails', async () => {
  await openers['chip bar']();
  await flushPromises();
  (window as any).gamepadCli.planUpdate = async () => { throw new Error('ipc down'); };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await wrapper.get(TITLE).setValue('Title');
  await save();
  expect(value(TITLE)).toBe('Title');
  expect(wrapper.get('[role="alert"]').text()).toContain('Could not save');
});

it('B saves first, and closes a plan that is gone only after saying so', async () => {
  await openers.planner();
  await flushPromises();
  const editor = wrapper.getComponent(ItemEditor);
  await wrapper.get(BODY).setValue('Half a page of mine');
  manager.delete(planId);
  (editor.vm as any).handleButton('B');
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain('archived or deleted');
  (editor.vm as any).handleButton('B');
  await flushPromises();
  expect(editorOpen()).toBe(false);
});

it('keeps Done preselected for the planner\'s mark-done action and completes with the notes', async () => {
  wrapper = mount(PlannerPopOutWindow, { props: { dirPath: dir }, attachTo: document.body });
  await flushPromises();
  onPlanNodeComplete(planId);
  await flushPromises();
  expect(value(STATUS)).toBe('done');
  await wrapper.get(INFO).setValue('All of it works');
  await save();
  expect(plan()).toMatchObject({ status: 'done', completionNotes: 'All of it works' });
});

it.each(['picked in the state field', 'opened with mark done'])('completes only on Save, with the full notes, when Done is %s', async (how) => {
  const complete = vi.spyOn(manager, 'completeItem');
  if (how === 'opened with mark done') {
    wrapper = mount(PlannerPopOutWindow, { props: { dirPath: dir }, attachTo: document.body });
    await flushPromises();
    onPlanNodeComplete(planId);
    await flushPromises();
  } else {
    await openers['chip bar']();
    await flushPromises();
    await wrapper.get(STATUS).setValue('done');
  }
  await wrapper.get(INFO).setValue('Half of the ');
  await wrapper.get(TITLE).setValue('Title');
  await new Promise(resolve => setTimeout(resolve, 600));
  await flushPromises();
  // The other field is autosaved meanwhile; the plan is not finished behind the user's back.
  expect(plan()).toMatchObject({ title: 'Title', status: 'coding' });
  expect([value(STATUS), value(INFO)]).toEqual(['done', 'Half of the ']);
  expect(wrapper.text()).toContain('Unsaved');

  await wrapper.get(INFO).setValue('Half of the notes and the rest');
  await save();
  expect(complete.mock.calls).toEqual([[planId, 'Half of the notes and the rest']]);
  expect(plan()).toMatchObject({ status: 'done', completionNotes: 'Half of the notes and the rest' });
  expect(editorOpen()).toBe(false);
});

describe('typing while a save is still running', () => {
  /** The first write waits for `release`; every write stores a trimmed title, as a normalising main process would. */
  async function openWithSlowSave() {
    await openers['chip bar']();
    await flushPromises();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const update = vi.fn(async (id: string, edits: { title?: string }) => {
      await gate;
      return structuredClone(manager.updateWithType(id, { ...edits, ...(edits.title ? { title: edits.title.trim() } : {}) }));
    });
    (window as any).gamepadCli.planUpdate = update;
    return { update, release };
  }

  it('saves the rest too before closing', async () => {
    const { update, release } = await openWithSlowSave();
    await wrapper.get(TITLE).setValue('Title ');
    await wrapper.get('.item-editor-save').trigger('click');
    await wrapper.get(BODY).setValue('Typed during the save');
    release();
    await flushPromises();
    expect(plan()).toMatchObject({ title: 'Title', description: 'Typed during the save' });
    expect(editorOpen()).toBe(false);
    // Once per change: the trimmed title does not count as unsaved again.
    expect(update.mock.calls.map(([, edits]) => edits)).toEqual([{ title: 'Title ' }, { description: 'Typed during the save' }]);
  });

  it('stays open when what was typed cannot be saved yet', async () => {
    const { release } = await openWithSlowSave();
    await wrapper.get(TITLE).setValue('Title');
    await wrapper.get('.item-editor').trigger('keydown', { key: 'Escape' });
    await wrapper.get(STATUS).setValue('blocked');
    release();
    await flushPromises();
    expect(plan().title).toBe('Title');
    expect(value(STATUS)).toBe('blocked');
    expect(document.activeElement).toBe(wrapper.get(INFO).element);
  });
});
