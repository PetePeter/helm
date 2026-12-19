/**
 * The Close-factory dialog: Close is enabled only by a settled, all-passing check plus the exact
 * factory name; failing checks show their reasons; a refusal from factory:delete shows inline.
 * Real component and pure rules; only the IPC client is faked.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import FactoryCloseDialog from '../../../renderer/components/factory/FactoryCloseDialog.vue';
import { canClose, createRechecker, nameMatches, refusalText } from '../../../renderer/factory/close-dialog.js';
import type { CloseReadiness } from '../../../src/session/factory-close.js';

const mocks = vi.hoisted(() => ({ factoryCloseCheck: vi.fn(), factoryDelete: vi.fn(), factoryRemoveSequence: vi.fn(), factoryForceClose: vi.fn() }));
vi.mock('../../../renderer/ipc/clients.js', () => ({
  factoryClient: { factoryCloseCheck: mocks.factoryCloseCheck, factoryDelete: mocks.factoryDelete, factoryRemoveSequence: mocks.factoryRemoveSequence, factoryForceClose: mocks.factoryForceClose },
}));

const ids = ['liveMembers', 'unmergedWork', 'openAsks', 'activePlans', 'failedPushes'] as const;
function readiness(failing: Partial<Record<typeof ids[number], string>> = {}, warnings: string[] = []): CloseReadiness {
  const checks = ids.map(id => ({ id, ok: !failing[id], detail: failing[id] ?? 'fine' }));
  return {
    factoryId: 'f1', ok: checks.every(c => c.ok), checks,
    warnings: warnings.map(detail => ({ id: 'queuedPlans' as const, detail })),
  };
}

describe('close rules', () => {
  const ready = readiness();
  it('needs an exact, case-sensitive name, trimmed only at the ends', () => {
    expect(nameMatches('  Toycalc UAT4 ', 'Toycalc UAT4')).toBe(true);
    expect(nameMatches('toycalc uat4', 'Toycalc UAT4')).toBe(false);
    expect(nameMatches('Toycalc  UAT4', 'Toycalc UAT4')).toBe(false);
  });
  it('stays disabled while checking, closing, failing or unchecked', () => {
    const base = { readiness: ready, checking: false, closing: false, typed: 'F', name: 'F' };
    expect(canClose(base)).toBe(true);
    expect(canClose({ ...base, checking: true })).toBe(false);
    expect(canClose({ ...base, closing: true })).toBe(false);
    expect(canClose({ ...base, readiness: null })).toBe(false);
    expect(canClose({ ...base, readiness: readiness({ openAsks: 'x' }) })).toBe(false);
    expect(canClose({ ...base, typed: 'f' })).toBe(false);
  });
  it('warnings never block', () => {
    expect(canClose({ readiness: readiness({}, ['P-3 queued']), checking: false, closing: false, typed: 'F', name: 'F' })).toBe(true);
  });
  it('strips the Electron remote-method wrapper from a refusal', () => {
    expect(refusalText(new Error("Error invoking remote method 'factory:delete': Error: Live member session(s): W divide")))
      .toBe('Live member session(s): W divide');
  });
});

describe('rechecker', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces bursts into one request and keeps only the latest response', async () => {
    const resolvers: ((r: CloseReadiness) => void)[] = [];
    const fetch = vi.fn(() => new Promise<CloseReadiness>(resolve => { resolvers.push(resolve); }));
    const results: CloseReadiness[] = [];
    const states: boolean[] = [];
    const r = createRechecker(fetch, res => { if ('readiness' in res) results.push(res.readiness); }, c => states.push(c), 500);

    r.now();
    r.schedule(); r.schedule(); r.schedule();
    vi.advanceTimersByTime(500);
    expect(fetch).toHaveBeenCalledTimes(2);
    resolvers[1](readiness());
    resolvers[0](readiness({ openAsks: 'stale' }));
    await Promise.resolve(); await Promise.resolve();
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(true);
    expect(states.at(-1)).toBe(false);
  });
});

describe('FactoryCloseDialog', () => {
  let wrapper: VueWrapper | undefined;
  afterEach(() => { wrapper?.unmount(); wrapper = undefined; document.body.innerHTML = ''; vi.clearAllMocks(); });

  async function open(check: CloseReadiness) {
    mocks.factoryCloseCheck.mockResolvedValue(check);
    wrapper = mount(FactoryCloseDialog, {
      props: { visible: true, factory: { id: 'f1', name: 'Toycalc UAT4' } },
      attachTo: document.body,
    });
    await flushPromises();
  }
  const closeButton = () => document.querySelector<HTMLButtonElement>('[data-action="close-factory"]')!;
  const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Factory name"]')!;

  it('shows each failing reason and keeps Close disabled', async () => {
    await open(readiness({ liveMembers: 'Live member session(s): SM calc-ops, W divide', activePlans: 'P-0002 (coding)' }, ['P-0003 queued']));
    expect(mocks.factoryCloseCheck).toHaveBeenCalledWith('f1', undefined);
    const fails = [...document.querySelectorAll('.factory-close__check--fail')].map(el => el.textContent);
    expect(fails).toHaveLength(2);
    expect(fails[0]).toContain('SM calc-ops, W divide');
    expect(fails[1]).toContain('P-0002 (coding)');
    expect(document.querySelector('.factory-close__note')?.textContent).toContain('P-0003 queued');
    expect(closeButton().disabled).toBe(true);
  });

  it('enables Close only once the exact name is typed, and closes', async () => {
    await open(readiness());
    expect(closeButton().disabled).toBe(true);
    input().value = 'toycalc uat4'; input().dispatchEvent(new Event('input'));
    await flushPromises();
    expect(closeButton().disabled).toBe(true);
    input().value = 'Toycalc UAT4'; input().dispatchEvent(new Event('input'));
    await flushPromises();
    expect(closeButton().disabled).toBe(false);

    mocks.factoryDelete.mockResolvedValue({ ok: true, closedSessionIds: ['fm'] });
    closeButton().click();
    await flushPromises();
    expect(mocks.factoryDelete).toHaveBeenCalledWith('f1');
    expect(wrapper!.emitted('closed')).toEqual([['f1']]);
    expect(wrapper!.emitted('update:visible')).toEqual([[false]]);
  });

  it('shows a refusal inline and re-checks', async () => {
    await open(readiness());
    input().value = 'Toycalc UAT4'; input().dispatchEvent(new Event('input'));
    await flushPromises();
    mocks.factoryDelete.mockRejectedValue(new Error("Error invoking remote method 'factory:delete': Error: Open question(s) from: W divide"));
    closeButton().click();
    await flushPromises();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Open question(s) from: W divide');
    expect(mocks.factoryCloseCheck).toHaveBeenCalledTimes(2);
    expect(wrapper!.emitted('closed')).toBeUndefined();
  });

  it('starts on Cancel, skips a disabled Close, and B closes', async () => {
    await open(readiness({ openAsks: 'x' }));
    const vm = wrapper!.vm as unknown as { handleButton: (b: string) => boolean; stop: string };
    expect(vm.stop).toBe('cancel');
    vm.handleButton('DPadRight');
    expect(vm.stop).toBe('discard');
    vm.handleButton('B');
    expect(wrapper!.emitted('update:visible')).toEqual([[false]]);
  });

  it('force close ignores failing checks and the name, passing the discard choice', async () => {
    mocks.factoryForceClose.mockResolvedValue({ ok: true, closedSessionIds: ['s1'], resetPlans: ['P-1'], leftBehind: [] });
    await open(readiness({ liveMembers: 'W', activePlans: 'P-1 (review)' }));
    const vm = wrapper!.vm as unknown as { handleButton: (b: string) => boolean; stop: string };
    vm.handleButton('DPadRight');
    vm.handleButton('A'); // tick discard
    vm.handleButton('DPadRight');
    expect(vm.stop).toBe('force');
    vm.handleButton('A');
    await flushPromises();
    expect(mocks.factoryForceClose).toHaveBeenCalledWith('f1', true);
    expect(wrapper!.emitted('closed')).toEqual([['f1']]);
  });

  it('sequence mode: scoped check, sequence wording, confirms by the sequence title and removes it', async () => {
    mocks.factoryCloseCheck.mockResolvedValue(readiness());
    wrapper = mount(FactoryCloseDialog, { props: { visible: true, factory: { id: 'f1', name: 'F' }, sequence: { id: 's1', title: 'Calc' } }, attachTo: document.body });
    await flushPromises();
    expect(mocks.factoryCloseCheck).toHaveBeenCalledWith('f1', 's1');
    expect(document.querySelector('.modal-title')?.textContent).toBe('Remove sequence Calc from F?');
    const scope = document.querySelector('.factory-close__scope')?.textContent ?? '';
    expect(scope).toContain('its SM, any S-branch it still has, its link to the factory.');
    expect(scope).toContain('its plans, the sequence, the factory.');
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Sequence title"]')!;
    field.value = 'F'; field.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(closeButton().disabled).toBe(true);
    field.value = 'Calc'; field.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(closeButton().textContent).toContain('Remove sequence');
    mocks.factoryRemoveSequence.mockResolvedValue({ ok: true, factoryId: 'f1', sequenceId: 's1', closedSessionIds: ['sm'], leftBehind: [], notes: [] });
    closeButton().click();
    await flushPromises();
    expect(mocks.factoryRemoveSequence).toHaveBeenCalledWith('f1', 's1');
    expect(mocks.factoryDelete).not.toHaveBeenCalled();
    expect(wrapper!.emitted('removed')).toEqual([['s1']]);
  });
});
