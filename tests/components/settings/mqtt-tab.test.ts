/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { MqttTopicInfo } from '../../../src/types/mqtt-trigger.js';

/** The IPC boundary is faked by a real MqttTriggerManager with no broker. */
const backend = vi.hoisted(() => ({ manager: null as any, topics: [] as MqttTopicInfo[] }));

vi.mock('../../../renderer/ipc/clients.js', () => {
  const snapshot = () => ({ broker: { enabled: true, url: 'mqtt://x', hasPassword: false }, status: 'connected', rules: backend.manager.listRules() });
  return {
    mqttClient: {
      mqttGet: async () => snapshot(),
      mqttSetBroker: async () => snapshot(),
      mqttCreateRule: async (params: never) => backend.manager.createRule(params),
      mqttUpdateRule: async (id: string, params: never) => backend.manager.updateRule(id, params),
      mqttDeleteRule: async (id: string) => backend.manager.deleteRule(id),
      mqttDiscover: async () => backend.topics,
    },
    // Mirrors mqtt-handlers: every manager change is pushed to the page.
    eventsClient: {
      onMqttChanged: (callback: (s: unknown) => void) => {
        const push = () => callback(snapshot());
        backend.manager.on('changed', push);
        return () => backend.manager.off('changed', push);
      },
    },
    projectsClient: { projectList: async () => [] },
  };
});

import MqttTab from '../../../renderer/components/settings/pages/MqttTab.vue';
import { MqttTriggerManager } from '../../../src/session/mqtt-trigger-manager.js';
import { useAppStore } from '../../../renderer/stores/app.js';

let wrapper: VueWrapper | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  backend.manager = new MqttTriggerManager({
    persist: () => {}, deliver: async () => {}, spawn: () => 'spawned',
    sessionExists: id => id === 's1',
    describeSession: id => (id === 's1' ? { cliType: 'claude-code', dirPath: 'x:\\work' } : null),
  });
  backend.topics = [];
  useAppStore().state.sessions.push({ id: 's1', name: 'Worker', cliType: 'claude-code', processId: 1 } as never);
});

afterEach(() => { wrapper?.unmount(); wrapper = null; });

async function mountTab(): Promise<VueWrapper> {
  wrapper = mount(MqttTab, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

async function fillRule(w: VueWrapper): Promise<void> {
  await w.find('#mqtt-rule-name').setValue('Door');
  await w.find('#mqtt-rule-topic').setValue('ha/door');
  await w.find('#mqtt-rule-prompt').setValue('Ring {payload}');
  await w.find('#mqtt-rule-session').setValue('s1');
}

const respawnToggle = (w: VueWrapper) => w.findAll('.toggle-row').find(row => row.text().includes('Respawn if closed'))!.find('input');
const button = (w: VueWrapper, text: string) => w.findAll('button').find(b => b.text() === text)!;

describe('MqttTab session bindings', () => {
  it('"Respawn if closed" creates a bound rule, and editing it shows the toggle on', async () => {
    const w = await mountTab();
    await fillRule(w);
    await respawnToggle(w).setValue(true);
    await button(w, 'Add rule').trigger('click');
    await flushPromises();

    const [rule] = backend.manager.listRules();
    expect(rule.target).toEqual({ kind: 'spawn', cliType: 'claude-code', dirPath: 'x:\\work', reuse: true, ownSessionId: 's1' });

    await w.vm.$nextTick();
    await button(w, 'Edit').trigger('click');
    expect((w.find('#mqtt-rule-session').element as HTMLSelectElement).value).toBe('s1');
    expect((respawnToggle(w).element as HTMLInputElement).checked).toBe(true);

    // Saving an unrelated change keeps the bound session.
    await w.find('#mqtt-rule-prompt').setValue('Ring! {payload}');
    await button(w, 'Save rule').trigger('click');
    await flushPromises();
    expect(backend.manager.listRules()[0]).toMatchObject({ prompt: 'Ring! {payload}', target: { ownSessionId: 's1' } });
  });

  it('without the toggle the rule is pinned to the session', async () => {
    const w = await mountTab();
    await fillRule(w);
    await button(w, 'Add rule').trigger('click');
    await flushPromises();
    expect(backend.manager.listRules()[0].target).toEqual({ kind: 'session', sessionId: 's1' });
  });
});

describe('MqttTab broker browser', () => {
  beforeEach(() => {
    backend.topics = [
      { topic: 'ha/light', count: 1, retained: true, sample: '{"state":"on"}', shape: { type: 'json', paths: [{ path: 'state', type: 'string' }] } },
      { topic: 'ha/door', count: 3, retained: false, sample: 'pressed', shape: { type: 'string' } },
    ];
  });

  it('lists topics with their shapes; picking one fills the topic', async () => {
    const w = await mountTab();
    await button(w, 'Browse topics').trigger('click');
    await flushPromises();

    const rows = w.findAll('.mqtt-topic');
    expect(rows.map(r => r.find('.mqtt-topic__name').text())).toEqual(['ha/light', 'ha/door']);
    expect(rows[0].text()).toContain('state');
    expect(rows[0].text()).toContain('string');

    await rows[1].find('.mqtt-topic__name').trigger('click');
    expect((w.find('#mqtt-rule-topic').element as HTMLInputElement).value).toBe('ha/door');
  });

  it('clicking a key path inserts its payload placeholder into the prompt', async () => {
    const w = await mountTab();
    await button(w, 'Browse topics').trigger('click');
    await flushPromises();

    await w.findAll('.mqtt-topic')[0].find('.mqtt-chip').trigger('click');
    expect((w.find('#mqtt-rule-prompt').element as HTMLTextAreaElement).value).toBe('{payload.state}');
  });
});
