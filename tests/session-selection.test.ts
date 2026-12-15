import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { selectionRange } from '../renderer/utils/selection-range';
import { useSessionSelectionStore } from '../renderer/stores/session-selection';

const rows = ['a', 'b', 'c', 'd', 'e'];

describe('selectionRange', () => {
  it('covers every row between the anchor and the target, either way round', () => {
    expect(selectionRange(rows, 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(selectionRange(rows, 'd', 'b')).toEqual(['b', 'c', 'd']);
  });

  it('is just the clicked row with no anchor, or an anchor that is gone', () => {
    expect(selectionRange(rows, null, 'c')).toEqual(['c']);
    expect(selectionRange(rows, 'zzz', 'c')).toEqual(['c']);
  });

  it('selects nothing for a row that is not in the list', () => {
    expect(selectionRange(rows, 'a', 'nope')).toEqual([]);
  });
});

describe('session selection store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('enters select mode on the first tick and leaves it when cleared', () => {
    const sel = useSessionSelectionStore();
    expect(sel.selecting).toBe(false);
    sel.toggle('b');
    expect(sel.selecting).toBe(true);
    sel.toggle('b');
    expect(sel.selecting).toBe(false);
  });

  it('Ctrl+click toggles one row and makes it the anchor; Shift+click extends from it', () => {
    const sel = useSessionSelectionStore();
    sel.toggle('b');
    sel.extendTo('d', rows);
    expect(sel.ordered(rows)).toEqual(['b', 'c', 'd']);
  });

  it('keeps earlier ticks when a range is added', () => {
    const sel = useSessionSelectionStore();
    sel.toggle('a');
    sel.toggle('c');
    sel.extendTo('e', rows);
    expect(sel.ordered(rows)).toEqual(['a', 'c', 'd', 'e']);
  });

  it('opens tiles in list order whatever order they were ticked in', () => {
    const sel = useSessionSelectionStore();
    sel.toggle('d');
    sel.toggle('a');
    expect(sel.ordered(rows)).toEqual(['a', 'd']);
  });

  it('forgets closed sessions so a stale id never reaches the grid', () => {
    const sel = useSessionSelectionStore();
    sel.toggle('a');
    sel.toggle('b');
    sel.prune(new Set(['a', 'c']));
    expect(sel.ordered(rows)).toEqual(['a']);
  });

  it('clear empties the selection and the anchor', () => {
    const sel = useSessionSelectionStore();
    sel.toggle('b');
    sel.clear();
    sel.extendTo('c', rows);
    expect(sel.ordered(rows)).toEqual(['c']);
  });
});
