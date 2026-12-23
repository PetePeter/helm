import { describe, expect, it } from 'vitest';
import {
  defaultArtifactListPrefs,
  normalizeArtifactListPrefs,
} from '../renderer/artifacts/artifact-list.js';

describe('normalizeArtifactListPrefs', () => {
  it('repairs garbage from disk and keeps valid fields', () => {
    const prefs = normalizeArtifactListPrefs({ sort: 'bogus', kinds: { MD: 'yes', HTML: 7 }, intents: null });
    expect(prefs.sort).toBe(defaultArtifactListPrefs().sort);
    expect(prefs.kinds.MD).toBe('yes');
    expect(prefs.kinds.HTML).toBe('either');
    expect(prefs.intents).toEqual(defaultArtifactListPrefs().intents);
  });
});
