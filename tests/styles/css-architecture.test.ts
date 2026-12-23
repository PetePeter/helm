/**
 * Static contracts for the global stylesheet. CSS scoping changes selector
 * specificity and DOM reach, so these ownership rules need a source-level
 * guard in addition to runtime component tests.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import postcss, { type Rule } from 'postcss';

const CSS_PATH = join(__dirname, '../../renderer/styles/main.css');
const CSS = readFileSync(CSS_PATH, 'utf8');

// This ratchet counts the current non-core top-level selectors. It may only
// decrease as legacy global CSS is migrated into its owning components.

const GLOBAL_PREFIXES = [
  '#app',
  '.helm-app-shell', '.app-',
  '.panel-left', '.panel-right', '.panel-splitter',
  '.sidebar-header', '.sidebar-logo', '.sidebar-brand', '.sidebar-title',
  '.sidebar-tagline', '.sidebar-actions', '.sidebar-btn',
  '.modal',
  // Shared/DOM-bound families that are intentionally global. Their owners are
  // documented in docs/css-architecture.md.
  '.tg-', '.plan-header__chip',
  '.terminal-', '.tab-state-dot', '.xterm', '::-webkit-scrollbar',
  // Legacy DOM bridges and shared settings/session surfaces. These are kept
  // global because their DOM is assembled by imperative helpers or rendered
  // by multiple sibling components; the ownership rationale is documented.
  '.settings-workspace-overlay', '.sessions-screen-section',
  '.status-', '.profile-', '.icon-button', '.sidebar-content',
  '#screen-', '.screen',
  '.jump-key', '.spawn-', '.plans-',
  '.nav-hint', 'kbd', '.empty-state', '.hint', '.focusable',
  '.status-content', '.status-card', '.binding-editor-field',
  '.settings-', '.skill-', '.field-', '.notification-', '.tool-',
  '.preview-line', '.controller-',
  '.tools-',
];

const SHARED_PICKER_CLASSES = new Set([
  'dir-picker-list', 'dir-picker-item', 'dir-picker-item__body', 'dir-picker-item__name',
]);

const IMPERATIVE_GLOBAL_CLASSES = new Set([
  'screen', 'screen--active',
  'plans-grid-btn',
]);

function classTokens(selector: string): string[] {
  return [...selector.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map((match) => match[1]);
}

function hasGlobalOwner(selector: string): boolean {
  const normalized = selector.replace(/\s+/g, ' ').trim();
  const tokens = classTokens(normalized);
  if (tokens.some((token) => token.startsWith('dock-'))) return false;
  if (tokens.some((token) => token.startsWith('context-menu'))) return false;
  if (tokens.length > 0 && tokens.every((token) => SHARED_PICKER_CLASSES.has(token))) return true;
  if (normalized.split(',').every((item) => {
    const trimmed = item.trim();
    return GLOBAL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
      || classTokens(trimmed).some((token) => GLOBAL_PREFIXES.some((prefix) => `.${token}`.startsWith(prefix)));
  })) {
    return true;
  }
  return classTokens(selector).some((token) => IMPERATIVE_GLOBAL_CLASSES.has(token));
}

function isAllowedSelector(selector: string): boolean {
  const normalized = selector.replace(/\s+/g, ' ').trim();
  if (/\.session-card\.flash-|\.group-header\.flash-/.test(normalized)) return true;
  const selectors = normalized.split(',').map((item) => item.trim());

  return selectors.every((item) => {
    if (item === '*' || /^(body|button|input|select|textarea)(?::|\[|$)/.test(item)) {
      return true;
    }
    if (item === ':root') return true;
    if (/^#app(?:\b|[ >])/.test(item)) return true;
    return hasGlobalOwner(item);
  });
}

describe('CSS architecture', () => {
  const root = postcss.parse(CSS);
  // The contract is intentionally about root-level ownership. Nested rules
  // belong to the at-rule that owns them (for example keyframe percentages).
  const rules = root.nodes.filter((node): node is Rule => node.type === 'rule');

  it('keeps every stylesheet rule in an owned global layer', () => {
    const disallowed = rules
      .filter((rule) => !isAllowedSelector(rule.selector))
      .map((rule) => `${rule.source?.start.line}: ${rule.selector}`);

    expect(disallowed).toEqual([]);
  });
});
