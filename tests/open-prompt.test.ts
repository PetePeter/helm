/** An open prompt is known by its shape on the rendered screen; ordinary CLI screens must never look like one. */
import { describe, expect, it } from 'vitest';
import { findOpenPrompt } from '../src/session/open-prompt.js';
import { TerminalScreenBuffer } from '../src/session/terminal-screen-buffer.js';
import { CLAUDE_TRUST_CAPTURE_SIZE, claudeTrustCapture } from './fixtures/claude-folder-trust-capture.js';
import {
  claude2FolderTrust, claudeIdleScreen, cliMainScreen, codex178FolderTrust, codexIdleScreen, copilotCommandApproval, knownStartupPromptText, unknownChoice,
} from './fixtures/startup-prompts.js';

async function render(bytes: string, size = { cols: 120, rows: 40 }) {
  const screens = new TerminalScreenBuffer();
  screens.attach('s', size);
  screens.append('s', bytes);
  return findOpenPrompt(await screens.viewport('s'));
}

describe('findOpenPrompt', () => {
  it.each([
    ['Codex 0.178 trust', codex178FolderTrust, '1. Trust and continue / 2. Back to Agent Command Center'],
    ['Codex 0.163 trust', knownStartupPromptText.codexFolderTrust, '1. Trust and continue / 2. Open restricted / 3. Quit'],
    ['Claude 2.1.354 trust', claude2FolderTrust, 'No, exit / Yes, I trust this folder'],
    ['a menu no rule knows, with descriptions', unknownChoice, '1. Sign in with your account / 2. Provide your own API key'],
    ['a numbered choice with no footer', 'Proceed?\r\n\u276f 1. Yes\r\n  2. No', '1. Yes / 2. No'],
  ])('sees %s', async (_name, screen, options) => {
    expect(await render(screen)).toBe(options);
  });

  it.each([['wide', copilotCommandApproval], ['narrow, its options wrapped', copilotCommandApproval
    .replace(' in this repo', '\r\n      in this repo').replace(' (Esc to stop)', '\r\n      (Esc to stop)')]])("sees Copilot's command approval, %s", async (_name, screen) => {
    const prompt = await render(screen);
    expect(prompt).toContain('1. Yes / 2. Yes, and don\'t ask again');
    expect(prompt).toContain('/ 3. No, and tell Copilot');
  });

  it("sees Claude Code's recorded trust dialog, and not the screen after it", async () => {
    // The recording holds the option rows only; the footer is what proves an unnumbered list is a menu.
    const footer = `\x1b[${CLAUDE_TRUST_CAPTURE_SIZE.rows};1H Enter to confirm \u00b7 Esc to cancel`;
    expect(await render(claudeTrustCapture.dialog + footer, CLAUDE_TRUST_CAPTURE_SIZE)).toContain('Yes, I trust this folder');
    expect(await render(claudeTrustCapture.dialog + claudeTrustCapture.answered, CLAUDE_TRUST_CAPTURE_SIZE)).toBeNull();
  });

  it('sees it with the cursor on the last option, in a border, and with a footer that wrapped', async () => {
    const bordered = ['\u256d\u2500\u2500\u256e', '\u2502 Continue?', '\u2502   Yes', '\u2502 \u276f No', '\u2502',
      '\u2502 \u2191/\u2193 to move \u00b7 enter to select', '\u2502 esc to cancel', '\u2570\u2500\u2500\u256f'].join('\r\n');
    expect(await render(bordered)).toMatch(/Yes \/ No$/);
  });

  it.each([
    ['Claude at rest under a numbered answer', claudeIdleScreen],
    ['Codex at rest under a numbered answer', codexIdleScreen],
    ["a CLI's main screen", cliMainScreen],
    ['an answered or quoted prompt above the composer', `${codex178FolderTrust}\r\n\r\n${codexIdleScreen}`],
    ["the same above Claude's composer", `${claude2FolderTrust}\r\n\r\n${claudeIdleScreen}`],
    ['an approval above an empty composer', `${copilotCommandApproval}\r\n\r\n\u276f `],
    ['a dead dialog above exit text', `${codex178FolderTrust}\r\n\r\nGoodbye.`],
    ['a numbered draft in the Codex composer', '\u203a 1. first do this\r\n  2. then that\r\n\r\n  gpt-5 high \u00b7 90% context left'],
    ['a numbered draft in the Claude composer', claudeIdleScreen.replace('\u276f ', '\u276f 1. first do this\r\n  2. then that')],
    ['a multi-line draft over a send hint', '\u276f fix the bug\r\n  and the test\r\n\r\n  enter to send \u00b7 esc to clear'],
    ['prose about the enter key', '> one\r\n  two\r\n\r\nPress enter to continue once you have read the whole file above'],
    ['a pager line with no options', 'some output\r\n\r\nPress enter to continue'],
    ['a shell prompt', 'X:\\repo>echo done\r\ndone\r\n\r\nX:\\repo>'],
    ['an empty screen', ''],
  ])('does not see %s', async (_name, screen) => {
    expect(await render(screen)).toBeNull();
  });
});
