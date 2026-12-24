import { describe, expect, it } from 'vitest';
import { appendContextSample } from '../../src/session/context-usage-history.js';

describe('appendContextSample', () => {
  // Regression: statusline and transcript readings carry their own measured-at,
  // so a stale reading could land last and the graph drew backwards in time.
  it('ignores a reading older than the newest one', () => {
    const history = appendContextSample([{ at: 10, tokens: 500 }], { at: 5, tokens: 400 });
    expect(history).toEqual([{ at: 10, tokens: 500 }]);
  });
});
