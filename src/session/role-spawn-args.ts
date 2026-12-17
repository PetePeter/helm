/**
 * The command-line arguments a factory role adds to its CLI. Hooks are a role's only limit (the
 * user's call: codex's sandbox blocked ssh and the network, and a per-session permissions file only
 * duplicated what the hook policy enforces), so all a role needs here is to run unattended.
 */
import type { RoleDefinition } from '../types/factory.js';
import type { HookProvider } from './hooks/hook-normaliser.js';
import { ADHOC_ROLE_ID } from './role-manager.js';

/**
 * Extra arguments for a session of `provider` working as `role`. Nobody answers a prompt in a factory
 * session, so codex runs with approvals off and no sandbox; under "never" it refuses MCP calls that
 * need approval, so Helm's own tools are pre-approved (without them a role cannot report, spawn or
 * merge). Config overrides (-c), not flags: they never clash with a flag already in the CLI type's
 * command (--dangerously-bypass-approvals-and-sandbox refuses -a), and they repeat safely.
 * No --add-dir: `codex resume <id>` refuses it outright. Other providers need nothing.
 */
export function roleSpawnArgs(role: RoleDefinition, provider: HookProvider | null): string {
  if (role.id === ADHOC_ROLE_ID || provider !== 'codex') return '';
  return CODEX_ROLE_ARGS;
}

export const CODEX_ROLE_ARGS = '-c sandbox_mode="danger-full-access" -c approval_policy="never" -c mcp_servers.helm.default_tools_approval_mode="approve"';

/** Split an argument string on whitespace, honouring "double" and 'single' quotes, so a path with a space stays one argument. */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started || current) args.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
  }
  if (started || current) args.push(current);
  return args;
}
