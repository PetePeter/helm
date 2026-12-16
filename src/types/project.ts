/** A project is a folder identified by its canonical path, with optional alternate paths. */
export interface ProjectRecord {
  /** Unique identifier (UUID v4). */
  id: string;
  /** User-facing project label, typically the folder tail name. */
  name: string;
  /** Normalized canonical folder path for this project. */
  canonicalPath: string;
  /** Additional normalized paths associated with this project. */
  alternatePaths?: string[];
  createdAt: number;
  updatedAt: number;
  /** Maximum age of readable Mess entries. Defaults to 30 days. */
  messRetentionDays?: number;
  /** Keep this project's memories out of other projects' search. Absent = shared. */
  memoryPrivate?: boolean;
  /** Keep this project out of the phone's project picker. Absent = visible. */
  hiddenFromPicker?: boolean;
}

export interface MessProjectSettings {
  messRetentionDays: number;
}

export const DEFAULT_MESS_RETENTION_DAYS = 30;

/** Resolve optional persisted project settings without mutating the project record. */
export function getMessProjectSettings(project: Pick<ProjectRecord, 'messRetentionDays'>): MessProjectSettings {
  return {
    messRetentionDays: positiveFiniteInteger(project.messRetentionDays, DEFAULT_MESS_RETENTION_DAYS),
  };
}

function positiveFiniteInteger(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value !== undefined && value > 0 ? Math.floor(value) : fallback;
}
