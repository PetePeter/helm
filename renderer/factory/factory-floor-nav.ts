/**
 * Gamepad movement on the factory floor, as pure data.
 *
 * The pane is laid out as rows of stops: the header (switcher, New factory, Pause, Settings), the ask banner,
 * the factory managers, the sequence picker, one row per lane, the attached sessions,
 * the rail, then the event log toggle. Up/down moves between rows, left/right
 * within one. A lane row runs head (SM row, Queued, Done, the remove X) -> In progress -> Review
 * -> Ready, so empty columns cost nothing. Up/down keeps the column where the target row has it.
 *
 * Stops are named by `floorFocusId`, the same helper the templates use for
 * `data-focus-id`, so the model and the DOM cannot drift apart.
 */

import { BOARD_STAGES, type FactoryBoard } from './factory-board.js';
import type { FactoryTreeRow } from './factory-tree.js';

export const floorFocusId = {
  switcher: 'factory:switch',
  newFactory: 'factory:new',
  pause: 'factory:pause',
  settings: 'factory:settings',
  banner: 'factory-pending',
  member: (sessionId: string) => `member:${sessionId}`,
  pickSequence: (sequenceId: string) => `pick:${sequenceId}`,
  laneQueued: (laneId: string) => `lane:${laneId}:queued`,
  laneDone: (laneId: string) => `lane:${laneId}:done`,
  laneRemove: (laneId: string) => `lane:${laneId}:remove`,
  railAsk: (sessionId: string) => `rail-ask:${sessionId}`,
  railSettled: 'rail:settled',
  log: 'factory:log',
} as const;

export interface FloorStop {
  id: string;
  /** Board column: 0 is the SM head, 1.. the stages. Rows outside the board use 0. */
  column: number;
}

export type FloorRow = FloorStop[];
export type FloorDirection = 'up' | 'down' | 'left' | 'right';

export interface FloorLayoutInput {
  board: FactoryBoard | null;
  managers: readonly FactoryTreeRow[];
  /** More than one factory: the header shows the switcher select. */
  hasSwitcher: boolean;
  /** The banner exists and its asker is running (a disabled banner is no stop). */
  bannerOpenable: boolean;
  /** Project sequences the user can hand to the factory, shown under the managers. */
  available?: readonly { id: string }[];
  /** Undefined while the rail is hidden. */
  rail?: { open: readonly { sessionId: string; askerLive: boolean }[]; settled: readonly unknown[] };
  /** The event log has entries: its toggle is the floor's last stop (its rows are display only). */
  log?: boolean;
}

const flat = (ids: readonly string[]): FloorRow[] => ids.map(id => [{ id, column: 0 }]);

export function floorRows(input: FloorLayoutInput): FloorRow[] {
  const header = [...(input.hasSwitcher ? [floorFocusId.switcher] : []), floorFocusId.newFactory, floorFocusId.pause, floorFocusId.settings];
  const rows: FloorRow[] = [header.map(id => ({ id, column: 0 }))];
  if (input.bannerOpenable) rows.push([{ id: floorFocusId.banner, column: 0 }]);
  rows.push(...flat(input.managers.map(row => floorFocusId.member(row.member.sessionId))));
  rows.push((input.available ?? []).map(item => ({ id: floorFocusId.pickSequence(item.id), column: 0 })));

  for (const lane of input.board?.lanes ?? []) {
    const head: string[] = lane.manager ? [floorFocusId.member(lane.manager.member.sessionId)] : [];
    // Queued / Done are disabled without a plans directory, so they are no stop.
    if (lane.dirPath) head.push(floorFocusId.laneQueued(lane.id), floorFocusId.laneDone(lane.id));
    // Last in the head, so up/down lands on it only when the band has no other stop.
    if (lane.removable) head.push(floorFocusId.laneRemove(lane.id));
    const row: FloorRow = head.map(id => ({ id, column: 0 }));
    BOARD_STAGES.forEach((stage, index) => {
      for (const card of lane.columns[stage]) {
        // An ownerless card has no member row, so nothing on it takes focus.
        if (card.owner) row.push({ id: floorFocusId.member(card.owner.member.sessionId), column: index + 1 });
      }
    });
    rows.push(row);
  }
  rows.push(...flat((input.board?.attached ?? []).map(row => floorFocusId.member(row.member.sessionId))));

  if (input.rail) {
    rows.push(...flat(input.rail.open.filter(ask => ask.askerLive).map(ask => floorFocusId.railAsk(ask.sessionId))));
    if (input.rail.settled.length) rows.push([{ id: floorFocusId.railSettled, column: 0 }]);
  }
  if (input.log) rows.push([{ id: floorFocusId.log, column: 0 }]);
  return rows.filter(row => row.length > 0);
}

/** The stop a target row lands on: the current column, else the nearest one to its left, else its first. */
function landIn(row: FloorRow, column: number): FloorStop {
  const left = row.filter(stop => stop.column <= column);
  if (!left.length) return row[0];
  const best = left[left.length - 1].column;
  return row.find(stop => stop.column === best)!;
}

/**
 * Where `direction` goes from `currentId`. Unknown or missing focus lands on the
 * first stop; the edges hold (no wrap), so a held D-pad parks rather than jumps.
 */
export function nextFloorStop(rows: readonly FloorRow[], currentId: string | null, direction: FloorDirection): string | null {
  if (!rows.length) return null;
  const r = rows.findIndex(row => row.some(stop => stop.id === currentId));
  if (r < 0) return rows[0][0].id;
  const row = rows[r];
  const c = row.findIndex(stop => stop.id === currentId);
  switch (direction) {
    case 'left': return row[Math.max(c - 1, 0)].id;
    case 'right': return row[Math.min(c + 1, row.length - 1)].id;
    case 'up': return r === 0 ? currentId : landIn(rows[r - 1], row[c].column).id;
    case 'down': return r === rows.length - 1 ? currentId : landIn(rows[r + 1], row[c].column).id;
  }
}
