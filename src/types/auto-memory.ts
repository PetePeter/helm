export interface AutoMemorySettings {
  autoRecall: boolean;
  ideaPrompt: boolean;
}

export const DEFAULT_AUTO_MEMORY_SETTINGS: AutoMemorySettings = {
  autoRecall: true,
  ideaPrompt: true,
};

export type AutoMemoryState =
  | { success: true; settings: AutoMemorySettings }
  | { success: false; error: string };
