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
import { useModalStack } from '../../../renderer/composables/useModalStack.js';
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

describe('MqttTab topic picker', () => {
  const json = (...paths: string[]) => ({ type: 'json' as const, paths: paths.map(path => ({ path, type: 'string' })) });
  const press = async (w: VueWrapper, ...buttons: string[]) => {
    for (const button of buttons) { useModalStack().handleInput(button); await w.vm.$nextTick(); }
  };
  const names = () => [...document.querySelectorAll('.topic-row__name')].map(el => el.textContent);

  beforeEach(() => {
    backend.topics = [
      { topic: 'timbre/p1/sms/received', count: 0, retained: false, example: true, sample: '{}', shape: json('contact', 'number') },
      { topic: 'timbre/p1/sms/sent', count: 0, retained: false, example: true, sample: '{}', shape: json('contact') },
      { topic: 'timbre/status', count: 1, retained: true, sample: 'online', shape: { type: 'string' } },
    ];
  });

  async function openPicker(): Promise<VueWrapper> {
    const w = await mountTab();
    await button(w, 'Browse topics').trigger('click');
    await flushPromises();
    return w;
  }
  const topicValue = (w: VueWrapper) => (w.find('#mqtt-rule-topic').element as HTMLInputElement).value;
  const promptValue = (w: VueWrapper) => (w.find('#mqtt-rule-prompt').element as HTMLTextAreaElement).value;

  it('drills down by gamepad, ticks a field and fills topic and prompt', async () => {
    const w = await openPicker();
    expect(names()).toEqual(['timbre', 'p1', 'status']);
    await press(w, 'DPadDown', 'DPadRight', 'DPadDown', 'DPadRight', 'DPadDown'); // p1 > sms > received
    expect(names()).toEqual(['timbre', 'p1', 'sms', 'received', 'sent', 'status']);
    await press(w, 'DPadRight', 'DPadDown', 'A', 'B', 'A'); // details: tick number, back, use
    expect(topicValue(w)).toBe('timbre/p1/sms/received');
    expect(promptValue(w)).toBe('{payload.number}');
    expect(useModalStack().isOpen.value).toBe(false);
  });

  it('a folder is used as a wildcard, and left walks back up', async () => {
    const w = await openPicker();
    await press(w, 'DPadDown', 'DPadRight', 'DPadDown', 'DPadLeft', 'DPadRight', 'A'); // sms -> p1 -> details: Use
    expect(topicValue(w)).toBe('timbre/p1/#');
  });

  it('the filter reveals nested hits without unfolding', async () => {
    const w = await openPicker();
    const input = document.querySelector<HTMLInputElement>('.picker-search-input')!;
    input.value = 'RECEIVED';
    input.dispatchEvent(new Event('input'));
    await w.vm.$nextTick();
    expect(names()).toEqual(['timbre', 'p1', 'sms', 'received']);
  });
});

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

