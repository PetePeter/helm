/**
 * A lead's CLI can end while the shell in its terminal lives on (docs/software-factory.md, "When only the
 * lead's CLI ends"). No session is removed then, so nothing else in Helm notices. This only finds it out:
 * the CLI may be resumed in that shell at any time, so who leads is never changed from here.
 */
import { logger } from '../utils/logger.js';

export const HUDDLE_LEAD_CHECK_MS = 30_000;
/** Looks in a row that must agree before a CLI counts as gone, or as back: time to quit and resume. */
const LOOKS = 2;

export interface HuddleLeadWatchDeps {
  /** The sessions that lead a huddle somebody else could take over. */
  leads(): string[];
  /** The operating system's word that only the shell is left; false when unknown. Slow: a process snapshot. */
  isShellBare(sessionId: string): Promise<boolean>;
  /** Called once each time a lead's CLI is found gone. */
  onGone(sessionId: string): void;
}

export class HuddleLeadWatch {
  private readonly seen = new Map<string, { gone: boolean; differs: number }>();
  private running: Promise<void> | null = null;

  constructor(private readonly deps: HuddleLeadWatchDeps) {}

  /** One look at every lead. A look that is still running is shared, so there is never a second snapshot beside it. */
  check(): Promise<void> {
    return this.running ??= this.look()
      .catch(error => { logger.warn(`[HuddleLeadWatch] Look failed: ${error}`); })
      .finally(() => { this.running = null; });
  }

  private async look(): Promise<void> {
    const leads = this.deps.leads();
    for (const id of this.seen.keys()) if (!leads.includes(id)) this.seen.delete(id);
    await Promise.all(leads.map(async id => {
      const bare = await this.deps.isShellBare(id);
      const state = this.seen.get(id) ?? { gone: false, differs: 0 };
      this.seen.set(id, state);
      state.differs = bare === state.gone ? 0 : state.differs + 1;
      if (state.differs < LOOKS) return;
      state.gone = bare;
      state.differs = 0;
      if (bare) this.deps.onGone(id);
    }));
  }
}
