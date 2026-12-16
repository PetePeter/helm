/**
 * Startup prompt rules Helm ships: the one place that knows what a CLI's
 * blocking first screen looks like (see session/startup-prompt-watcher.ts).
 */
import type { CliTypeConfig, StartupPromptRule } from './loader.js';

/** Older Claude Code (and Copilot CLI) folder-trust wording. */
export const LEGACY_TRUST_FOLDER_PROMPT: StartupPromptRule = {
  regex: 'do\\s+you\\s+trust\\s+the\\s+files\\s+in\\s+this\\s+folder\\?',
};

/**
 * Claude Code's folder-trust prompt: "Quick safety check … > No, exit / Yes, I trust this folder /
 * Enter to confirm". Its question sits above the options, so the rule runs from the accept option
 * through the footer line: the watcher only counts a match that ends the output, which is how it
 * tells the live prompt from one already answered and scrolled past.
 */
export const CLAUDE_FOLDER_TRUST_PROMPT: StartupPromptRule = {
  regex: 'yes,\\s+i\\s+trust\\s+this\\s+folder[\\s\\S]{0,200}?enter\\s+to\\s+confirm[^\\n]*',
};

/** Accepts CLAUDE_FOLDER_TRUST_PROMPT: the cursor starts on "No, exit", one step down is "Yes". Each is its own keypress. */
export const CLAUDE_FOLDER_TRUST_ACCEPT_KEYS: readonly string[] = ['\x1b[B', '\r'];

export const BUILT_IN_STARTUP_PROMPTS: Record<'claude' | 'codex' | 'copilot', StartupPromptRule[]> = {
  claude: [LEGACY_TRUST_FOLDER_PROMPT, CLAUDE_FOLDER_TRUST_PROMPT],
  codex: [
    { regex: 'do\\s+you\\s+trust\\s+the\\s+contents\\s+of\\s+this\\s+directory\\?' },
    { regex: 'allow\\s+Codex\\s+to\\s+work\\s+in\\s+this\\s+folder' },
  ],
  copilot: [
    { regex: 'confirm\\s+folder\\s+trust' },
    LEGACY_TRUST_FOLDER_PROMPT,
  ],
};

/**
 * A seeded config never gets new shipped defaults, so a Claude list still holding only the old wording
 * would miss the current prompt. Add the current rule beside it; a list the user emptied or rewrote is theirs.
 */
export function upgradeClaudeTrustRule(config: CliTypeConfig): boolean {
  const rules = config.startupPrompts;
  if (!Array.isArray(rules)) return false;
  const has = (rule: StartupPromptRule) => rules.some(entry => entry?.regex === rule.regex);
  if (config.provider !== 'claude' || !has(LEGACY_TRUST_FOLDER_PROMPT) || has(CLAUDE_FOLDER_TRUST_PROMPT)) return false;
  rules.push({ ...CLAUDE_FOLDER_TRUST_PROMPT });
  return true;
}
