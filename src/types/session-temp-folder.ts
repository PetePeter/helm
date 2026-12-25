/** Settings > Session temp folder (docs/session-temp-folder.md). */
export interface SessionTempFolderStatus {
  /** The folder the setting names now; it changes only at a start. */
  path: string;
  isDefault: boolean;
  /** Why it cannot be used in this run. */
  unavailable?: string;
  /** What the next start changes to. */
  next?: { path: string; isDefault: boolean; withoutOld: boolean };
  /** Why the last start did not move to `next`. */
  problem?: string;
  /** Old places that still hold files. */
  old: string[];
}

export interface SessionTempFolderResult {
  success: boolean;
  status: SessionTempFolderStatus;
  error?: string;
}
