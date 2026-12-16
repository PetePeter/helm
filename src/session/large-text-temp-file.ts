import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { logger } from '../utils/logger.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getTempDir } from '../utils/app-paths.js';

const DEFAULT_LARGE_TEXT_THRESHOLD = 1024;
const FILE_PREFIX = 'helm-large-text-';
/** How long a large-text file outlives its delivery: long enough for a slow or queued recipient to read it. */
/** Tells the recipient not to try: a worktree-confined CLI cannot delete outside its dir. */
export const LARGE_TEXT_CLEANUP_LINE = 'Helm deletes this file itself; do not delete it.';
export const LARGE_TEXT_TTL_MS = 24 * 60 * 60 * 1000;

export function getLargeTextThreshold(): number {
  const configured = process.env.HELM_LARGE_TEXT_TEMP_FILE_THRESHOLD;
  if (configured === undefined) return DEFAULT_LARGE_TEXT_THRESHOLD;
  const parsed = Number(configured);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LARGE_TEXT_THRESHOLD;
}

export function shouldSendLargeTextAsTempFile(enabled: boolean | undefined, text: string): boolean {
  return enabled === true && text.length >= getLargeTextThreshold();
}

export function writeLargeTextTempFile(text: string, label: string): string {
  // The shared temp resolver, so a sandbox's large-text files stay in the sandbox.
  const tmpDir = getTempDir('');
  if (!existsSync(tmpDir)) {
    mkdirSync(tmpDir, { recursive: true });
  }

  const safeLabel = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'message';
  const tempPath = join(tmpDir, `${FILE_PREFIX}${safeLabel}-${Date.now()}-${randomUUID().slice(0, 8)}.md`);
  writeFileSync(tempPath, text, 'utf8');
  return tempPath;
}

export function buildLargeTextTempFileNotice(tempPath: string, label: string): string {
  return [
    `A large ${label} was written to a Helm temp file.`,
    `Read the full file at: ${tempPath}`,
    // Last line on purpose: the delivery appends its directive with no separator, so the path must not end the notice.
    LARGE_TEXT_CLEANUP_LINE,
  ].join('\n');
}

/**
 * Helm deletes its own large-text files once they are past the TTL. The recipient is not asked to:
 * a session confined to a worktree cannot touch files outside it and would waste a turn trying.
 * Only Helm's large-text files are touched; the temp dir is shared. Returns how many were deleted.
 */
export function sweepLargeTextTempFiles(options: { dir?: string; maxAgeMs?: number; now?: number } = {}): number {
  const dir = options.dir ?? getTempDir('');
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? LARGE_TEXT_TTL_MS);
  if (!existsSync(dir)) return 0;
  let deleted = 0;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(FILE_PREFIX)) continue;
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs >= cutoff) continue;
      unlinkSync(path);
      deleted++;
    } catch (error) {
      logger.warn(`[LargeText] Could not sweep ${path}: ${error}`);
    }
  }
  return deleted;
}
