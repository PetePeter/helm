import { beforeEach, describe, expect, it } from 'vitest';
import { gatePadForMain, mainOwnsPad, setPadFocusedGridId } from '../../renderer/grid/pad-focus';

describe('the main window\'s pad gate', () => {
  beforeEach(() => setPadFocusedGridId(null));

  it('drops presses while a grid window has focus and resumes the moment focus leaves it', () => {
    const seen: string[] = [];
    const gated = gatePadForMain(button => seen.push(button));

    setPadFocusedGridId(3);
    gated('A');
    gated('DPadDown');
    expect(mainOwnsPad()).toBe(false);

    setPadFocusedGridId(null);
    gated('B');
    expect(seen).toEqual(['B']);
  });
});
