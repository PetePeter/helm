/**
 * Pure sort functions for sessions and bindings.
 * No side effects — easily testable.
 */

import type { Session } from './state.js';
import { CONTROLLER_BUTTONS } from './controller-buttons.js';

// ============================================================================
// Types
// ============================================================================

export type SessionSortField = 'state' | 'activity' | 'cliType' | 'directory' | 'name';
export type BindingSortField = 'button' | 'action';
export type SortDirection = 'asc' | 'desc';

// ============================================================================
// Session sorting
// ============================================================================

const STATE_PRIORITY: Record<string, number> = {
  implementing: 0,
  waiting: 1,
  planning: 2,
  idle: 3,
};

const ACTIVITY_PRIORITY: Record<string, number> = {
  idle: 1,
  inactive: 2,
  active: 3,
};

/** Natural order: s4 sorts before s10, as a person numbers their sessions. */
function compareText(a: string | undefined, b: string | undefined): number {
  return (a || '').localeCompare(b || '', undefined, { numeric: true });
}

function compareSessionTieBreakers(
  a: Session,
  b: Session,
  getSessionDirectory: (id: string) => string,
): number {
  return compareText(a.name, b.name)
    || compareText(a.cliType, b.cliType)
    || compareText(getSessionDirectory(a.id), getSessionDirectory(b.id))
    || a.id.localeCompare(b.id);
}

/**
 * Sort sessions by a given field and direction.
 * Returns a new sorted array (does not mutate input).
 */
export function sortSessions(
  sessions: Session[],
  field: SessionSortField,
  direction: SortDirection,
  getSessionState: (id: string) => string,
  getSessionDirectory: (id: string) => string,
  getSessionActivity?: (id: string) => string,
): Session[] {
  const sorted = [...sessions];
  const dir = direction === 'asc' ? 1 : -1;

  sorted.sort((a, b) => {
    let cmp = 0;
    switch (field) {
      case 'state': {
        const stateA = STATE_PRIORITY[getSessionState(a.id)] ?? 3;
        const stateB = STATE_PRIORITY[getSessionState(b.id)] ?? 3;
        cmp = stateA - stateB;
        if (cmp === 0) cmp = compareSessionTieBreakers(a, b, getSessionDirectory);
        break;
      }
      case 'activity': {
        const actA = ACTIVITY_PRIORITY[getSessionActivity?.(a.id) ?? 'idle'] ?? 1;
        const actB = ACTIVITY_PRIORITY[getSessionActivity?.(b.id) ?? 'idle'] ?? 1;
        cmp = actA - actB;
        if (cmp === 0) cmp = compareSessionTieBreakers(a, b, getSessionDirectory);
        break;
      }
      case 'cliType':
        cmp = compareText(a.cliType, b.cliType);
        if (cmp === 0) cmp = compareSessionTieBreakers(a, b, getSessionDirectory);
        break;
      case 'directory': {
        cmp = compareText(getSessionDirectory(a.id), getSessionDirectory(b.id));
        if (cmp === 0) cmp = compareSessionTieBreakers(a, b, getSessionDirectory);
        break;
      }
      case 'name':
        cmp = compareText(a.name, b.name);
        if (cmp === 0) cmp = compareSessionTieBreakers(a, b, getSessionDirectory);
        break;
    }
    return cmp * dir;
  });

  return sorted;
}

// ============================================================================
// Binding sorting
// ============================================================================

// Controller layout order for sorting — sourced from the canonical list.
const BUTTON_LAYOUT_ORDER = CONTROLLER_BUTTONS;

/**
 * Sort binding entries by a given field and direction.
 * Input: array of [button, binding] pairs from Object.entries(bindings).
 * Returns a new sorted array (does not mutate input).
 */
export function sortBindingEntries(
  entries: [string, any][],
  field: BindingSortField,
  direction: SortDirection,
): [string, any][] {
  const sorted = [...entries];
  const dir = direction === 'asc' ? 1 : -1;

  sorted.sort((a, b) => {
    let cmp = 0;
    switch (field) {
      case 'button': {
        const idxA = BUTTON_LAYOUT_ORDER.indexOf(a[0]);
        const idxB = BUTTON_LAYOUT_ORDER.indexOf(b[0]);
        const orderA = idxA >= 0 ? idxA : BUTTON_LAYOUT_ORDER.length;
        const orderB = idxB >= 0 ? idxB : BUTTON_LAYOUT_ORDER.length;
        cmp = orderA - orderB;
        if (cmp === 0) cmp = a[0].localeCompare(b[0]);
        break;
      }
      case 'action': {
        const actionA = a[1]?.action || '';
        const actionB = b[1]?.action || '';
        cmp = actionA.localeCompare(actionB);
        if (cmp === 0) cmp = a[0].localeCompare(b[0]);
        break;
      }
    }
    return cmp * dir;
  });

  return sorted;
}

// ============================================================================
// Display labels for sort fields
// ============================================================================

export const SESSION_SORT_LABELS: Record<SessionSortField, string> = {
  state: 'State',
  activity: 'Activity',
  cliType: 'CLI Type',
  directory: 'Directory',
  name: 'Name',
};

export const BINDING_SORT_LABELS: Record<BindingSortField, string> = {
  button: 'Button',
  action: 'Action',
};
