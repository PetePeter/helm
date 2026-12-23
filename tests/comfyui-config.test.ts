import { describe, expect, it } from 'vitest';
import {
  applyComfyUiProfile,
  cloneDefaultComfyUiConfig,
  validateComfyUiConfig,
} from '../src/session/comfyui/comfyui-config.js';

describe('ComfyUI configuration', () => {
  it('maps a chat prompt and profile defaults onto a cloned API workflow', () => {
    const profile = cloneDefaultComfyUiConfig().profiles[0];
    const workflow = applyComfyUiProfile(profile, 'a red kite');

    expect(workflow['2'].inputs.text).toBe('a red kite');
    expect(workflow['3'].inputs.width).toBe(512);
    expect(workflow['4'].inputs.steps).toBe(4);
    expect(profile.workflow['2'].inputs.text).toBe('');
  });

  it('rejects endpoints with embedded credentials', () => {
    const config = cloneDefaultComfyUiConfig();
    config.endpoint = 'http://user:secret@localhost:8188';

    expect(() => validateComfyUiConfig(config)).toThrow('without embedded credentials');
  });

  it('rejects mappings that refer to missing graph inputs', () => {
    const config = cloneDefaultComfyUiConfig();
    config.profiles[0].mappings.prompt = { nodeId: '2', input: 'missing' };

    expect(() => validateComfyUiConfig(config)).toThrow('maps prompt to a missing node input');
  });
});
