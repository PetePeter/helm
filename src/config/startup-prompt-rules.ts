/**
 * Startup prompt rules Helm ships: the one place that knows what a CLI's blocking first screen
 * looks like (session/startup-prompt-watcher.ts) and how to accept a folder-trust prompt.
 *
 * The watcher matches against what the terminal shows now (its rendered rows), so a prompt already
 * answered and repainted or scrolled away never matches. Each current rule names an option label
 * only that dialog shows.
 */
import type { CliTypeConfig, StartupPromptRule } from './loader.js';
import type { HookProvider } from '../session/hooks/hook-normaliser.js';

/** Older Claude Code and Copilot CLI wording; ends its line, so it never matched under options. Kept for seeded configs. */
export const LEGACY_TRUST_FOLDER_PROMPT: StartupPromptRule = {
  regex: 'do\\s+you\\s+trust\\s+the\\s+files\\s+in\\s+this\\s+folder\\?',
};

const LEGACY_CODEX_PROMPTS: StartupPromptRule[] = [
  { regex: 'do\\s+you\\s+trust\\s+the\\s+contents\\s+of\\s+this\\s+directory\\?' },
  { regex: 'allow\\s+Codex\\s+to\\s+work\\s+in\\s+this\\s+folder' },
];

const ARROW_DOWN = '\x1b[B';
export const ENTER = '\r';

/**
 * How to accept a CLI's folder-trust dialog with the affirmative trust option. The answer is
 * judged on the rendered screen: Enter goes only once the option row carrying `selectedMarker` reads
 * as `acceptOption` (UAT U14b: an arrow sent on the dialog's first paint was lost, and the Enter then
 * confirmed "No, exit").
 */
export interface FolderTrustPrompt {
  provider: HookProvider;
  rule: StartupPromptRule;
  /** Case-insensitive regex for the dialog's own first row, borders stripped: what stands above it is not the dialog. */
  title: string;
  /** The dialog shows which folder it asks about; false for one that never does (Codex). */
  namesFolder: boolean;
  /** Case-insensitive regex for the accept option's label, as it reads after the cursor glyph. */
  acceptOption: string;
  /** The cursor glyphs that can mark the selected option row, one character each. */
  selectedMarker: string;
  /** Rules earlier releases shipped for this dialog; `rule` replaces them in a seeded config. */
  supersededRules?: readonly string[];
  /** Steps the cursor toward the accept option. Absent: the accept option is the default and Helm never moves. */
  moveKey?: string;
}

/**
 * Claude Code: "Quick safety check: Is this a project you created or one you trust? …", cursor on
 * "No, exit", then "Yes, I trust this folder" (seen in the factory UAT sandbox; both labels are in
 * ~/.local/bin/claude.exe). There is no session-only option and no flag that skips only this dialog.
 */
export const CLAUDE_FOLDER_TRUST: FolderTrustPrompt = {
  provider: 'claude',
  rule: { regex: 'yes,\\s+i\\s+trust\\s+this\\s+folder' },
  title: '^(trust\\s+this\\s+folder\\?|accessing\\s+workspace:)$',
  namesFolder: true,
  acceptOption: '^(\\d+\\.\\s+)?yes,\\s+i\\s+trust\\s+this\\s+folder',
  selectedMarker: '\u276f',
  moveKey: ARROW_DOWN,
};

/**
 * Codex: "Trust this folder? Codex can read, edit, and run files here … Your trust decision will be
 * saved." 0.163.0 offered "Trust and continue", "Open restricted", …, "Quit"; 0.178.0 offers "Trust and
 * continue" and "Back to Agent Command Center". The rule anchors on the one label both have. Claude
 * Code asks "Trust this folder?" too, with "No, exit" marked, so the question must never be the
 * anchor. No CLI flag trusts a folder for one run.
 */
export const CODEX_FOLDER_TRUST: FolderTrustPrompt = {
  provider: 'codex',
  rule: { regex: 'trust\\s+and\\s+continue' },
  title: '^trust\\s+this\\s+folder\\?$',
  namesFolder: false,
  supersededRules: ['open\\s+restricted'],
  acceptOption: '^(\\d+\\.\\s+)?trust\\s+and\\s+continue$',
  selectedMarker: '\u203a>',
  moveKey: '\x1b[A',
};

/**
 * Copilot CLI (@github/copilot 0.0.411, index.js): "Confirm folder trust" / "Do you trust the files in
 * this folder?", options "Yes", "Yes, and remember this folder for future sessions", "No". The first,
 * "Yes", holds for this session only and leaves trusted_folders in ~/.copilot/config.json alone.
 */
export const COPILOT_FOLDER_TRUST: FolderTrustPrompt = {
  provider: 'copilot',
  rule: { regex: 'remember\\s+this\\s+folder\\s+for\\s+future\\s+sessions' },
  title: '^(confirm\\s+folder\\s+trust|do\\s+you\\s+trust\\s+the\\s+files\\s+in\\s+this\\s+folder\\?)$',
  namesFolder: true,
  acceptOption: '^yes$',
  selectedMarker: '\u276f',
};

export const FOLDER_TRUST_PROMPTS: readonly FolderTrustPrompt[] = [CLAUDE_FOLDER_TRUST, CODEX_FOLDER_TRUST, COPILOT_FOLDER_TRUST];

const LEGACY_PROMPTS: Record<FolderTrustPrompt['provider'], StartupPromptRule[]> = {
  claude: [LEGACY_TRUST_FOLDER_PROMPT],
  codex: LEGACY_CODEX_PROMPTS,
  copilot: [{ regex: 'confirm\\s+folder\\s+trust' }, LEGACY_TRUST_FOLDER_PROMPT],
};

export const BUILT_IN_STARTUP_PROMPTS: Record<'claude' | 'codex' | 'copilot', StartupPromptRule[]> = {
  claude: [...LEGACY_PROMPTS.claude, CLAUDE_FOLDER_TRUST.rule],
  codex: [...LEGACY_PROMPTS.codex, CODEX_FOLDER_TRUST.rule],
  copilot: [...LEGACY_PROMPTS.copilot, COPILOT_FOLDER_TRUST.rule],
};

/**
 * For a CLI type without a provider: the dialogs that show their folder. Which CLI it runs is unknown, so
 * only a dialog that proves what it asks about can be answered there.
 */
export const UNMAPPED_STARTUP_PROMPTS: StartupPromptRule[] = FOLDER_TRUST_PROMPTS.filter(prompt => prompt.namesFolder).map(prompt => prompt.rule);

/** The folder-trust prompt a provider's CLI shows under `rule`, or undefined. */
export function folderTrustPromptFor(provider: HookProvider | null | undefined, rule: string): FolderTrustPrompt | undefined {
  return FOLDER_TRUST_PROMPTS.find(prompt => prompt.rule.regex === rule && (provider ? prompt.provider === provider : prompt.namesFolder));
}

const SUPERSEDED_TAIL = '[\\s\\S]{0,300}';

/**
 * A seeded config never gets new shipped defaults, so a list still holding only shipped legacy wording
 * would miss the CLI's current prompt. Add the current rule beside it; a list the user emptied or
 * wrote themselves is theirs.
 */
export function upgradeShippedStartupPrompts(config: CliTypeConfig): boolean {
  const rules = config.startupPrompts;
  const current = FOLDER_TRUST_PROMPTS.find(prompt => prompt.provider === config.provider);
  if (!Array.isArray(rules) || !current) return false;
  // Earlier releases shipped the current rule with a trailing window (match had to end the output).
  const replaced = current.supersededRules ?? [];
  const old = [...replaced, ...[current.rule.regex, ...replaced].map(regex => `${regex}${SUPERSEDED_TAIL}`)];
  const superseded = rules.findIndex(entry => old.includes(entry?.regex));
  if (superseded >= 0 && !rules.some(entry => entry?.regex === current.rule.regex)) {
    rules[superseded] = { ...current.rule };
    return true;
  }
  const has = (rule: StartupPromptRule) => rules.some(entry => entry?.regex === rule.regex);
  if (!LEGACY_PROMPTS[current.provider].some(has) || has(current.rule)) return false;
  rules.push({ ...current.rule });
  return true;
}
