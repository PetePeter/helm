import type { SessionInfo } from '../types/session.js';
import {
  describeQuotaUsage,
  isUsableQuotaUsage,
  SESSION_QUOTA_USAGE_MAX_AGE_MS,
  type QuotaProvider,
  type QuotaUsageReading,
  type SessionQuotaUsageSnapshot,
  type SessionQuotaWindowSnapshot,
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
  /**
   * Changes whenever the CLI type config does. Which account a type bills to
   * costs an env merge and a hash to work out, so it is remembered per type
   * until this value moves.
   */
  revision: () => number;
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
 * Whether a usable reading may replace the held one. A reading that is not
 * newer, or says the same thing, changes nothing (Codex re-reads one log line
 * on every refresh). A newer stamp is not enough on its own: Claude stamps a
 * statusline with its arrival time, so a cached older payload can arrive "new";
 * inside one window the used percent never falls, so a drop within the same
 * reset time is that stale payload and is refused.
 */
function supersedes(held: StoredQuotaReading, next: SessionQuotaUsageSnapshot, now: number): boolean {
  // A held stamp from the future can only come from a clock that stepped back; it must not block every real reading.
  if (held.measuredAtEpochMs > now) return true;
  if (next.measuredAtEpochMs < held.measuredAtEpochMs) return false;
  if (next.measuredAtEpochMs === held.measuredAtEpochMs && sameWindows(held, next)) return false;
  return !movesBackwards(held.fiveHour, next.fiveHour) && !movesBackwards(held.weekly, next.weekly);
}

function sameWindow(a: SessionQuotaWindowSnapshot | undefined, b: SessionQuotaWindowSnapshot | undefined): boolean {
  return a?.usedPercent === b?.usedPercent && a?.resetsAtEpochMs === b?.resetsAtEpochMs;
}

function sameWindows(a: SessionQuotaUsageSnapshot, b: SessionQuotaUsageSnapshot): boolean {
  return sameWindow(a.fiveHour, b.fiveHour) && sameWindow(a.weekly, b.weekly);
}

/** A window present on one side only (the plan gained or lost its 5h limit) is not a regression. */
function movesBackwards(held: SessionQuotaWindowSnapshot | undefined, next: SessionQuotaWindowSnapshot | undefined): boolean {
  if (!held || !next) return false;
  return next.resetsAtEpochMs === held.resetsAtEpochMs && next.usedPercent < held.usedPercent;
}

function copyWindows(snapshot: SessionQuotaUsageSnapshot): Pick<SessionQuotaUsageSnapshot, 'fiveHour' | 'weekly'> {
  return { ...(snapshot.fiveHour ? { fiveHour: { ...snapshot.fiveHour } } : {}), weekly: { ...snapshot.weekly } };
}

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
  private readonly revision: QuotaLedgerOptions['revision'];
  private readonly accountCache = new Map<string, QuotaAccountRef | null>();
  private cachedRevision?: number;
  private readonly now: () => number;
  private readonly maxAgeMs: number;

  constructor(options: QuotaLedgerOptions) {
    this.store = options.store;
    this.cliTypes = options.cliTypes;
    this.accountOf = options.accountOf;
    this.revision = options.revision;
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
    return { ...copyWindows(entry), measuredAtEpochMs: entry.measuredAtEpochMs };
  }

  /**
   * Take a reading if it is usable and supersedes the one held. Returns whether
   * it was taken, so callers fan out and extend history only for real news.
   * Age alone never disqualifies a reading.
   */
  record(scope: string, snapshot: SessionQuotaUsageSnapshot): boolean {
    const now = this.now();
    if (!isUsableQuotaUsage(snapshot, now)) return false;
    const held = this.entries.get(scope);
    if (held && !supersedes(held, snapshot, now)) return false;

    const provider = held?.provider ?? this.providerOf(scope);
    const next: StoredQuotaReading = {
      ...copyWindows(snapshot),
      measuredAtEpochMs: snapshot.measuredAtEpochMs,
      ...(provider ? { provider } : {}),
    };
    this.entries.set(scope, next);
    if (this.isMaterial(this.saved.get(scope), next)) this.save();
    return true;
  }

  /** The account a CLI type bills to; null when it has no subscription quota (API key, plain shell, ...). */
  scopeForCliType(cliType: string): string | null {
    return this.account(cliType)?.scope ?? null;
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

  /**
   * Write anything not yet on disk (shutdown). A repeat reading is skipped by
   * the change rule, so without this the file would lag by up to a refresh
   * interval at quit.
   */
  flush(): void {
    for (const [scope, entry] of this.entries) {
      if (this.saved.get(scope) !== entry) {
        this.save();
        return;
      }
    }
  }

  /**
   * A broken CLI type config must not take the whole quota display down with
   * it, and a failed lookup is never remembered.
   */
  private account(cliType: string): QuotaAccountRef | null {
    const revision = this.revision();
    if (revision !== this.cachedRevision) {
      this.accountCache.clear();
      this.cachedRevision = revision;
    }
    const known = this.accountCache.get(cliType);
    if (known !== undefined) return known;
    try {
      const ref = this.accountOf(cliType);
      this.accountCache.set(cliType, ref);
      return ref;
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
    return Math.abs((next.fiveHour?.usedPercent ?? 0) - (saved.fiveHour?.usedPercent ?? 0)) >= SAVE_PERCENT_STEP
      || Math.abs(next.weekly.usedPercent - saved.weekly.usedPercent) >= SAVE_PERCENT_STEP
      || !next.fiveHour !== !saved.fiveHour
      || next.fiveHour?.resetsAtEpochMs !== saved.fiveHour?.resetsAtEpochMs
      || next.weekly.resetsAtEpochMs !== saved.weekly.resetsAtEpochMs
      || next.provider !== saved.provider
      || next.measuredAtEpochMs - saved.measuredAtEpochMs >= SAVE_REFRESH_MS;
  }

  /** Only a write that landed counts as saved, so a failed one is retried by the next reading. */
  private save(): void {
    if (!this.store?.save(this.entries)) return;
    this.saved.clear();
    for (const [scope, entry] of this.entries) this.saved.set(scope, entry);
  }
}
