/**
 * FleetConfigPanel component tests (P-0658) — mirrors McpTab's panel: an
 * enabled checkbox, host + port inputs, and a status line. Emits `update` with a
 * partial on each change; port is normalised; status reflects off vs running.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import FleetConfigPanel from '../../../renderer/components/settings/pages/FleetConfigPanel.vue';

type Status = { enabled: boolean; running: boolean; error: string | null; addresses: string[]; allInterfaces: boolean };

function mountPanel(
  over: Partial<{ enabled: boolean; host: string; port: number }> = {},
  status?: Status,
) {
  const config = { enabled: false, host: '0.0.0.0', port: 47474, ...over };
  return mount(FleetConfigPanel, {
    props: {
      config,
      isAdmin: true,
      // Default to a healthy running stack so tests that only care about config
      // do not have to describe status.
      status: status ?? {
        enabled: config.enabled, running: config.enabled, error: null,
        addresses: [], allInterfaces: true,
      },
    },
  });
}

describe('FleetConfigPanel.vue', () => {
  it('emits { port } on port change, normalising an out-of-range value to the default', async () => {
    const w = mountPanel();
    const port = w.find('input[type="number"]');
    await port.setValue('99999');
    await port.trigger('change');
    expect(w.emitted('update')).toContainEqual([{ port: 47474 }]);
  });

  it('surfaces a start failure instead of claiming to be running', () => {
    // The real bug: mDNS threw at startup, the UI said nothing, and the user had
    // no way to tell a dead stack from a quiet network.
    const w = mountPanel(
      { enabled: true, host: '0.0.0.0', port: 47474 },
      { enabled: true, running: false, error: 'Dynamic require of "bonjour-service" is not supported', addresses: [], allInterfaces: true },
    );
    expect(w.find('.fcp-status-value').text()).toMatch(/failed/i);
    expect(w.text()).toContain('bonjour-service');
  });

  it('status follows props.config (server-confirmed), NOT the local form — ticking the box does not flip status until props update', async () => {
    // props.config still disabled; user ticks the checkbox (optimistic local edit).
    const w = mountPanel({ enabled: false, host: '0.0.0.0', port: 47474 });
    await w.find('input[type="checkbox"]').setValue(true);

    // The update event fired, but the round-trip has not confirmed yet, so status
    // must STILL read Off (derived from props.config, not localEnabled).
    expect(w.emitted('update')).toContainEqual([{ enabled: true }]);
    expect(w.find('.fcp-status-value').text()).toMatch(/off/i);

    // Once the parent persists + re-fetches and passes the confirmed config down,
    // the status flips to Running.
    await w.setProps({
      config: { enabled: true, host: '0.0.0.0', port: 47474 },
      status: { enabled: true, running: true, error: null, addresses: [], allInterfaces: true },
    });
    expect(w.find('.fcp-status-value').text()).toMatch(/running/i);
  });

  it('disables fleet configuration and address copying for non-admins with a hint', () => {
    const config = { enabled: true, host: '0.0.0.0', port: 47474 };
    const w = mount(FleetConfigPanel, {
      props: {
        config,
        isAdmin: false,
        status: { enabled: true, running: true, error: null, addresses: ['10.0.0.1:47474'], allInterfaces: true },
      },
    });
    expect(w.find('input[type="checkbox"]').element).toHaveProperty('disabled', true);
    expect(w.find('input[type="number"]').element).toHaveProperty('disabled', true);
    expect(w.find('.fcp-address').element).toHaveProperty('disabled', true);
    expect(w.text()).toContain('Admin only');
  });
});
