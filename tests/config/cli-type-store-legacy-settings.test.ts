import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { CliTypeStore } from '../../src/config/cli-type-store.js';

let configDir: string | undefined;

afterEach(() => {
  if (configDir) rmSync(configDir, { recursive: true, force: true });
  configDir = undefined;
});

describe('CliTypeStore legacy settings', () => {
  it('drops the retired Mess setting and preserves unrelated unknown fields', () => {
    configDir = mkdtempSync(join(tmpdir(), 'p3001-cli-types-'));
    const cliTypesPath = join(configDir, 'cli-types.yaml');
    writeFileSync(cliTypesPath, YAML.stringify({
      tool: {
        id: 'tool',
        name: 'Tool',
        displayName: 'Tool',
        provider: null,
        initialPrompt: [],
        messReminders: false,
        disabledHookInjections: ['todosPrompt', 'ideasPrompt', 'futureInjection'],
        futureExtension: { retained: true },
      },
    }));

    const store = new CliTypeStore(configDir);
    expect(() => store.load()).not.toThrow();

    const saved = YAML.parse(readFileSync(cliTypesPath, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(saved.tool).not.toHaveProperty('messReminders');
    expect(saved.tool.disabledHookInjections).toEqual(['todosPrompt', 'futureInjection']);
    expect(saved.tool.futureExtension).toEqual({ retained: true });
  });
});
