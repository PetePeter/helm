/**
 * HOOK_PROVIDERS — the canonical, code-owned list of hookable CLIs.
 *
 * Decoupled from cli-types.yaml (where hooks blocks used to live): shipped
 * YAML defaults never reach an existing install, so a machine whose CLI types
 * are custom UUIDs would lose its hook rows entirely. The three user-level
 * config paths and their event spellings are invariant facts about the CLIs —
 * these tests pin them.
 */

import { describe, it, expect } from 'vitest';
import {
  HOOK_PROVIDERS,
  inferCliProvider,
} from '../../../src/session/hooks/hook-providers';

describe('HOOK_PROVIDERS', () => {
  it('pins the event spellings: common core everywhere, StopFailure Claude-only, Copilot camelCase', () => {
    const byProvider = Object.fromEntries(HOOK_PROVIDERS.map((p) => [p.provider, p.events]));
    expect(byProvider.claude).toEqual(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'Stop', 'StopFailure', 'SubagentStart']);
    expect(byProvider.codex).toEqual(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'Stop', 'SubagentStart']);
    expect(byProvider.copilot).toEqual(['sessionStart', 'userPromptSubmitted', 'userPromptTransformed', 'preToolUse', 'postToolUse', 'preCompact', 'agentStop', 'subagentStart']);
    for (const provider of HOOK_PROVIDERS) {
      expect(provider.events).toContain(provider.provider === 'copilot' ? 'postToolUse' : 'PostToolUse');
    }
  });
});

describe('inferCliProvider', () => {
  it('answers null for a shell or anything without a signal', () => {
    expect(inferCliProvider({ name: 'cmd', spawnCommand: 'cmd.exe' })).toBeNull();
    expect(inferCliProvider({})).toBeNull();
  });
});
