import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useSessionSelectionStore } from '../renderer/stores/session-selection';

const rows = ['a', 'b', 'c', 'd', 'e'];

describe('session selection store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('Ctrl+click toggles one row and makes it the anchor; Shift+click extends from it', () => {
    const sel = useSessionSelectionStore();
    sel.toggle('b');
    sel.extendTo('d', rows);
    expect(sel.ordered(rows)).toEqual(['b', 'c', 'd']);
  });

  it('forgets closed sessions so a stale id never reaches the grid', () => {
    const sel = useSessionSelectionStore();
    sel.toggle('a');
    sel.toggle('b');
    sel.prune(new Set(['a', 'c']));
    expect(sel.ordered(rows)).toEqual(['a']);
  });
});
