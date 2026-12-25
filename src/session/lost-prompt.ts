/**
 * What to do about a first prompt that no submit hook confirmed. Codex can lose what is typed while it starts
 * (P-3141: 68 of 138 starts), all of it or all but the last few characters. Typing a prompt twice is worse
 * than losing it, so it is typed again only when every sign says it is gone. Pure: judged on the rendered rows, scrollback included.
 */
import { composerRows, showsBusyHint } from './open-prompt.js';
import type { RecoveryChoice } from './delivery-verification.js';

/** Rows to judge: a turn that was quick to answer has pushed its prompt off the visible screen. */
export const LOST_PROMPT_SCREEN_LINES = 500;
/** How much of the prompt's start identifies it: short enough to survive on a narrow screen. */
const OPENING_CHARS = 40;

/** What Codex shows in its empty input box (recorded with 0.178.0): on plain rows it reads as typed text. */
const EMPTY_BOX_TEXT = 'Ask Codex to do anything';

/** What Codex shows for a long paste; it numbers a second one of the same length (both read in 0.178.0). */
const PASTE_STAND_IN = /^\[Pasted Content \d+ chars\](?: #\d+)?$/;

/** Wrapping puts a break anywhere, so all white space goes. */
const squash = (text: string): string => text.replace(/\s+/g, '');

export function chooseLostPromptRecovery(input: {
  rows: readonly string[];
  prompt: string;
  /** False when a turn may have begun, or when this session's hooks could not tell. */
  mayRetype: boolean;
}): RecoveryChoice {
  const composer = composerRows(input.rows);
  if (!composer) return 'submit';
  const prompt = squash(input.prompt);
  const shown = composer.join('');
  const typed = shown === EMPTY_BOX_TEXT ? '' : squash(shown);
  // Only what is surely this prompt gets an Enter: all of it, or several rows of one too tall for the box. Else
  // it is the user's own draft, or a last bit of the prompt, which would start a turn about nothing.
  if (typed) {
    const isPrompt = typed === prompt || PASTE_STAND_IN.test(shown) || (composer.length > 1 && prompt.includes(typed));
    return isPrompt ? 'submit' : 'nothing';
  }
  if (!input.mayRetype || showsBusyHint(input.rows)) return 'submit';
  return squash(input.rows.join('')).includes(prompt.slice(0, OPENING_CHARS)) ? 'submit' : 'text';
}
