// Known text, not raw capture; verify live.
export const knownStartupPromptText = {
  claudeCode: 'Do you trust the files in this folder?',
  // Current Claude Code folder trust, as the UAT sandbox showed it: question above, options, footer last.
  claudeFolderTrust: [
    ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known',
    ' open source project, or work from your team). If not, take a moment to review what\'s in this folder first.',
    '',
    ' Claude Code\'ll be able to read, edit, and execute files here.',
    '',
    ' \u276f 1. No, exit',
    '   2. Yes, I trust this folder',
    '',
    ' Enter to confirm \u00b7 Esc to cancel',
  ].join('\r\n'),
  // Codex 0.163.0 (codex.exe strings): title, body, then options in this order.
  codexFolderTrust: [
    ' Trust this folder?',
    ' Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run',
    ' code automatically, even without a model request. Continue only if you trust these files. Your trust',
    ' decision will be saved.',
    '',
    ' \u203a 1. Trust and continue',
    '   2. Open restricted',
    '   3. Quit',
    '',
    ' Press enter to continue',
  ].join('\r\n'),
  // Copilot CLI 0.0.411 (index.js): bordered dialog, "Yes" first.
  copilotFolderTrust: [
    '\u256d\u2500\u2500\u2500\u2500\u256e',
    '\u2502 Confirm folder trust',
    '\u2502 Do you trust the files in this folder?',
    '\u2502 X:\\repo.helm-worktrees\\w1',
    '\u2502 \u276f Yes',
    '\u2502   Yes, and remember this folder for future sessions',
    '\u2502   No (Esc)',
    '\u2570\u2500\u2500\u2500\u2500\u256f',
  ].join('\r\n'),
  codexTrust: 'Do you trust the contents of this directory?',
  codexAllow: 'Allow Codex to work in this folder',
  copilotConfirm: 'Confirm folder trust',
  copilotTrust: 'Do you trust the files in this folder?',
} as const;

export function ansiSplit(text: string): [string, string] {
  const splitAt = Math.floor(text.length / 2);
  return [`\x1b[33m${text.slice(0, splitAt)}`, `${text.slice(splitAt)}\x1b[0m`];
}

export function ansiEscapeSplitInsideText(text: string): [string, string] {
  const splitAt = text.indexOf('trust') + 2;
  return [`${text.slice(0, splitAt)}\x1b[3`, `3m${text.slice(splitAt)}\x1b[0m`];
}

/** What a CLI paints once past its trust prompt: it clears the dialog and draws its own screen. */
export const cliMainScreen = `\x1b[H\x1b[2J\r\n Welcome!\r\n${' cwd: X:\\repo.helm-worktrees\\w1  \u00b7  tips and status line\r\n'.repeat(8)}> `;
