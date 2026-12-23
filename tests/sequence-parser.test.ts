// @vitest-environment jsdom

import { describe, it, expect } from 'vitest';
import { parseSequence } from '../src/input/sequence-parser';

describe('parseSequence', () => {

  describe('special keys', () => {

    it('parses special keys case-insensitively', () => {
      expect(parseSequence('{enter}')).toEqual([{ type: 'key', key: 'Enter' }]);
      expect(parseSequence('{ESCAPE}')).toEqual([{ type: 'key', key: 'Escape' }]);
      expect(parseSequence('{arrowleft}')).toEqual([{ type: 'key', key: 'ArrowLeft' }]);
      expect(parseSequence('{f5}')).toEqual([{ type: 'key', key: 'F5' }]);
    });
  });

  describe('combos', () => {

    it('parses combos case-insensitively and canonicalizes known keys', () => {
      expect(parseSequence('{ctrl+s}')).toEqual([{ type: 'combo', keys: ['Ctrl', 'S'] }]);
      expect(parseSequence('{aLt+f4}')).toEqual([{ type: 'combo', keys: ['Alt', 'F4'] }]);
    });
  });

  describe('modifier holds', () => {

    it('is case-insensitive for Down/Up keywords', () => {
      expect(parseSequence('{Alt down}')).toEqual([{ type: 'modDown', key: 'Alt' }]);
      expect(parseSequence('{Alt UP}')).toEqual([{ type: 'modUp', key: 'Alt' }]);
    });
  });

  describe('wait', () => {

    it('caps wait at 30 seconds', () => {
      expect(parseSequence('{Wait 999999}')).toEqual([{ type: 'wait', ms: 30000 }]);
    });
  });

  describe('literal braces', () => {

    it('handles {{ and }} inside text', () => {
      expect(parseSequence('a{{b}}c')).toEqual([{ type: 'text', value: 'a{b}c' }]);
    });
  });

  describe('mixed sequences', () => {

    it('parses {Ctrl+L}/clear{Enter} as combo + text + key', () => {
      expect(parseSequence('{Ctrl+L}/clear{Enter}')).toEqual([
        { type: 'combo', keys: ['Ctrl', 'L'] },
        { type: 'text', value: '/clear' },
        { type: 'key', key: 'Enter' },
      ]);
    });
  });

  describe('edge cases', () => {
    it('treats unclosed brace as literal text', () => {
      expect(parseSequence('hello{world')).toEqual([{ type: 'text', value: 'hello{world' }]);
    });

    it('passes through unknown keys as-is', () => {
      expect(parseSequence('{FooBar}')).toEqual([{ type: 'key', key: 'FooBar' }]);
    });
  });
});
