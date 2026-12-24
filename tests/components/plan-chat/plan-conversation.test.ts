/**
 * Talking to a plan on the desktop: the real view, composable and store against a fake of the main process.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import PlanConversation from '../../../renderer/components/plan-chat/PlanConversation.vue';
import ItemEditor from '../../../renderer/components/panels/ItemEditor.vue';
import { state } from '../../../renderer/state.js';
import type {
  PlanChatEntryView, PlanChatMember, PlanChatReadInput, PlanChatSendInput, PlanNotebookNote,
} from '../../../src/types/plan-chat.js';

const AT = Date.now() - 60_000;
const member = (sessionId: string, name: string, colour: number, lead = false): PlanChatMember =>
  ({ sessionId, name, colour, lead, activity: 'active' });
const ALPHA = member('a', 'Alpha', 1, true);
const BETA = member('b', 'Beta', 2);
const GAMMA = member('c', 'Gamma', 3);

let members: PlanChatMember[];
let entries: Record<string, PlanChatEntryView[]>;
let notes: PlanNotebookNote[];
let openNotes: PlanNotebookNote[];
let sent: PlanChatSendInput[];
let refuse: string | null;
let changed: (change: { planId: string }) => void;
let readGate: Promise<void> | null;
let wrapper: VueWrapper;

const planOf = (id: string) => ({ id, title: `Title of ${id}`, status: 'coding' as const, open: true });

function installMain(): void {
  (window as any).gamepadCli = {
    planChatRead: async (input: PlanChatReadInput) => {
      const answer = structuredClone({ ok: true, plan: planOf(input.planId), members, entries: entries[input.planId] ?? [], more: false });
      await readGate;
      return answer;
    },
    planChatNotebook: async ({ planId }: { planId: string }) =>
      structuredClone({ ok: true, plan: planOf(planId), open: openNotes, facts: notes, deadEnds: [], other: [] }),
    planChatSend: async (input: PlanChatSendInput) => {
      sent.push(structuredClone(input));
      return refuse ? { ok: false, error: refuse } : { ok: true, entryId: input.requestId };
    },
    onPlanChatChanged: (callback: typeof changed) => { changed = callback; return () => {}; },
    planGetItem: async () => null,
    planList: async () => [], planDeps: async () => [], planSequenceList: async () => [], planAttachmentList: async () => [],
  };
}

async function open(planId = 'p1'): Promise<void> {
  wrapper = mount(PlanConversation, { props: { planId }, attachTo: document.body });
  await flushPromises();
}
async function moved(planId = 'p1'): Promise<void> { changed({ planId }); await flushPromises(); }

const badge = (name: string) => wrapper.findAll('.plan-chat-badge').find((el) => el.text() === name)!;
const picked = () => wrapper.findAll('.plan-chat-badge[aria-pressed="true"]').map((el) => el.text());
const targetLabel = () => wrapper.get('.plan-chat-composer__target').text();
const personColour = (el: { element: Element }) => (el.element as HTMLElement).style.getPropertyValue('--person');
const box = () => wrapper.get('textarea');
const boxText = () => (box().element as HTMLTextAreaElement).value;
async function type(text: string): Promise<void> { await box().setValue(text); }
async function pressSend(): Promise<void> { await box().trigger('keydown', { key: 'Enter', ctrlKey: true }); await flushPromises(); }

describe('plan conversation', () => {
  beforeEach(() => {
    localStorage.clear();
    members = [ALPHA, BETA, GAMMA];
    entries = {};
    notes = [];
    openNotes = [];
    sent = [];
    refuse = null;
    readGate = null;
    installMain();
  });
  afterEach(() => wrapper?.unmount());

  it('starts on Everyone, names the target in the box, and keeps the picked badge after sending, per plan', async () => {
    await open();
    expect(picked()).toEqual(['Everyone']);
    expect(box().attributes('placeholder')).toBe('Message everyone');

    await badge('Beta').trigger('click');
    expect(box().attributes('placeholder')).toBe('Message Beta');
    await type('Check the log');
    await pressSend();

    expect(sent).toMatchObject([{ planId: 'p1', target: { kind: 'session', sessionId: 'b' }, text: 'Check the log' }]);
    expect(boxText()).toBe('');
    expect(picked()).toEqual(['Beta']);

    await wrapper.setProps({ planId: 'p2' });
    await flushPromises();
    expect(picked()).toEqual(['Everyone']);
    await wrapper.setProps({ planId: 'p1' });
    await flushPromises();
    expect(picked()).toEqual(['Beta']);
  });

  it('goes back to Everyone when the picked session leaves, keeps the text and sends nothing', async () => {
    await open();
    await badge('Beta').trigger('click');
    await type('Half a thought');
    expect(targetLabel()).toBe('To Beta');
    members = [ALPHA, GAMMA];
    await moved();

    expect(picked()).toEqual(['Everyone']);
    expect(targetLabel()).toBe('To everyone');
    expect(boxText()).toBe('Half a thought');
    expect(sent).toEqual([]);
  });

  it('shows a person in the same colour everywhere, also after others join or leave', async () => {
    entries.p1 = [{ id: 'e1', at: AT, text: 'Done', from: 'session', author: GAMMA, replyTo: 'x', replyToKind: 'everyone' }];
    const colour = (selector: string) => (wrapper.get(selector).element as HTMLElement).style.getPropertyValue('--person');
    const badgeColour = () => (badge('Gamma').element as HTMLElement).style.getPropertyValue('--person');
    await open();
    const before = badgeColour();
    expect(before).not.toBe('');
    expect(colour('.plan-chat-bubble--session')).toBe(before);

    members = [BETA, GAMMA, member('d', 'Delta', 1)];
    await moved();
    expect(badgeColour()).toBe(before);
    expect(colour('.plan-chat-bubble--session')).toBe(before);
    expect((badge('Beta').element as HTMLElement).style.getPropertyValue('--person')).not.toBe(before);
  });

  it('names who took a question and who saw a direct message in the colour of their badge', async () => {
    const base = { at: AT, text: 'Hello', from: 'user' as const, seen: { count: 1, of: 1 }, answered: false };
    entries.p1 = [
      { ...base, id: 'q', target: { kind: 'question' }, takenBy: GAMMA },
      { ...base, id: 'd', target: { kind: 'session', sessionId: 'b', name: 'Beta', colour: 2 } },
    ];
    await open();
    const lines = wrapper.findAll('.plan-chat-bubble__meta');
    expect(lines[0].text()).toMatch(/· taken by Gamma$/);
    expect(lines[1].text()).toMatch(/· seen by Beta$/);
    expect(personColour(lines[0].get('.plan-chat-person'))).toBe(personColour(badge('Gamma')));
    expect(personColour(lines[1].get('.plan-chat-person'))).toBe(personColour(badge('Beta')));
  });

  it('keeps the text of a refused message and retries it under the same id', async () => {
    refuse = 'This plan is closed';
    await open();
    await type('Hello');
    await pressSend();
    expect(wrapper.get('.plan-chat-composer__error').text()).toContain('This plan is closed');
    expect(boxText()).toBe('Hello');

    refuse = null;
    await pressSend();
    expect(sent[1].requestId).toBe(sent[0].requestId);
    expect(wrapper.find('.plan-chat-composer__error').exists()).toBe(false);

    // The same words again are a new message, not a retry.
    await type('Hello');
    await pressSend();
    expect(sent[2].requestId).not.toBe(sent[0].requestId);
  });

  it('shows what a session writes as text, never as markup', async () => {
    const evil = '<img src=x onerror=alert(1)> javascript:alert(1)';
    entries.p1 = [
      { id: 'e1', at: AT, text: evil, from: 'session', author: ALPHA, replyTo: 'x', replyToKind: 'everyone' },
      { id: 'e2', at: AT, text: evil, from: 'fact', author: BETA, noteId: 'n1' },
    ];
    notes = [{ id: 'n1', kind: 'fact', text: evil, author: BETA, at: AT, evidence: { quote: evil, source: evil } }];
    await open();
    await wrapper.get('.plan-note__more').trigger('click');
    expect(wrapper.text().split('<img').length - 1).toBe(5);
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('a').exists()).toBe(false);
  });

  it('says which open note is next, how long a taken one has left, and which nobody can take', async () => {
    const note = (id: string, extra: Partial<PlanNotebookNote>): PlanNotebookNote => ({ id, kind: 'guess', text: id, author: ALPHA, at: AT, ...extra });
    openNotes = [
      note('held', { taken: { ...BETA, at: AT, releasesAt: Date.now() + 11.5 * 60_000 } }),
      note('stuck', { stuck: true }),
      note('next', {}),
      note('later', {}),
    ];
    await open();
    expect(wrapper.findAll('.plan-note').map((el) => el.get('.plan-note__taken').text())).toEqual(['Beta, 12 min left', 'Stuck', 'Free', 'Free']);
    expect(wrapper.findAll('.plan-note').filter((el) => el.text().includes('first in line')).map((el) => el.text())).toEqual([expect.stringContaining('next')]);
  });

  it('counts the time left from now, not from the last tick of the clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: AT });
    try {
      await open();
      vi.setSystemTime(AT + 20_000);
      const taken = { at: AT + 20_000, releasesAt: AT + 20_000 + 30 * 60_000 };
      members = [ALPHA, { ...BETA, taken: { noteId: 'n', kind: 'guess', text: 'n', ...taken } }];
      openNotes = [{ id: 'n', kind: 'guess', text: 'n', author: ALPHA, at: AT, taken: { ...BETA, ...taken } }];
      await moved();
      expect(wrapper.get('.plan-note__taken').text()).toBe('Beta, 30 min left');
      expect(wrapper.findAll('.plan-chat-member')[1].text()).toContain('30 min left');
    } finally { vi.useRealTimers(); }
  });

  it('drops an answer that arrives after another plan was opened', async () => {
    entries.p1 = [{ id: 'e1', at: AT, text: 'About plan one', from: 'helm' }];
    let release = () => {};
    readGate = new Promise((resolve) => { release = resolve; });
    await open('p1');
    await wrapper.setProps({ planId: 'p2' });
    release();
    await flushPromises();
    expect(wrapper.text()).toContain('Title of p2');
    expect(wrapper.text()).not.toContain('About plan one');
  });
});

describe('plan editor tabs', () => {
  beforeEach(() => { localStorage.clear(); members = [ALPHA]; entries = {}; notes = []; openNotes = []; sent = []; refuse = null; readGate = null; installMain(); });
  afterEach(() => { wrapper?.unmount(); vi.useRealTimers(); });

  it('keeps unsaved details across the tabs, and sending never saves or closes the plan', async () => {
    const onSave = vi.fn();
    (window as any).gamepadCli.planGetItem = async () => ({ id: 'p1', dirPath: 'd', title: 'Title', description: 'Body', status: 'coding' });
    wrapper = mount(ItemEditor, {
      attachTo: document.body,
      props: { visible: true, sessionId: '', planId: 'p1', initialLabel: 'Title', initialText: 'Body', planStatus: 'coding', planCallbacks: { onSave, onDelete: () => {} } },
    });
    await flushPromises();
    const tab = (name: string) => wrapper.findAll('[role="tab"]').find((el) => el.text() === name)!;
    // Blocked without a reason cannot be saved, so the edit has to survive as it is.
    await wrapper.get('.item-editor-status-select').setValue('blocked');
    expect(tab('Details').attributes('aria-selected')).toBe('true');
    await tab('Conversation').trigger('click');
    await flushPromises();
    await wrapper.get('.item-editor-label').setValue('Half-typed title');
    await type('Hi');
    await pressSend();
    expect(sent).toHaveLength(1);
    expect(onSave).not.toHaveBeenCalled();
    expect(wrapper.emitted('close')).toBeUndefined();

    await tab('Details').trigger('click');
    expect((wrapper.get('.item-editor-label').element as HTMLInputElement).value).toBe('Half-typed title');
    expect(wrapper.text()).toContain('Unsaved');
  });

  it('says who asked for the huddle and why while it lasts, and calls only factory workers a huddle', async () => {
    const sessionsBefore = state.sessions;
    let planChanged = () => {};
    let huddle: object | undefined = { askedBy: 'a', name: 'Alpha', why: 'Two causes to check', at: 1 };
    Object.assign((window as any).gamepadCli, {
      planGetItem: async () => ({ id: 'p1', dirPath: 'd', title: 'Title', description: 'Body', status: 'coding', sessionClaims: members.map((m) => ({ sessionId: m.sessionId, claimedAt: 1 })), huddle }),
      onPlanChanged: (callback: () => void) => { planChanged = callback; return () => {}; },
    });
    try {
      state.sessions = [
        { id: 'a', name: 'Alpha', cliType: 'x', processId: 1, factoryBranch: 'P-1' },
        { id: 'b', name: 'Beta', cliType: 'x', processId: 2, factoryBranch: 'P-1-h2', factoryLeadBranch: 'P-1' },
        { id: 'c', name: 'Gamma', cliType: 'x', processId: 3 },
      ];
      members = [ALPHA, BETA, GAMMA];
      wrapper = mount(ItemEditor, {
        attachTo: document.body,
        props: { visible: true, sessionId: '', planId: 'p1', initialLabel: 'Title', initialText: 'Body', planStatus: 'coding', planCallbacks: { onSave: () => {}, onDelete: () => {} } },
      });
      await flushPromises();
      await wrapper.findAll('[role="tab"]').find((el) => el.text() === 'Conversation')!.trigger('click');
      await flushPromises();
      const head = () => wrapper.get('.plan-conversation__head').text();
      expect(head()).toContain('Huddle, 2 workers · coding');
      expect(head()).toContain('Asked for by Alpha: Two causes to check');

      // The helper left: the two that remain only share the plan.
      members = [ALPHA, GAMMA];
      huddle = undefined;
      planChanged();
      await moved();
      expect(head()).toContain('2 sessions · coding');
      expect(head()).not.toMatch(/Huddle|Asked for/);
    } finally {
      state.sessions = sessionsBefore;
    }
  });
});
