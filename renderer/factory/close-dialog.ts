/**
 * The Close-factory dialog's rules, kept out of the component so they are tested directly.
 * The verdict itself (which checks pass) is the backend's pure rule, src/session/factory-close.ts;
 * this only decides what the dialog shows and when its Close button may fire.
 */
import type { CloseCheckId, CloseReadiness } from '../../src/session/factory-close.js';

/** The mock's wording: each row states the condition that must hold. */
export const CLOSE_CHECK_LABELS: Record<CloseCheckId, string> = {
  liveMembers: 'SM, workers and reviewers closed',
  unmergedWork: 'No unmerged work',
  openAsks: 'No open asks',
  activePlans: 'No plan in coding or review',
  failedPushes: 'No failed push waiting',
};

/** What the dialog says: closing a factory, or removing one of its sequences (P-2597). */
export interface CloseDialogText {
  title: string;
  lead: string;
  confirmName: string;
  nameLabel: string;
  action: string;
  busy: string;
  removed: string;
  kept: string;
}

export function closeDialogText(factoryName: string, sequenceTitle?: string): CloseDialogText {
  if (sequenceTitle !== undefined) {
    return {
      title: `Remove sequence ${sequenceTitle} from ${factoryName}?`,
      lead: 'Removing is allowed only when every check passes.',
      confirmName: sequenceTitle,
      nameLabel: 'Type the sequence title to confirm',
      action: 'Remove sequence',
      busy: 'Removing…',
      removed: 'its SM, any S-branch it still has, its link to the factory.',
      kept: 'its plans, the sequence, the factory.',
    };
  }
  return {
    title: `Close factory ${factoryName}?`,
    lead: 'Closing is allowed only when every check passes.',
    confirmName: factoryName,
    nameLabel: 'Type the factory name to confirm',
    action: 'Close factory',
    busy: 'Closing…',
    removed: 'the factory record, its asks and floor log. The FM session closes.',
    kept: 'plans, sequences, the repo and its branches.',
  };
}

/** Case-sensitive; only the ends of what was typed are trimmed. */
export function nameMatches(typed: string, name: string): boolean {
  return typed.trim() === name;
}

export interface CloseGate {
  readiness: CloseReadiness | null;
  checking: boolean;
  closing: boolean;
  typed: string;
  name: string;
}

/** Close fires only on a settled check whose MUST items all pass and an exact name. Warnings never block. */
export function canClose(gate: CloseGate): boolean {
  return !gate.checking && !gate.closing && gate.readiness?.ok === true && nameMatches(gate.typed, gate.name);
}

/** Electron wraps a handler's throw as "Error invoking remote method 'x': Error: <message>"; show only the message. */
export function refusalText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');
}

/**
 * Debounced, latest-wins re-check: each check runs git, so bursts of store changes collapse into
 * one request, and a response that a newer request has superseded is dropped.
 */
export function createRechecker(
  fetch: () => Promise<CloseReadiness>,
  onResult: (result: { readiness: CloseReadiness } | { error: unknown }) => void,
  onChecking: (checking: boolean) => void,
  delayMs = 500,
): { now: () => void; schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest = 0;

  function now(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const mine = ++latest;
    onChecking(true);
    fetch().then(
      readiness => { if (mine === latest) { onResult({ readiness }); onChecking(false); } },
      error => { if (mine === latest) { onResult({ error }); onChecking(false); } },
    );
  }

  function schedule(): void {
    if (timer) clearTimeout(timer);
    // Close stays disabled from the change on, not only once the request leaves.
    onChecking(true);
    timer = setTimeout(now, delayMs);
  }

  function cancel(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    latest++;
  }

  return { now, schedule, cancel };
}
