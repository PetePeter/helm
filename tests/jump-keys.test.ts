import { describe, it, expect } from 'vitest';
import {
  JUMP_SLOT_COUNT,
  jumpKeyLabel,
  jumpButtonToPosition,
} from '../renderer/utils/jump-keys.js';

describe('jumpButtonToPosition', () => {

  it('returns null for non-digit buttons', () => {
    expect(jumpButtonToPosition('A')).toBeNull();
    expect(jumpButtonToPosition('DPadUp')).toBeNull();
    expect(jumpButtonToPosition('Digit12')).toBeNull();
  });

  it('round-trips with jumpKeyLabel', () => {
    for (let pos = 0; pos < JUMP_SLOT_COUNT; pos++) {
      const label = jumpKeyLabel(pos);
      expect(jumpButtonToPosition(`Digit${label}`)).toBe(pos);
    }
  });
});
