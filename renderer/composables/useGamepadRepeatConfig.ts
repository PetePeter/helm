import { browserGamepad } from '../gamepad.js';
import { configClient } from '../ipc/clients.js';

/**
 * Apply the user's D-pad and stick repeat settings to this window's poller.
 * Every window that polls the pad (main, each grid) has its own poller, so each
 * loads the same config.
 */
export async function loadRepeatConfig(): Promise<void> {
  try {
    if (!configClient.configGetDpadConfig || !configClient.configGetStickConfig) return;
    const dpadConfig = await configClient.configGetDpadConfig();
    const leftStick = await configClient.configGetStickConfig('left');
    const rightStick = await configClient.configGetStickConfig('right');

    browserGamepad.setRepeatConfig({
      dpad: {
        initialDelay: dpadConfig?.initialDelay ?? 400,
        repeatRate: dpadConfig?.repeatRate ?? 120,
      },
      sticks: {
        left: { deadzone: leftStick?.deadzone ?? 0.25, repeatRate: leftStick?.repeatRate ?? 100 },
        right: { deadzone: rightStick?.deadzone ?? 0.25, repeatRate: rightStick?.repeatRate ?? 150 },
      },
    });
  } catch (error) {
    console.error('[Bootstrap] Failed to load repeat config:', error);
  }
}
