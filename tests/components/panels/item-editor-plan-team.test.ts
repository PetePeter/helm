/**
 * The plan editor's "On this plan" list, fed by a real PlanManager.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import ItemEditor from '../../../renderer/components/panels/ItemEditor.vue';
import { state } from '../../../renderer/state.js';
import { PlanManager } from '../../../src/session/plan-manager.js';

const session = (id: string, name: string) => ({ id, name, cliType: 'claude-code', processId: 1 });
let manager: PlanManager;
let planId: string;
let wrapper: VueWrapper;

async function open(...members: string[]) {
  const plan = manager.create(`/team-${Math.random()}`, 'Shared', 'Body');
  planId = plan.id;
  for (const id of members) manager.claimPlan(planId, id);
  wrapper = mount(ItemEditor, {
    props: { visible: true, sessionId: 'a', planId, initialLabel: 'Shared', initialText: 'Body', planStatus: 'ready' },
  });
  await flushPromises();
  return wrapper;
}
const rows = () => wrapper.findAll('.item-editor-members__row').map(row => row.text());

describe('ItemEditor: On this plan', () => {
  beforeEach(() => {
    manager = new PlanManager();
    state.sessions = [session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma')];
    (window as any).gamepadCli = {
      // Structured clone, as IPC does: the editor must not see the manager's own objects.
      planGetItem: async (id: string) => structuredClone(manager.getItem(id)),
      planList: async () => [], planDeps: async () => [], planSequenceList: async () => [], planAttachmentList: async () => [],
      onPlanChanged: (cb: (dir: string) => void) => { manager.on('plan:changed', cb); return () => manager.off('plan:changed', cb); },
    };
  });
  afterEach(() => wrapper?.unmount());

  it('follows joins and a lead change while open and keeps unsaved text', async () => {
    await open('b', 'a');
    await wrapper.get('.item-editor-label').setValue('Half-typed title');
    manager.claimPlan(planId, 'c');
    await flushPromises();
    expect(rows()).toEqual(['BetaLead', 'Alpha', 'Gamma']);
    manager.releaseClaim(planId, 'b');
    await flushPromises();
    expect(rows()).toEqual(['AlphaLead', 'Gamma']);
    expect((wrapper.get('.item-editor-label').element as HTMLInputElement).value).toBe('Half-typed title');
  });
});
