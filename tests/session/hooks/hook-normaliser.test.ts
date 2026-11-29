/**
 * HookNormaliser — per-CLI payload field names collapsed into one HookEvent.
 *
 * Real payload fixtures shaped exactly as each CLI's docs describe its stdin
 * JSON. The event NAME arrives from the hook command args (Helm wrote it into
 * the config), not from the payload, so these fixtures exercise field
 * extraction and event aliasing, never name guessing.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  encodeDenyResponse,
  normaliseHookEvent,
  type HookInboundBody,
} from '../../../src/session/hooks/hook-normaliser';

const NOW = 1_789_000_000_000;

function normalise(input: HookInboundBody) {
  return normaliseHookEvent(input, () => NOW);
}

describe('normaliseHookEvent', () => {
  it('maps a Claude UserPromptSubmit payload to the common shape', () => {
    const event = normalise({
      cli: 'claude',
      event: 'UserPromptSubmit',
      payload: {
        session_id: 'claude-sess-1',
        transcript_path: '/home/u/.claude/projects/x/transcript.jsonl',
        cwd: '/repo',
        permission_mode: 'default',
        hook_event_name: 'UserPromptSubmit',
        prompt: 'fix the tests',
      },
    });

    expect(event).toMatchObject({
      cli: 'claude',
      event: 'UserPromptSubmit',
      cliSessionId: 'claude-sess-1',
      cwd: '/repo',
      prompt: 'fix the tests',
      receivedAt: NOW,
    });
  });

  it('keeps a Claude SubagentStart agent type and id', () => {
    const event = normalise({
      cli: 'claude',
      event: 'SubagentStart',
      payload: { session_id: 'c1', hook_event_name: 'SubagentStart', agent_id: 'agent-9', agent_type: 'Explore' },
    });
    expect(event).toMatchObject({ event: 'SubagentStart', agentId: 'agent-9', agentType: 'Explore' });
  });

  it('maps a Codex PreToolUse payload to the common shape', () => {
    const event = normalise({
      cli: 'codex',
      event: 'PreToolUse',
      payload: {
        session_id: 'codex-sess-1',
        transcript_path: '/home/u/.codex/sessions/1.jsonl',
        cwd: '/repo',
        hook_event_name: 'PreToolUse',
        tool_name: 'shell',
        tool_input: { command: 'npm test' },
        model: 'gpt-5',
        permission_mode: 'workspace-write',
        turn_id: 'turn-7',
      },
    });

    expect(event).toMatchObject({
      cli: 'codex',
      event: 'PreToolUse',
      cliSessionId: 'codex-sess-1',
      cwd: '/repo',
      toolName: 'shell',
      receivedAt: NOW,
    });
  });

  it('maps a Copilot camelCase payload and aliases agentStop to Stop', () => {
    const event = normalise({
      cli: 'copilot',
      event: 'agentStop',
      payload: {
        sessionId: 'copilot-sess-1',
        cwd: 'X:\\repo',
      },
    });

    expect(event).toMatchObject({
      cli: 'copilot',
      event: 'Stop',
      cliSessionId: 'copilot-sess-1',
      cwd: 'X:\\repo',
      receivedAt: NOW,
    });
  });

  it('aliases Copilot camelCase event names to the canonical PascalCase set', () => {
    const pairs: Array<[string, string]> = [
      ['sessionStart', 'SessionStart'],
      ['userPromptSubmitted', 'UserPromptSubmit'],
      ['userPromptTransformed', 'UserPromptTransformed'],
      ['preToolUse', 'PreToolUse'],
      ['postToolUse', 'PostToolUse'],
      ['preCompact', 'PreCompact'],
    ];
    for (const [native, canonical] of pairs) {
      expect(normalise({ cli: 'copilot', event: native, payload: {} })?.event).toBe(canonical);
    }
  });

  it('reads Copilot toolArgs as the tool input, object or JSON string', () => {
    expect(normalise({ cli: 'copilot', event: 'preToolUse', payload: { toolName: 'task', toolArgs: { prompt: 'a' } } })?.toolInput)
      .toEqual({ prompt: 'a' });
    expect(normalise({ cli: 'copilot', event: 'preToolUse', payload: { toolName: 'task', toolArgs: '{"prompt":"b"}' } })?.toolInput)
      .toEqual({ prompt: 'b' });
    expect(normalise({ cli: 'copilot', event: 'preToolUse', payload: { toolArgs: 'not json' } })?.toolInput).toBeUndefined();
  });

  it("takes Copilot subagentStart's agentName as the agent type", () => {
    expect(normalise({ cli: 'copilot', event: 'subagentStart', payload: { agentName: 'explore' } })?.agentType).toBe('explore');
  });

  it('captures Copilot original and model-facing prompt text for userPromptTransformed', () => {
    expect(normalise({
      cli: 'copilot',
      event: 'userPromptTransformed',
      payload: { prompt: 'original prompt', transformedPrompt: 'model prompt' },
    })).toMatchObject({
      event: 'UserPromptTransformed',
      prompt: 'original prompt',
      transformedPrompt: 'model prompt',
    });
  });

  it('does not accept Copilot-specific transformed prompts from other providers', () => {
    expect(normalise({ cli: 'claude', event: 'UserPromptTransformed', payload: {} })).toBeNull();
  });

  it('returns null for an event no CLI in the common core knows', () => {
    expect(normalise({ cli: 'claude', event: 'ConfigChange', payload: {} })).toBeNull();
    expect(normalise({ cli: 'copilot', event: 'errorOccurred', payload: {} })).toBeNull();
  });

  it('keeps the raw payload for logging', () => {
    const payload = { session_id: 's', hook_event_name: 'Stop' };
    expect(normalise({ cli: 'claude', event: 'Stop', payload })?.raw).toEqual(payload);
  });

  it('extracts tool_input from either snake_case or camelCase payloads', () => {
    expect(
      normalise({ cli: 'claude', event: 'PreToolUse', payload: { tool_input: { file_path: '/repo/a.ts' } } })
        ?.toolInput,
    ).toEqual({ file_path: '/repo/a.ts' });
    expect(
      normalise({ cli: 'copilot', event: 'preToolUse', payload: { toolInput: { command: 'ls' } } })?.toolInput,
    ).toEqual({ command: 'ls' });
  });

  it('omits toolInput when the payload carries none', () => {
    expect(normalise({ cli: 'claude', event: 'PreToolUse', payload: {} })?.toolInput).toBeUndefined();
    expect(
      normalise({ cli: 'claude', event: 'PreToolUse', payload: { tool_input: 'not-an-object' } })?.toolInput,
    ).toBeUndefined();
  });

  it('normalises PostToolUse results and SessionStart sources across provider spellings', () => {
    expect(normalise({
      cli: 'claude',
      event: 'PostToolUse',
      payload: { tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' }, tool_response: 'source text' },
    })).toMatchObject({
      event: 'PostToolUse',
      toolName: 'Read',
      toolInput: { file_path: '/repo/a.ts' },
      toolResponse: 'source text',
    });
    expect(normalise({
      cli: 'copilot',
      event: 'postToolUse',
      payload: { toolName: 'search', toolInput: { query: 'baud' }, toolResult: { matches: 2 } },
    })).toMatchObject({
      event: 'PostToolUse',
      toolName: 'search',
      toolInput: { query: 'baud' },
      toolResponse: { matches: 2 },
    });
    expect(normalise({ cli: 'codex', event: 'SessionStart', payload: { source: 'compact' } })?.source).toBe('compact');
  });

  it('normalises the Claude-only StopFailure event — the reported stall', () => {
    const event = normalise({
      cli: 'claude',
      event: 'StopFailure',
      payload: {
        session_id: 'claude-sess-1',
        cwd: '/repo',
        hook_event_name: 'StopFailure',
        error: 'API Error: usage limit reached',
      },
    });

    expect(event).toMatchObject({
      cli: 'claude',
      event: 'StopFailure',
      cliSessionId: 'claude-sess-1',
      receivedAt: NOW,
    });
    // Only Claude reports it; the other providers never spell this event.
    expect(normalise({ cli: 'codex', event: 'StopFailure', payload: {} })).toBeNull();
    expect(normalise({ cli: 'copilot', event: 'StopFailure', payload: {} })).toBeNull();
  });

  it('extracts the PreCompact trigger — auto (context filled) vs manual (/compact)', () => {
    expect(
      normalise({ cli: 'claude', event: 'PreCompact', payload: { trigger: 'auto' } })?.trigger,
    ).toBe('auto');
    expect(
      normalise({ cli: 'codex', event: 'PreCompact', payload: { trigger: 'manual' } })?.trigger,
    ).toBe('manual');
    expect(normalise({ cli: 'claude', event: 'PreCompact', payload: {} })?.trigger).toBeUndefined();
  });

  it('extracts transcript_path — Claude and Codex carry it, Copilot derives it from its session id', () => {
    expect(
      normalise({
        cli: 'claude',
        event: 'PreCompact',
        payload: { transcript_path: '/home/u/.claude/projects/x/transcript.jsonl' },
      })?.transcriptPath,
    ).toBe('/home/u/.claude/projects/x/transcript.jsonl');
    expect(
      normalise({
        cli: 'codex',
        event: 'PreCompact',
        payload: { transcriptPath: '/home/u/.codex/x/transcript.jsonl' },
      })?.transcriptPath,
    ).toBe('/home/u/.codex/x/transcript.jsonl');
    // Copilot sends no path, but its log lives at a fixed spot keyed by its session id.
    expect(
      normalise({ cli: 'copilot', event: 'agentStop', payload: { sessionId: 'cp-1' } })?.transcriptPath,
    ).toBe(join(homedir(), '.copilot', 'session-state', 'cp-1', 'events.jsonl'));
    expect(normalise({ cli: 'copilot', event: 'PreCompact', payload: {} })?.transcriptPath).toBeUndefined();
  });
});

describe('encodeDenyResponse — one decision, three wire shapes', () => {
  // Each fixture is the exact deny shape that CLI's docs specify for a
  // PreToolUse hook reply. The reason text is the same everywhere; only the
  // envelope differs.
  it('wraps the deny in hookSpecificOutput for Claude', () => {
    const event = normalise({ cli: 'claude', event: 'PreToolUse', payload: {} });
    expect(encodeDenyResponse(event!, 'use chat_send')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'use chat_send',
      },
    });
  });

  it('returns the flat permissionDecision shape for Copilot', () => {
    const event = normalise({ cli: 'copilot', event: 'preToolUse', payload: {} });
    expect(encodeDenyResponse(event!, 'use chat_send')).toEqual({
      permissionDecision: 'deny',
      permissionDecisionReason: 'use chat_send',
    });
  });

  it('returns the PreToolUse block form for Codex', () => {
    const event = normalise({ cli: 'codex', event: 'PreToolUse', payload: {} });
    expect(encodeDenyResponse(event!, 'use chat_send')).toEqual({
      decision: 'block',
      reason: 'use chat_send',
    });
  });
});
