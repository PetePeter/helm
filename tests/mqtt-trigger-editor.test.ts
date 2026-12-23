import { describe, expect, it } from 'vitest';
import { MQTT_PROMPT_PLACEHOLDERS, promptPlaceholderIssues, renderTriggerPrompt } from '../src/session/mqtt-trigger.js';

describe('MQTT rule editor helpers', () => {
  it('every listed placeholder is one the renderer fills', () => {
    const payload = JSON.stringify({ details: { text: 'Boo' } });
    for (const { name } of MQTT_PROMPT_PLACEHOLDERS) {
      expect(renderTriggerPrompt(`{${name}}`, 't/x', payload)).not.toContain(`{${name}}`);
      expect(promptPlaceholderIssues(`{${name}}`)).toEqual({ carriesData: true, malformed: [] });
    }
  });
});
