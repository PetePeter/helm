/**
 * Tool definition surface tests (P-0343).
 * Verifies retired append tools are absent from the supported tool surface.
 */
import { describe, it, expect } from 'vitest';
import { MCP_TOOLS } from '../src/mcp/tools/definitions.js';

const names = MCP_TOOLS.map((t) => t.name);

describe('MCP tool definitions (P-0343)', () => {
  it('does not publish retired context node tools', () => {
    for (const name of [
      'context_create', 'context_get', 'context_list', 'context_update', 'context_delete',
      'context_append', 'context_set_position', 'context_bind', 'context_unbind', 'plan_context_list',
    ]) {
      expect(names).not.toContain(name);
    }
  });

  it('sequence_memory_append is absent from tool list', () => {
    expect(names).not.toContain('sequence_memory_append');
    for (const tool of MCP_TOOLS.filter(t => t.name.startsWith('sequence_'))) {
      expect(tool.inputSchema.properties).not.toHaveProperty('sharedMemory');
    }
  });

  it('documents checking a new session after spawn', () => {
    const def = MCP_TOOLS.find((tool) => tool.name === 'session_create')!;
    expect(def.description).toContain('about 5 seconds after spawning');
    expect(def.description).toContain('session_read_terminal');
    expect(def.description).toContain('initialPrompt was supplied');
    expect(def.description).toContain('report that instead of sending more work');
    expect(def.description).toContain('Claude Code');
    expect(def.description).toContain('Codex');
    expect(def.description).toContain('Copilot CLI');
  });

  it('documents file ownership and temp-path cleanup for artifact MCP tools', () => {
    const create = MCP_TOOLS.find((t) => t.name === 'artifact_create')!;
    const update = MCP_TOOLS.find((t) => t.name === 'artifact_update')!;
    const get = MCP_TOOLS.find((t) => t.name === 'artifact_get')!;
    expect(create.description).toContain('caller owns the source file');
    expect(update.inputSchema.properties).toHaveProperty('filePath');
    expect(get.inputSchema.properties).toHaveProperty('asFile');
    expect(get.description).toContain('caller-owned');
  });

  it('exposes normal/manifesto intent on artifact create/update plus a metadata-only setter', () => {
    const create = MCP_TOOLS.find((t) => t.name === 'artifact_create')!;
    const update = MCP_TOOLS.find((t) => t.name === 'artifact_update')!;
    const set = MCP_TOOLS.find((t) => t.name === 'artifact_set_intent')!;
    expect(create.inputSchema.properties.intent.enum).toEqual(['normal', 'manifesto']);
    expect(update.inputSchema.properties.intent.enum).toEqual(['normal', 'manifesto']);
    expect(set.inputSchema.required).toEqual(['id', 'intent']);
  });

  it('exposes recycle-bin search filters and an expected-name restore guard', () => {
    const search = MCP_TOOLS.find(tool => tool.name === 'recycle_bin_search');
    const restore = MCP_TOOLS.find(tool => tool.name === 'recycle_bin_restore');

    expect(search).toBeDefined();
    expect(search!.inputSchema.properties).toHaveProperty('query');
    expect(search!.inputSchema.properties).toHaveProperty('dirPath');
    expect(search!.inputSchema.properties).toHaveProperty('cliType');
    expect(search!.inputSchema.properties).toHaveProperty('limit');
    expect(restore).toBeDefined();
    expect(restore!.inputSchema.properties).toHaveProperty('id');
    expect(restore!.inputSchema.properties).toHaveProperty('name');
    expect(restore!.inputSchema.required).toEqual(['id']);
  });
});
