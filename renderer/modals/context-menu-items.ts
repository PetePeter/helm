import type { ContextMenuAction } from '../../src/types/context-menu.js';

/** Shared desktop session actions, with terminal-only cursor actions. */

export interface ContextMenuItem {
  id: string;
  label: string;
  enabled: boolean;
}

export interface ContextMenuContext {
  mode: 'terminal' | 'session' | 'chat';
  targetSessionId: string | null;
  hasSelection: boolean;
  /** The target session's terminal is in a grid window. */
  isInGrid: boolean;
  /** Whether this surface may create sessions. Off inside a grid window. */
  canSpawn: boolean;
  /** Name of the runtime group the target session is in, or null when ungrouped. */
  currentGroupName: string | null;
  /** factoryMember: never hideable, its factory tree folds it instead. */
  session: { locked: boolean; frozen: boolean; keepWarm: boolean; hidden?: boolean; remote?: boolean; hooked?: boolean; factoryMember?: boolean };
}

export interface ContextMenuGroup {
  title: string;
  items: ContextMenuItem[];
}

export type { ContextMenuAction };

function buildSessionControls(ctx: ContextMenuContext): ContextMenuItem[] {
  const hasTarget = !!ctx.targetSessionId;
  const s = ctx.session;
  return [
    { id: 'new-session', label: '🆕 New Session', enabled: ctx.canSpawn },
    { id: 'new-factory', label: '🏭 New factory…', enabled: ctx.canSpawn },
    { id: 'rename-session', label: '✎ Rename', enabled: hasTarget },
    { id: 'switch-cli', label: '🔀 Switch CLI…', enabled: hasTarget },
    // Keep-warm needs CLI hooks to confirm each ping; switching it off is always allowed.
    { id: 'toggle-keep-warm', label: s.keepWarm ? '⏰ Stop keeping warm' : '⏰ Keep cache warm', enabled: hasTarget && (s.keepWarm || !!s.hooked) },
    { id: 'toggle-freeze', label: s.frozen ? '🔥 Unfreeze' : '❄️ Freeze', enabled: hasTarget },
    { id: 'toggle-lock', label: s.locked ? '🔓 Unlock' : '🔒 Lock', enabled: hasTarget },
    ...(ctx.mode === 'session' && !s.remote && !s.factoryMember ? [{
      id: 'toggle-hidden', label: s.hidden ? '👁 Show in Session List' : '🙈 Hide from Session List', enabled: hasTarget,
    }] : []),
    { id: 'move-to-group', label: '🗂️ Move to group…', enabled: hasTarget },
    {
      id: 'remove-from-group',
      label: ctx.currentGroupName ? `↩ Remove from “${ctx.currentGroupName}”` : '↩ Remove from group',
      enabled: hasTarget && !!ctx.currentGroupName,
    },
    { id: 'clone-session', label: '🧬 Clone', enabled: hasTarget && ctx.canSpawn },
    { id: 'move-to-grid', label: '▦ Move to new grid', enabled: hasTarget && !ctx.isInGrid },
    { id: 'return-from-grid', label: '↙ Send back to main window', enabled: hasTarget && ctx.isInGrid },
  ];
}

/**
 * Both desktop entry points use the same ordered groups. The session row menu
 * omits only Cursor, since those actions need a terminal selection or caret.
 */
export function buildContextMenuGroups(ctx: ContextMenuContext): ContextMenuGroup[] {
  const hasTarget = !!ctx.targetSessionId;
  const canType = hasTarget && !ctx.session.frozen;
  const groups: ContextMenuGroup[] = [
    {
      title: 'Context',
      items: [{ id: 'quick-compact', label: '🗜️ Quick Compact', enabled: hasTarget }],
    },
    { title: 'Session', items: buildSessionControls(ctx) },
  ];

  if (ctx.mode === 'terminal') {
    groups.push({
      title: 'Cursor',
      items: [
        { id: 'copy', label: '📋 Copy', enabled: ctx.hasSelection },
        { id: 'paste', label: '📎 Paste', enabled: canType },
        { id: 'new-session-with-selection', label: '📌 New Session with Selection', enabled: ctx.hasSelection && ctx.canSpawn },
      ],
    });
  } else if (ctx.mode === 'chat') {
    groups.push({
      title: 'Text',
      items: [
        { id: 'copy', label: '📋 Copy', enabled: ctx.hasSelection },
        { id: 'paste', label: '📎 Paste', enabled: canType },
      ],
    });
  }

  return groups;
}
