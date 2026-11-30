import { describe, expect, it } from 'vitest';
import { MQTT_PROMPT_PLACEHOLDERS, promptPlaceholderIssues, renderTriggerPrompt, topicFilterWarning } from '../src/session/mqtt-trigger.js';

describe('MQTT rule editor helpers', () => {
  it('every listed placeholder is one the renderer fills', () => {
    const payload = JSON.stringify({ details: { text: 'Boo' } });
    for (const { name } of MQTT_PROMPT_PLACEHOLDERS) {
      expect(renderTriggerPrompt(`{${name}}`, 't/x', payload)).not.toContain(`{${name}}`);
      expect(promptPlaceholderIssues(`{${name}}`)).toEqual({ carriesData: true, malformed: [] });
    }
  });

  it('flags a prompt that carries no message data', () => {
    expect(promptPlaceholderIssues('An sms was received').carriesData).toBe(false);
  });

  it('flags malformed placeholders that would be sent literally', () => {
    expect(promptPlaceholderIssues('From {payload.} and {payload.contact}')).toEqual({ carriesData: true, malformed: ['{payload.}'] });
  });

  it('warns on a trailing slash, not otherwise', () => {
    expect(topicFilterWarning('timbre/my-phone/sms/received/')).toContain('timbre/my-phone/sms/received');
    expect(topicFilterWarning('timbre/my-phone/sms/received')).toBeNull();
    expect(topicFilterWarning('timbre/#')).toBeNull();
  });
});
