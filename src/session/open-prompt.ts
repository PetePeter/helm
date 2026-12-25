/**
 * Recognises a prompt that waits for a choice by its shape, whatever its wording: a list with one
 * marked option at the live bottom of the screen. There an Enter Helm sends is an answer, not a message.
 *
 * startup-prompt-rules.ts names the prompts Helm knows; this catches the ones a CLI update reworded
 * (Codex 0.178 renamed its trust options), those nobody listed (sign-in menus) and command approvals.
 * Judged on the rendered screen (PtyManager.getTerminalViewport). The LAST marked row decides, so a
 * composer below an answered or quoted prompt means none is open. Pure: safe to call at any time.
 */

/** The selection cursor of Claude Code and Copilot, of Codex, and plain ASCII; also their composers' mark. */
const MARKED_ROW = /^([\s\u2502|]*)[\u276f\u203a>](?:(\s+)(\S.*))?$/;
const NUMBERED = /^\d+[.)]\s+\S/;
const PICK = 'enter\\s+(?:to\\s+)?(?:continue|confirm|select|choose)';
const PICK_ONLY = new RegExp(`^(?:press\\s+)?${PICK}[.]?$`, 'i');
const PICK_HINT = new RegExp(`\\b${PICK}\\b`, 'i');
const WAY_OUT = /\b(?:esc(?:ape)?|ctrl\s*\+\s*c)\b/i;
const CANCEL_HINT = /\besc(?:ape)?\s+(?:to\s+)?(?:cancel|go\s+back|back)\b/i;
/** Any other key hint a menu shows below its options, or the rest of a footer that wrapped. */
const KEY_HINT = /^(?:[\u00b7\u2022|]\s*)?(?:esc(?:ape)?|ctrl\s*\+\s*\w|tab|space|[\u2190-\u2193])(?=\W|$)/i;
/** A working CLI's own hint, shown under its composer. */
const BUSY_HINT = /\besc(?:ape)?\s+to\s+interrupt\b/i;

/** Whether the CLI says it is working: its own "esc to interrupt" is on the screen. */
export function showsBusyHint(rows: readonly string[]): boolean {
  return rows.some(row => BUSY_HINT.test(row));
}

const MAX_HINT_LENGTH = 140;

/** The line under an input box: nothing but rule characters. */
const BOX_LINE = /^\s*[\u2500-\u257f]{3,}\s*$/;

const stripBorders = (row: string): string => row.replace(/^[\s\u2502|]+|[\s\u2502|]+$/g, '');
/** An empty row, or one holding only box or rule lines. */
const isBlank = (row: string): boolean => !row.replace(/[\s\u2500-\u257f|]/g, '');

/** 'menu': a footer only a choice shows; 'key': a hint that proves nothing alone; null: other content. */
function hintKind(line: string): 'menu' | 'key' | null {
  if (line.length > MAX_HINT_LENGTH || BUSY_HINT.test(line)) return null;
  if (PICK_ONLY.test(line) || CANCEL_HINT.test(line) || (PICK_HINT.test(line) && WAY_OUT.test(line))) return 'menu';
  // "↑/↓ to move · enter to select", its "esc …" wrapped onto the next row.
  if (KEY_HINT.test(line)) return PICK_HINT.test(line) ? 'menu' : 'key';
  return null;
}

/** The text on `row` that starts in `column`, where an option's label sits; null for any other row. */
function labelAt(rows: readonly string[], row: number, column: number): string | null {
  const text = rows[row];
  if (text === undefined || stripBorders(text.slice(0, column)) || /^\s/.test(text.slice(column)) || isBlank(text)) return null;
  return stripBorders(text.slice(column)) || null;
}

/**
 * Whether the CLI's own composer is the live bottom of the screen, below `row`: what stands above it is
 * transcript, not a dialog. An option of a menu is told apart by its number or a neighbour in its column.
 */
export function hasComposerBelow(rows: readonly string[], row: number): boolean {
  let marked = rows.length - 1;
  while (marked > row && !MARKED_ROW.test(rows[marked])) marked--;
  const match = marked > row ? MARKED_ROW.exec(rows[marked]) : null;
  if (!match) return false;
  if (!match[3]) return true;
  if (NUMBERED.test(stripBorders(match[3]))) return false;
  const column = match[1].length + 1 + match[2].length;
  if (labelAt(rows, marked - 1, column) || labelAt(rows, marked + 1, column)) return false;
  return findOpenPrompt(rows) === null;
}

/**
 * The text in the CLI's input box, one entry per row that holds any, `['']` when it is empty; null when no input
 * box is the live bottom of the screen. The box ends at the line drawn under it, else at the first empty row.
 * A placeholder reads as text: plain rows do not tell it apart.
 */
export function composerRows(screen: readonly string[]): string[] | null {
  // A space the CLI wrote after its mark is kept by the terminal, and would hide the mark.
  const rows = screen.map(row => row.trimEnd());
  let marked = rows.length - 1;
  while (marked >= 0 && !MARKED_ROW.test(rows[marked])) marked--;
  if (marked < 0 || findOpenPrompt(rows) !== null) return null;
  const text = [stripBorders(MARKED_ROW.exec(rows[marked])![3] ?? '')];
  const below = rows.slice(marked + 1);
  const line = below.findIndex(row => BOX_LINE.test(row));
  const end = line >= 0 ? line : below.findIndex(isBlank);
  text.push(...below.slice(0, end < 0 ? below.length : end).filter(row => !isBlank(row)).map(stripBorders));
  return text;
}

/** The options of the open prompt at the bottom of `rows` (the terminal's visible rows), or null when none is open. */
export function findOpenPrompt(rows: readonly string[]): string | null {
  let marked = rows.length - 1;
  while (marked >= 0 && !MARKED_ROW.test(rows[marked])) marked--;
  const match = marked < 0 ? null : MARKED_ROW.exec(rows[marked]);
  if (!match?.[3]) return null;
  const column = match[1].length + 1 + match[2].length;
  const selected = stripBorders(match[3]);
  const numbered = NUMBERED.test(selected);

  // The other options start their label in the marked one's column. A numbered list may have
  // descriptions and gaps between them; an unnumbered one is a plain block of rows.
  const options = [selected];
  let last = marked;
  for (const step of [-1, 1]) {
    for (let row = marked + step; row >= 0 && row < rows.length; row += step) {
      const label = labelAt(rows, row, column);
      const isOption = label !== null && (!numbered || NUMBERED.test(label));
      if (!isOption && !numbered) break;
      if (!isOption) continue;
      if (step < 0) options.unshift(label);
      else { options.push(label); last = row; }
    }
  }
  if (options.length < 2) return null;

  // Below the list only its last option's own text and key hints: anything else (a status line under a
  // composer, exit text, a relaunched CLI) means these rows are not waiting for a choice.
  let hasMenuFooter = false;
  let inOption = true;
  for (let row = last + 1; row < rows.length; row++) {
    if (isBlank(rows[row])) { inOption = false; continue; }
    const kind = hintKind(stripBorders(rows[row]));
    if (kind === 'menu') hasMenuFooter = true;
    if (!kind && !(inOption && !stripBorders(rows[row].slice(0, column)))) return null;
    if (kind) inOption = false;
  }
  return numbered || hasMenuFooter ? options.join(' / ') : null;
}
