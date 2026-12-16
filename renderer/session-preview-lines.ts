/**
 * The Session List preview height setting — pure, no DOM.
 *
 * One number replaces the old on / selected-only / off mode: how many terminal
 * lines each row previews when the list is wide enough for a preview column.
 * Kept out of session-groups.ts on purpose: the bootstrap tests replace that
 * module wholesale, and bootstrap resolves this setting at load.
 */

/**
 * The list width (px) from which rows show a preview cell (user setting). SessionList measures
 * its own box and renders no preview cell below it, so there is no CSS twin to keep in step.
 */
export const SESSION_PREVIEW_MIN_WIDTH_OPTIONS = [320, 420, 520, 640, 800, 1000] as const;
export const DEFAULT_SESSION_PREVIEW_MIN_WIDTH = 420;

/** A stored width when it is a sane pixel count, else the default. */
export function resolveSessionPreviewMinWidth(prefs: { sessionPreviewMinWidth?: unknown }): number {
  const value = prefs.sessionPreviewMinWidth;
  return typeof value === 'number' && Number.isFinite(value) && value >= 200 && value <= 4000
    ? Math.round(value) : DEFAULT_SESSION_PREVIEW_MIN_WIDTH;
}

/** 0 is "Off": rows stay compact at every width. */
export const SESSION_PREVIEW_LINE_OPTIONS = [0, 1, 2, 3, 5, 8] as const;

export type SessionPreviewLines = typeof SESSION_PREVIEW_LINE_OPTIONS[number];

export const DEFAULT_SESSION_PREVIEW_LINES: SessionPreviewLines = 3;

/** The pre-line-count setting. Still present in settings files written before the change. */
export type LegacySessionPreviewMode = 'on' | 'off' | 'selected-only';

export function isSessionPreviewLines(value: unknown): value is SessionPreviewLines {
  return (SESSION_PREVIEW_LINE_OPTIONS as readonly unknown[]).includes(value);
}

/**
 * The effective setting from persisted prefs. A stored line count wins; a file
 * that only has the old mode migrates (off stays off, on and selected-only
 * become the default count, since every row now previews); anything else, or
 * an unrecognised stored value, is the default.
 */
export function resolveSessionPreviewLines(prefs: {
  sessionPreviewLines?: unknown;
  sessionPreviewMode?: unknown;
}): SessionPreviewLines {
  if (isSessionPreviewLines(prefs.sessionPreviewLines)) return prefs.sessionPreviewLines;
  if (prefs.sessionPreviewMode === 'off') return 0;
  return DEFAULT_SESSION_PREVIEW_LINES;
}

export function previewLinesLabel(lines: SessionPreviewLines): string {
  return lines === 0 ? 'Off' : String(lines);
}
