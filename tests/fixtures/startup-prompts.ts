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

/** Codex 0.178.0's trust prompt, wording as seen in UAT round 4 (layout rebuilt; no path on screen). */
export const codex178FolderTrust = [
  ' Trust this folder?',
  '',
  ' Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run',
  ' code automatically, even without a model request. Continue only if you trust these files. Your trust',
  ' decision will be saved.',
  '',
  ' \u203a 1. Trust and continue',
  '   2. Back to Agent Command Center',
  '',
  ' enter continue \u00b7 esc back \u00b7 ctrl+c quit',
].join('\r\n');

/** Claude Code 2.1.354's trust prompt, wording as seen in UAT round 4. */
export const claude2FolderTrust = [
  ' Trust this folder?',
  ' X:\\repo',
  ' Files here can run code without asking. Learn more',
  '',
  ' \u276f No, exit',
  '   Yes, I trust this folder',
  '',
  ' enter to confirm \u00b7 esc to cancel',
].join('\r\n');

/** A start-up menu no rule knows. */
export const unknownChoice = [
  ' Welcome. How do you want to continue?',
  '',
  ' > 1. Sign in with your account',
  '      Usage included with your plan',
  '',
  '   2. Provide your own API key',
  '      Pay for what you use',
  '',
  ' Press enter to continue',
].join('\r\n');

/** Claude Code at rest, recorded from a live session (content replaced). */
export const claudeIdleScreen = [
  '\u25cf Pick one:',
  '',
  '  1. Trust and keep going',
  '  2. Stop here',
  '',
  '\u2500'.repeat(100),
  '\u276f ',
  '\u2500'.repeat(100),
  '  CTX 20% 201k/1m',
  '  \u23f5\u23f5 bypass permissions on (shift+tab to cycle) \u00b7 esc to interrupt',
  '',
].join('\r\n');

/** Codex at rest: composer, then its status line. Rebuilt, not a recording. */
export const codexIdleScreen = [
  '\u2022 Pick one:',
  '',
  '  1. Trust and keep going',
  '  2. Stop here',
  '',
  '\u203a Ask Codex to do anything',
  '',
  '  gpt-5 high \u00b7 90% context left \u00b7 X:\\repo',
].join('\r\n');

/** A resumed Codex whose conversation quotes its trust option just above the idle composer. Rebuilt. */
export const codexResumedQuotingTrust = [
  '\u203a What do I pick in the trust prompt?',
  '',
  '\u2022 Pick "Trust and continue".',
  '',
  '\u203a Ask Codex to do anything',
  '',
  '  gpt-5 high \u00b7 90% context left \u00b7 X:\\repo',
].join('\r\n');

/** Copilot CLI 1.0.97 asking to run a command, wording as seen in UAT round 4. */
export const copilotCommandApproval = [
  ' Do you want to run this command?',
  '',
  ' \u276f 1. Yes',
  '   2. Yes, and don\'t ask again for `mkdir` in this repo (X:\\repo.helm-worktrees\\w1)',
  '   3. No, and tell Copilot what to do differently (Esc to stop)',
  '',
  ' \u2191/\u2193 to navigate \u00b7 enter to select \u00b7 esc to cancel',
].join('\r\n');
