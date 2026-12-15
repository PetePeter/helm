import type { SessionInfo } from '../types/session.js';
import {
  describeQuotaUsage,
  isUsableQuotaUsage,
  SESSION_QUOTA_USAGE_MAX_AGE_MS,
  type QuotaProvider,
  type QuotaUsageReading,
  type SessionQuotaUsageSnapshot,
} from './quota-usage.js';
import type { QuotaSnapshotStore, StoredQuotaReading } from './quota-snapshot-persistence.js';

/** The subscription account one CLI type bills to. */
export interface QuotaAccountRef {
  /** Opaque key from quotaScope(); never a path or a name. */
  scope: string;
  provider: QuotaProvider;
}

export interface QuotaAccount {
  scope: string;
  /** Unknown only for an account saved earlier whose CLI types have since been removed. */
  provider?: QuotaProvider;
  /** Every configured CLI type that draws on this account. */
  cliTypes: string[];
  /** null until some CLI has reported for this account. */
  reading: QuotaUsageReading | null;
}

export interface QuotaLedgerOptions {
  /** Where the latest reading per account is kept; omit for memory only. */
  store?: QuotaSnapshotStore;
  /** Every configured CLI type, for the account list. */
  cliTypes: () => readonly string[];
  /** Which account a CLI type bills to; null = no subscription quota (API key, plain shell, ...). */
  accountOf: (cliType: string) => QuotaAccountRef | null;
  now?: () => number;
  maxAgeMs?: number;
}

/** Re-save an unchanged reading this often, so the saved "as of" stays close to the truth. */
const SAVE_REFRESH_MS = 5 * 60_000;
/** Below this the percent has not visibly moved; a statusline repeats it every turn. */
const SAVE_PERCENT_STEP = 1;

/**
 * The one answer to "how much of this subscription is used": the latest
 * reading per account, kept across restarts. A reading is never dropped for
 * being old (get() says `fresh: false` and the caller shows "as of"), only a
 * window past its reset becomes unknown. Readings only move forward in time,
 * so an old transcript line or an empty report can never overwrite a newer one.
 * Consumers (session rows, the spawn cap, the tool settings page) ask here
 * instead of keeping their own copy.
 */
export class QuotaLedger {
  private readonly entries: Map<string, StoredQuotaReading>;
  /** What the last save wrote, to tell a material change from a repeated reading. */
  private readonly saved = new Map<string, StoredQuotaReading>();
  private readonly store?: QuotaSnapshotStore;
  private readonly cliTypes: QuotaLedgerOptions['cliTypes'];
  private readonly accountOf: QuotaLedgerOptions['accountOf'];
  private readonly now: () => number;
  private readonly maxAgeMs: number;

  constructor(options: QuotaLedgerOptions) {
    this.store = options.store;
    this.cliTypes = options.cliTypes;
    this.accountOf = options.accountOf;
    this.now = options.now ?? Date.now;
    this.maxAgeMs = Math.max(0, options.maxAgeMs ?? SESSION_QUOTA_USAGE_MAX_AGE_MS);
    this.entries = this.store?.load() ?? new Map();
    for (const [scope, entry] of this.entries) this.saved.set(scope, entry);
  }

  /** The account's reading as of now; null when nothing was ever reported. */
  get(scope: string): QuotaUsageReading | null {
    const entry = this.entries.get(scope);
    return entry ? describeQuotaUsage(entry, this.now(), this.maxAgeMs) : null;
  }

  /** The raw last reading, for projecting onto session rows (which derive age themselves). */
  latest(scope: string): SessionQuotaUsageSnapshot | undefined {
    const entry = this.entries.get(scope);
    if (!entry) return undefined;
    return { fiveHour: { ...entry.fiveHour }, weekly: { ...entry.weekly }, measuredAtEpochMs: entry.measuredAtEpochMs };
  }

  /**
   * Take a reading if it is usable and not older than the one held. Returns
   * whether it was taken. Age alone never disqualifies a reading.
   */
  record(scope: string, snapshot: SessionQuotaUsageSnapshot): boolean {
    if (!isUsableQuotaUsage(snapshot, this.now())) return false;
    const held = this.entries.get(scope);
    if (held && snapshot.measuredAtEpochMs < held.measuredAtEpochMs) return false;

    const provider = held?.provider ?? this.providerOf(scope);
    const next: StoredQuotaReading = {
      fiveHour: { ...snapshot.fiveHour },
      weekly: { ...snapshot.weekly },
      measuredAtEpochMs: snapshot.measuredAtEpochMs,
      ...(provider ? { provider } : {}),
    };
    this.entries.set(scope, next);
    if (this.isMaterial(this.saved.get(scope), next)) this.save();
    return true;
  }

  /** The account a session draws on; null for rows with no subscription of their own. */
  scopeForSession(session: SessionInfo): string | null {
    if (session.remote || session.apiTool || session.comfyUiTool) return null;
    return this.account(session.cliType)?.scope ?? null;
  }

  /** Every known account: those configured now, then any saved one whose CLI types are gone. */
  accounts(): QuotaAccount[] {
    const byScope = new Map<string, QuotaAccount>();
    for (const cliType of this.cliTypes()) {
      const ref = this.account(cliType);
      if (!ref) continue;
      const account = byScope.get(ref.scope)
        ?? { scope: ref.scope, provider: ref.provider, cliTypes: [], reading: this.get(ref.scope) };
      account.cliTypes.push(cliType);
      byScope.set(ref.scope, account);
    }
    for (const [scope, entry] of this.entries) {
      if (!byScope.has(scope)) byScope.set(scope, { scope, provider: entry.provider, cliTypes: [], reading: this.get(scope) });
    }
    return [...byScope.values()];
  }

  /** A broken CLI type config must not take the whole quota display down with it. */
  private account(cliType: string): QuotaAccountRef | null {
    try {
      return this.accountOf(cliType);
    } catch {
      return null;
    }
  }

  private providerOf(scope: string): QuotaProvider | undefined {
    for (const cliType of this.cliTypes()) {
      const ref = this.account(cliType);
      if (ref?.scope === scope) return ref.provider;
    }
    return undefined;
  }

  private isMaterial(saved: StoredQuotaReading | undefined, next: StoredQuotaReading): boolean {
    if (!saved) return true;
    return Math.abs(next.fiveHour.usedPercent - saved.fiveHour.usedPercent) >= SAVE_PERCENT_STEP
      || Math.abs(next.weekly.usedPercent - saved.weekly.usedPercent) >= SAVE_PERCENT_STEP
      || next.fiveHour.resetsAtEpochMs !== saved.fiveHour.resetsAtEpochMs
      || next.weekly.resetsAtEpochMs !== saved.weekly.resetsAtEpochMs
      || next.provider !== saved.provider
      || next.measuredAtEpochMs - saved.measuredAtEpochMs >= SAVE_REFRESH_MS;
  }

  private save(): void {
    if (!this.store) return;
    this.store.save(this.entries);
    this.saved.clear();
    for (const [scope, entry] of this.entries) this.saved.set(scope, entry);
  }
}
