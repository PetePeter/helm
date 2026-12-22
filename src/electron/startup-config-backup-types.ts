import type { FileHandle } from 'node:fs/promises';
import type { Writable } from 'node:stream';

export interface StartupConfigBackupRoot {
  /** Existing config directory, or a symlink that must be recorded without following. */
  path: string;
  /** Safe, forward-slash path used inside the archive. */
  archivePath: string;
  /** Exclude the legacy restore-points directory directly under this config root. */
  excludeRestorePoints?: boolean;
  /** Traverse a root symlink's directory contents, while keeping its link in the manifest. */
  followRootLinkContents?: boolean;
}

export type StartupConfigBackupEntryKind = 'file' | 'directory' | 'symlink';

export interface StartupConfigBackupEntry {
  kind: StartupConfigBackupEntryKind;
  sourcePath: string;
  archivePath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  target?: string;
}

export type StartupConfigBackupRoots =
  | readonly StartupConfigBackupRoot[]
  | (() => readonly StartupConfigBackupRoot[] | Promise<readonly StartupConfigBackupRoot[]>);

export interface StartupConfigBackupProgress {
  stage: 'scan' | 'write' | 'verify' | 'file-complete' | 'done';
  attempt: number;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  sourcePath?: string;
}

export interface StartupConfigBackupOptions {
  backupRoot: string;
  roots: StartupConfigBackupRoots;
  version: string;
  keep?: number;
  /** ZIP32 cap, including local and central directory overhead. */
  maxPartBytes?: number;
  /** ZIP32 cap includes the manifest entry in part one. */
  maxEntriesPerPart?: number;
  retryAttempts?: number;
  retryDelayMs?: number;
  now?: () => Date;
  signal?: AbortSignal;
  onProgress?: (progress: StartupConfigBackupProgress) => void;
}

export interface StartupConfigBackupDurability {
  /** Flush a completed backup file before publishing the set. */
  syncFile?: (path: string) => Promise<void>;
  /** Flush a directory entry where the platform supports directory handles. */
  syncDirectory?: (path: string) => Promise<void>;
}

export interface StartupConfigBackupResult {
  backupCreated: boolean;
  backupDirectory?: string;
  attempts: number;
  error?: string;
  userMessage?: string;
  warning?: string;
}

export interface StartupConfigBackupDependencies extends StartupConfigBackupDurability {
  getFreeSpaceBytes?: (path: string) => Promise<number>;
  getFileSize?: (path: string) => number;
  openSource?: (path: string) => Promise<FileHandle>;
  createOutput?: (path: string) => Writable;
  verifyZipPart?: (path: string, expected?: readonly StartupConfigBackupZipEntry[]) => Promise<void>;
  invalidateLastBackupVersion?: (markerPath: string) => Promise<void>;
  writeLastBackupVersion?: (markerPath: string, version: string) => Promise<void>;
  retainBackupSets?: (root: string, keep: number, preservePath?: string) => Promise<void>;
  wait?: (milliseconds: number) => Promise<void>;
}

export interface StartupConfigBackupZipEntry {
  name: string;
  size: number;
  crc32: number;
}

export interface StartupConfigBackupManifest {
  format: 'helm-config-backup-v1';
  previousVersion: string;
  currentVersion: string;
  createdAt: string;
  parts: string[];
  links: Array<{ path: string; target: string }>;
}
