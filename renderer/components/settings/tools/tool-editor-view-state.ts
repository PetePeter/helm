/**
 * Where the user is in the tool editor: tab, open sections and scroll per tab.
 * Module state, so it outlives the editor (switching tools, reopening Settings
 * in the same app run) — that is what lets two tools be compared with ▲▼ in
 * the list. In memory only; never persisted.
 */
import { reactive } from 'vue';

export const toolEditorViewState = reactive({
  /** The tab the user last chose. Kept even while the selected tool lacks it. */
  tab: 'basics',
  /** Open collapsible sections, as `<tab>:<section>` ids. */
  open: [] as string[],
  /** Scroll offset per tab id. */
  scroll: {} as Record<string, number>,
});

/**
 * Cross-page hand-off: Roles → "Open tool" sets the tool to select, and the Tools page
 * takes it when it mounts. A one-shot request, not remembered state.
 */
export const toolsNavRequest = reactive({ selectKey: null as string | null });

export function resetToolEditorViewState(): void {
  toolEditorViewState.tab = 'basics';
  toolEditorViewState.open = [];
  toolEditorViewState.scroll = {};
}
