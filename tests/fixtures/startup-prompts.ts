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
