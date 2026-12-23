import { describe, expect, it } from 'vitest';
import {
  fillTemplate,
  unknownPlaceholders,
} from '../src/config/template-placeholders.js';
import { parseSequence } from '../src/input/sequence-parser.js';

describe('fillTemplate', () => {
  it('fills every known {name}, leaves unknown and escaped braces alone', () => {
    expect(fillTemplate('a {x} {y} {{x}} {z}', { x: '1', y: '2' })).toBe('a 1 2 {{x}} {z}');
  });

  it('never fills a $name that is not a legacy action placeholder', () => {
    expect(fillTemplate('cmd $cliSessionName', { cliSessionName: 'abc' })).toBe('cmd $cliSessionName');
  });
});

describe('unknownPlaceholders', () => {
  it('flags a typo in a command field', () => {
    expect(unknownPlaceholders('resumeCommand', 'claude --resume={cliThreadID}')).toEqual(['cliThreadID']);
    expect(unknownPlaceholders('resumeCommand', 'claude --resume={cliThreadId}')).toEqual([]);
  });
});

describe('fillTemplate into a SEQUENCE: a value is text, never keys', () => {
  const keysIn = (sequence: string) => parseSequence(sequence).filter(action => action.type !== 'text').map(action => action.type);

  it('turns a value that holds {Enter}, {Ctrl+C} or {Wait 500} into the text it spells, through the real sequence parser', () => {
    const template = '/export {path}{Enter}';
    for (const hostile of ['C:\\x{Enter}{Enter}', '{Ctrl+C}', 'a{Wait 500}b', '}{Enter}{', '{{Enter}}']) {
      const unsafe = parseSequence(fillTemplate(template, { path: hostile }));
      const safe = parseSequence(fillTemplate(template, { path: hostile }, { sequence: true }));
      // Only the template's own {Enter} is a key; the value contributes none.
      expect(keysIn(fillTemplate(template, { path: hostile }, { sequence: true })), hostile).toEqual(['key']);
      const typed = safe.filter(action => action.type === 'text').map(action => (action as { value: string }).value).join('');
      expect(typed, hostile).toBe(`/export ${hostile}`);
      void unsafe;
    }
    // The old behaviour, for contrast: the value's keys WERE pressed.
    expect(keysIn(fillTemplate(template, { path: 'a{Enter}b' })).length).toBeGreaterThan(1);
  });

  it('also escapes the legacy $instruction spelling, and leaves a non-sequence template (a command line) unescaped', () => {
    expect(fillTemplate('/compact $instruction', { instruction: '{Enter}' }, { sequence: true })).toBe('/compact {{Enter}}');
    expect(fillTemplate('tool --out {outputFile}', { outputFile: 'C:\\out{1}.txt' })).toBe('tool --out C:\\out{1}.txt');
  });
});
