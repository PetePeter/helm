/**
 * Tree picker jump-key unit tests — 36-slot accelerator indexing.
 *
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import {
  treeJumpKeyLabel,
  treeJumpButtonToPosition,
} from '../../renderer/utils/jump-keys.js';

describe('treeJumpKeyLabel', () => {

  it('returns "z" for position 35', () => {
    expect(treeJumpKeyLabel(35)).toBe('z');
  });
});

describe('treeJumpButtonToPosition', () => {

  it('maps KeyZ to 35', () => {
    expect(treeJumpButtonToPosition('KeyZ')).toBe(35);
  });
});
