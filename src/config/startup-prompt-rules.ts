/**
 * Startup prompt rules Helm ships: the one place that knows what a CLI's blocking first screen
 * looks like (session/startup-prompt-watcher.ts) and how to accept a folder-trust prompt.
 *
 * The watcher only counts a match that ends the output — that is how it tells the live prompt
 * from one already answered and scrolled past. A folder-trust dialog puts its question above its
 * options, so each current rule anchors on an option label and runs on through a short window
 * (the remaining options and the key hints) to the end.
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
const ENTER = '\r';

export interface FolderTrustPrompt {
  provider: HookProvider;
  rule: StartupPromptRule;
  /** Picks the least persistent "yes" the CLI offers. Each string is its own keypress. */
  acceptKeys: readonly string[];
}

/**
 * Claude Code: "Quick safety check: Is this a project you created or one you trust? …", cursor on
 * "No, exit", then "Yes, I trust this folder" (seen in the factory UAT sandbox; both labels are in
 * ~/.local/bin/claude.exe). There is no session-only option and no flag that skips only this dialog.
 */
export const CLAUDE_FOLDER_TRUST: FolderTrustPrompt = {
  provider: 'claude',
  rule: { regex: 'yes,\\s+i\\s+trust\\s+this\\s+folder[\\s\\S]{0,300}' },
  acceptKeys: [ARROW_DOWN, ENTER],
};

/**
 * Codex (@openai/codex 0.163.0, codex.exe strings): "Trust this folder? Codex can read, edit, and run
 * files here … Your trust decision will be saved.", options "Trust and continue", "Open restricted",
 * …, "Quit". "Open restricted" is the one that saves nothing ("Opening will not change saved
 * trust."). No CLI flag trusts a folder for one run.
 */
export const CODEX_FOLDER_TRUST: FolderTrustPrompt = {
  provider: 'codex',
  rule: { regex: 'open\\s+restricted[\\s\\S]{0,300}' },
  acceptKeys: [ARROW_DOWN, ENTER],
};

/**
 * Copilot CLI (@github/copilot 0.0.411, index.js): "Confirm folder trust" / "Do you trust the files in
 * this folder?", options "Yes", "Yes, and remember this folder for future sessions", "No". The first,
 * "Yes", holds for this session only and leaves trusted_folders in ~/.copilot/config.json alone.
 */
export const COPILOT_FOLDER_TRUST: FolderTrustPrompt = {
  provider: 'copilot',
  rule: { regex: 'remember\\s+this\\s+folder\\s+for\\s+future\\s+sessions[\\s\\S]{0,300}' },
  acceptKeys: [ENTER],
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

/** The folder-trust prompt a provider's CLI shows under `rule`, or undefined. */
export function folderTrustPromptFor(provider: HookProvider | null | undefined, rule: string): FolderTrustPrompt | undefined {
  return FOLDER_TRUST_PROMPTS.find(prompt => prompt.provider === provider && prompt.rule.regex === rule);
}

/**
 * A seeded config never gets new shipped defaults, so a list still holding only shipped legacy wording
 * would miss the CLI's current prompt. Add the current rule beside it; a list the user emptied or
 * wrote themselves is theirs.
 */
export function upgradeShippedStartupPrompts(config: CliTypeConfig): boolean {
  const rules = config.startupPrompts;
  const current = FOLDER_TRUST_PROMPTS.find(prompt => prompt.provider === config.provider);
  if (!Array.isArray(rules) || !current) return false;
  const has = (rule: StartupPromptRule) => rules.some(entry => entry?.regex === rule.regex);
  if (!LEGACY_PROMPTS[current.provider].some(has) || has(current.rule)) return false;
  rules.push({ ...current.rule });
  return true;
}
