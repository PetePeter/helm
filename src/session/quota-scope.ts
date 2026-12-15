import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isClaudeSubscriptionQuotaEnvironment, type QuotaProvider } from './quota-usage.js';

const DEFAULT_HOME_DIR: Record<QuotaProvider, string> = { claude: '.claude', codex: '.codex' };

/**
 * One account has one config home however it is spelled: unset, blank, the
 * default path written out, or with a trailing separator all name the same
 * subscription. The default collapses to '' so the key of an unconfigured
 * home never changed; a relative path stays as written (the CLI resolves it
 * against its own cwd, which is not knowable here).
 */
function canonicalConfigHome(raw: string | undefined, provider: QuotaProvider, homeDir: string): string {
  const value = raw?.trim();
  if (!value) return '';
  if (!isAbsolute(value)) return value;
  const resolved = resolve(value);
  const defaultHome = join(homeDir, DEFAULT_HOME_DIR[provider]);
  const same = process.platform === 'win32'
    ? resolved.toLowerCase() === defaultHome.toLowerCase()
    : resolved === defaultHome;
  return same ? '' : resolved;
}

/**
 * One opaque key per profile + provider + config home: sessions in a scope
 * share one subscription account, and the key is what the quota ledger saves
 * readings under. null = no subscription quota to show.
 */
export function quotaScope(
  userProfileId: string,
  provider: string | undefined,
  env: Record<string, string | undefined>,
  homeDir: string = homedir(),
): string | null {
  let home: string;
  if (provider === 'claude') {
    if (!isClaudeSubscriptionQuotaEnvironment(env)) return null;
    home = canonicalConfigHome(env.CLAUDE_CONFIG_DIR, 'claude', homeDir);
  } else if (provider === 'codex') {
    home = canonicalConfigHome(env.CODEX_HOME, 'codex', homeDir);
  } else {
    return null;
  }
  return createHash('sha256').update(`${userProfileId}\0${provider}\0${home}`).digest('hex');
}
