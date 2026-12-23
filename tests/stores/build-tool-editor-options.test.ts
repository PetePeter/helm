import { describe, it, expect } from 'vitest';
import { buildToolEditorOptions } from '../../renderer/stores/modal-bridge.js';

describe('buildToolEditorOptions — API tool block', () => {
  it('sends api: null for a CLI type so a stored block is cleared', () => {
    expect(buildToolEditorOptions({ env: [] }).api).toBeNull();
  });

  it('trims, drops blank optionals, de-duplicates ticks and omits a non-positive round cap', () => {
    const result = buildToolEditorOptions({
      env: [],
      api: {
        baseUrl: ' http://127.0.0.1:8080/v1 ',
        model: ' minicpm ',
        apiKeyEnv: '  ',
        allowedTools: ['Read', 'Read', '', 'chat_send'],
        systemPrompt: '',
        maxToolRounds: 0,
        slots: 0,
      },
    });
    expect(result.api).toEqual({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'minicpm',
      allowedTools: ['Read', 'chat_send'],
    });
  });
});
