/**
 * Pure filename helpers for materialising an artifact version to a temp file.
 * No mocks — these functions touch nothing but strings.
 */
import { describe, it, expect } from 'vitest';
import { sanitizeFilename } from '../src/session/artifact-temp-file.js';

describe('sanitizeFilename', () => {
  it('replaces path separators and reserved characters', () => {
    expect(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j');
  });
});
