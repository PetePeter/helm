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

/** Reset times this close are one window: a provider may round or recompute them between reports. */
const SAME_RESET_TOLERANCE_MS = 60_000;
/** How long a lower level must last before it counts as a real usage reset. */
const DROP_CONFIRM_MS = 2 * 60_000;

type QuotaWindows = Pick<SessionQuotaUsageSnapshot, 'fiveHour' | 'weekly'>;

/** A lower level seen under an unchanged reset time, not yet believed. */
interface PendingDrop {
  sinceEpochMs: number;
  /** Sessions whose own reading fell: for them even an unchanged repeat confirms the drop. */
  fallen: Set<string>;
}

/** Below 0 when `next` belongs to an earlier window than `held`, above 0 for a later one, 0 for the same. */
function compareReset(held: SessionQuotaWindowSnapshot, next: SessionQuotaWindowSnapshot): number {
  const delta = next.resetsAtEpochMs - held.resetsAtEpochMs;
  return Math.abs(delta) <= SAME_RESET_TOLERANCE_MS ? 0 : delta;
}

/** A window present on one side only (the plan gained or lost its 5h limit) tells nothing about order. */
function windowPairs(held: QuotaWindows, next: QuotaWindows): Array<[SessionQuotaWindowSnapshot, SessionQuotaWindowSnapshot]> {
  return [
    ...(held.fiveHour && next.fiveHour ? [[held.fiveHour, next.fiveHour] as [SessionQuotaWindowSnapshot, SessionQuotaWindowSnapshot]] : []),
    [held.weekly, next.weekly],
  ];
}

function sameWindows(a: QuotaWindows, b: QuotaWindows): boolean {
  return !a.fiveHour === !b.fiveHour
    && windowPairs(a, b).every(([x, y]) => x.usedPercent === y.usedPercent && compareReset(x, y) === 0);
}

function hasEarlierReset(held: QuotaWindows, next: QuotaWindows): boolean {
  return windowPairs(held, next).some(([h, n]) => compareReset(h, n) < 0);
}

/**
 * Whether `next` looks older than `held`. A later reset time in either window
 * settles it first, since a cached payload cannot know a later window: such a
 * reading is newer whatever the other window did. Otherwise an earlier reset
 * time, or a lower percent under equal reset times, looks older.
 */
function movesBackwards(held: QuotaWindows, next: QuotaWindows): boolean {
  const pairs = windowPairs(held, next);
  if (pairs.some(([h, n]) => compareReset(h, n) > 0)) return false;
  return hasEarlierReset(held, next) || pairs.some(([h, n]) => n.usedPercent < h.usedPercent);
}

function copyWindows(snapshot: QuotaWindows): QuotaWindows {
  return { ...(snapshot.fiveHour ? { fiveHour: { ...snapshot.fiveHour } } : {}), weekly: { ...snapshot.weekly } };
}

/**
 * The one answer to "how much of this subscription is used": the latest
 * reading per account, kept across restarts. A reading is never dropped for
 * being old (get() says `fresh: false` and the caller shows "as of"), only a
 * window past its reset becomes unknown. An old transcript line, an empty
 * report or a session resending its cached payload never overwrites a newer
 * reading; a real usage reset does, once it is proven (see supersedes).
 * Consumers (session rows, the spawn cap, the tool settings page) ask here
 * instead of keeping their own copy.
 */
export class QuotaLedger {
  private readonly entries: Map<string, StoredQuotaReading>;
  /** What the last save wrote, to tell a material change from a repeated reading. */
  private readonly saved = new Map<string, StoredQuotaReading>();
  /** Each session's last windows, to tell a new provider reading from a resend of the cached one. */
  private readonly lastBySession = new Map<string, { scope: string; windows: QuotaWindows }>();
  private readonly pendingDrops = new Map<string, PendingDrop>();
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
   * Age alone never disqualifies a reading. Without a sessionId the caller
   * counts as one single reporter.
   */
  record(scope: string, snapshot: SessionQuotaUsageSnapshot, sessionId = ''): boolean {
    const now = this.now();
    if (!isUsableQuotaUsage(snapshot, now)) return false;
    const held = this.entries.get(scope);
    const last = this.lastBySession.get(sessionId);
    const previous = last?.scope === scope ? last.windows : undefined;
    this.lastBySession.set(sessionId, { scope, windows: copyWindows(snapshot) });
    if (held && !this.supersedes(scope, held, snapshot, sessionId, previous, now)) return false;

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

  /** Drop what is remembered about a closed session. */
  forgetSession(sessionId: string): void {
    this.lastBySession.delete(sessionId);
    for (const pending of this.pendingDrops.values()) pending.fallen.delete(sessionId);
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
   * Whether a usable reading may replace the held one. A newer stamp is not
   * enough: Claude stamps a statusline with its arrival time, so an idle
   * session's cached payload arrives "new". Only a payload that differs from
   * that session's own last one (or is its first) is news from the provider.
   *
   * A reading that looks older is normally a cached one, but a usage reset
   * looks the same when the reset time stays put. So it is refused at first
   * and believed once the lower level has lasted DROP_CONFIRM_MS: confirmed by
   * more news, or by a session whose own reading fell. News at or above the
   * held level cancels it; a resend does not, or one idle session could block
   * a real reset for good. An earlier reset time is stronger evidence of an old
   * payload, so there only a session that itself went back counts.
   */
  private supersedes(
    scope: string,
    held: StoredQuotaReading,
    next: SessionQuotaUsageSnapshot,
    sessionId: string,
    previous: QuotaWindows | undefined,
    now: number,
  ): boolean {
    // A held stamp from the future can only come from a clock that stepped back; it must not block every real reading.
    if (held.measuredAtEpochMs > now) {
      this.pendingDrops.delete(scope);
      return true;
    }
    if (next.measuredAtEpochMs < held.measuredAtEpochMs) return false;
    const isNews = !previous || !sameWindows(previous, next);
    if (sameWindows(held, next)) {
      if (isNews) this.pendingDrops.delete(scope);
      // Codex re-reads one log line on every refresh: same stamp, nothing new.
      return next.measuredAtEpochMs > held.measuredAtEpochMs;
    }

    const pending = this.pendingDrops.get(scope);
    if (!movesBackwards(held, next)) {
      if (isNews) this.pendingDrops.delete(scope);
      return isNews;
    }
    const fellNow = previous !== undefined && movesBackwards(previous, next);
    const fell = fellNow || pending?.fallen.has(sessionId) === true;
    if (!fell && (!isNews || hasEarlierReset(held, next))) return false;
    if (pending && next.measuredAtEpochMs - pending.sinceEpochMs >= DROP_CONFIRM_MS) {
      this.pendingDrops.delete(scope);
      return true;
    }
    const drop = pending ?? { sinceEpochMs: next.measuredAtEpochMs, fallen: new Set<string>() };
    if (fellNow) drop.fallen.add(sessionId);
    this.pendingDrops.set(scope, drop);
    return false;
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
