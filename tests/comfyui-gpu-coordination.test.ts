import { describe, expect, it } from 'vitest';
import { parseLoadedModelsOutput } from '../src/session/comfyui/gpu-coordination.js';

describe('ComfyUI GPU coordination', () => {
  it('rejects malformed LM Studio model output', () => {
    expect(() => parseLoadedModelsOutput('{')).toThrow();
  });
});
