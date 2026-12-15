/**
 * The Factory pane's one seam to the backend.
 *
 * Expected preload bridge (the backend owns it; nothing here adds it), exposed
 * as the `factory` domain of `window.helm`:
 *
 *   window.helm.factory.status(): Promise<FactoryStatus>
 *   window.helm.factory.onChanged(cb: (status?: FactoryStatus) => void): void | (() => void)
 *   window.helm.factory.update(id: string, patch: FactoryPatch): Promise<unknown>
 *
 * `onChanged` may deliver the new status or just a nudge; a nudge is answered by
 * re-reading `status()`.
 *
 * NOTE: the integration target is the typed clients (`factoryClient.factoryStatus`
 * / `factoryUpdate` and `eventsClient.onFactoryChanged`); this adapter is the one
 * place to switch over once they are merged.
 *
 * Every method is optional at runtime. The pane ships ahead of the backend, and
 * an older main process must leave an empty, working UI rather than throw, so a
 * missing method degrades to "no factories" / "cannot edit" instead of an error.
 */

import type { FactoryNode, FactoryStatus, MemberNode } from '../../src/types/factory.js';

/** Fields the Settings form may change. The backend validates again. */
export type FactoryPatch = Partial<Pick<FactoryNode, 'name' | 'targetBranch' | 'maxWorkers' | 'pushToRemote'>>;

export type FactoryUpdateResult = { ok: true } | { ok: false; error: string };

export interface FactorySource {
  status(): Promise<FactoryStatus>;
  /** Returns the unsubscribe function; a no-op when the bridge cannot push. */
  subscribe(onStatus: (status: FactoryStatus) => void): () => void;
  update(id: string, patch: FactoryPatch): Promise<FactoryUpdateResult>;
}

/** The raw bridge surface, every method optional. */
export interface FactoryBridge {
  status?: () => Promise<unknown> | unknown;
  onChanged?: (callback: (status?: unknown) => void) => void | (() => void);
  update?: (id: string, patch: FactoryPatch) => Promise<unknown> | unknown;
}

export const EMPTY_FACTORY_STATUS: FactoryStatus = Object.freeze({ factories: [] }) as FactoryStatus;

/**
 * Electron prefixes a handler's rejection with "Error invoking remote method
 * '<channel>': Error: ". That is transport noise; the user needs the reason.
 */
export function cleanBridgeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (;;) {
    const stripped = message.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '');
    if (stripped === message) break;
    message = stripped;
  }
  return message.trim() || 'The factory rejected the change.';
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeMember(raw: unknown, depth: number): MemberNode | null {
  if (!raw || typeof raw !== 'object' || depth > 16) return null;
  const member = raw as Partial<MemberNode>;
  const sessionId = text(member.sessionId);
  if (!sessionId) return null;
  const children = Array.isArray(member.children)
    ? member.children.map(child => normalizeMember(child, depth + 1)).filter((child): child is MemberNode => child !== null)
    : [];
  return {
    sessionId,
    name: text(member.name, sessionId),
    roleId: text(member.roleId, 'adhoc'),
    ...(typeof member.planId === 'string' && member.planId ? { planId: member.planId } : {}),
    ...(typeof member.branch === 'string' && member.branch ? { branch: member.branch } : {}),
    children,
  };
}

function normalizeFactory(raw: unknown): FactoryNode | null {
  if (!raw || typeof raw !== 'object') return null;
  const factory = raw as Partial<FactoryNode>;
  const id = text(factory.id);
  if (!id) return null;
  const pending = factory.pending;
  const members = Array.isArray(factory.members)
    ? factory.members.map(member => normalizeMember(member, 0)).filter((member): member is MemberNode => member !== null)
    : [];
  return {
    id,
    projectId: text(factory.projectId),
    name: text(factory.name, id),
    targetBranch: text(factory.targetBranch),
    maxWorkers: count(factory.maxWorkers),
    pushToRemote: factory.pushToRemote === true,
    workerCount: count(factory.workerCount),
    readyCount: count(factory.readyCount),
    intakeCount: count(factory.intakeCount),
    ...(pending && typeof pending.sessionId === 'string' && pending.sessionId
      ? {
        pending: {
          sessionId: pending.sessionId,
          roleId: text(pending.roleId, 'adhoc'),
          question: text(pending.question),
          at: count(pending.at),
        },
      }
      : {}),
    members,
  };
}

/**
 * Bridge data crosses a process boundary and may come from a newer or older
 * backend, so only well-formed factories and members survive. Drops, never throws.
 */
export function normalizeFactoryStatus(raw: unknown): FactoryStatus {
  const factories = raw && typeof raw === 'object' && Array.isArray((raw as FactoryStatus).factories)
    ? (raw as FactoryStatus).factories
    : [];
  return { factories: factories.map(normalizeFactory).filter((factory): factory is FactoryNode => factory !== null) };
}

/** True when `value` looks like a pushed status rather than a bare change nudge. */
function carriesStatus(value: unknown): boolean {
  return !!value && typeof value === 'object' && Array.isArray((value as FactoryStatus).factories);
}

/**
 * Build a source over a bridge looked up lazily on every call, so a bridge that
 * appears after startup (or in a test) is picked up without re-creating anything.
 */
export function createFactorySource(getBridge: () => FactoryBridge | undefined): FactorySource {
  async function readStatus(): Promise<FactoryStatus> {
    const status = getBridge()?.status;
    if (typeof status !== 'function') return EMPTY_FACTORY_STATUS;
    try {
      return normalizeFactoryStatus(await status());
    } catch (error) {
      console.warn('[Factory] status() failed:', error);
      return EMPTY_FACTORY_STATUS;
    }
  }

  return {
    status: readStatus,

    subscribe(onStatus) {
      const onChanged = getBridge()?.onChanged;
      if (typeof onChanged !== 'function') return () => {};
      let active = true;
      const unsubscribe = onChanged(pushed => {
        if (!active) return;
        if (carriesStatus(pushed)) {
          onStatus(normalizeFactoryStatus(pushed));
          return;
        }
        void readStatus().then(status => { if (active) onStatus(status); });
      });
      return () => {
        active = false;
        if (typeof unsubscribe === 'function') unsubscribe();
      };
    },

    async update(id, patch) {
      const update = getBridge()?.update;
      if (typeof update !== 'function') return { ok: false, error: 'Factory settings are not available in this build.' };
      try {
        const result = await update(id, patch);
        if (result && typeof result === 'object' && (result as { ok?: unknown }).ok === false) {
          const error = (result as { error?: unknown }).error;
          return { ok: false, error: cleanBridgeError(typeof error === 'string' && error ? error : '') };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: cleanBridgeError(error) };
      }
    },
  };
}

/** The production source: `window.helm.factory`, absent until the backend ships it. */
export const bridgeFactorySource: FactorySource = createFactorySource(
  () => (globalThis as { window?: { helm?: { factory?: FactoryBridge } } }).window?.helm?.factory,
);
