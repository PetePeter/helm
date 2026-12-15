/**
 * The glue that ties the quota ledger to live config and live transcripts. It
 * lives apart from the composition root so the real classes can be exercised
 * against a real ConfigLoader, without standing up a whole profile runtime.
 */
import type { ConfigLoader } from '../config/loader.js';
import type { SessionInfo } from '../types/session.js';
import { resolveConfiguredSpawnEnv } from './configured-session-spawn.js';
import { inferCliProvider, type CliProviderHint } from './hooks/hook-providers.js';
import type { QuotaAccountRef } from './quota-ledger.js';
import { quotaScope } from './quota-scope.js';
import { readCodexTranscriptQuota } from './quota-usage.js';
import type { SessionQuotaUsageTracker } from './session-quota-usage-tracker.js';

/**
 * Which subscription account a CLI type bills to, from the env it is spawned
 * with. Only Claude and Codex have subscription quota; API tools, ComfyUI
 * tools, API-key/gateway Claude and every other provider have none.
 */
export function createQuotaAccountResolver(
  userProfileId: string,
  configLoader: ConfigLoader,
): (cliType: string) => QuotaAccountRef | null {
  return (cliType) => {
    const cli = configLoader.getCliTypeEntry(cliType);
    if (!cli || cli.api || cli.comfyUi) return null;
    const provider = inferCliProvider(cli);
    if (provider !== 'claude' && provider !== 'codex') return null;
    const scope = quotaScope(userProfileId, provider, {
      ...(process.env as Record<string, string | undefined>),
      ...(resolveConfiguredSpawnEnv(configLoader, cliType) ?? {}),
    });
    return scope ? { scope, provider } : null;
  };
}

/**
 * Codex has no statusline; its subscription windows ride the same rollout
 * transcript the context read uses, so both refresh together. Every refresh
 * re-reads the last token_count line, which the ledger recognises as a repeat.
 */
export function reportCodexTranscriptQuota(
  session: Pick<SessionInfo, 'id' | 'remote' | 'cliTranscriptPath'>,
  cli: CliProviderHint | null | undefined,
  tracker: Pick<SessionQuotaUsageTracker, 'report'>,
): void {
  if (session.remote || !cli || inferCliProvider(cli) !== 'codex') return;
  const quota = readCodexTranscriptQuota(session.cliTranscriptPath);
  if (quota !== undefined) tracker.report(session.id, quota);
}
