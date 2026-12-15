/**
 * ArtifactAttachmentManager — on-disk storage for binary files attached to
 * manually-created artifacts.
 *
 * Mirrors the PlanAttachmentManager pattern: files live under a config-dir
 * subdirectory, a JSON index tracks metadata, and path-traversal is guarded
 * by assertInside().
 *
 * Images are rendered inline via the existing helm-img:// protocol. Binary
 * files (non-image) are presented as metadata cards with a shell-open action.
 *
 * Nothing here may stall the main thread on the compaction-snapshot path, which
 * adds a (up to 100 MB) attachment and prunes older ones several times a day per
 * worker. So: the index is cached in memory and written on the next turn (async,
 * atomic, flushed to the device, drained on quit); a streamed add never holds the
 * file in memory; and deleting an attachment directory is a rename plus a
 * background remove — deleting a freshly written 100 MB file synchronously
 * measured up to ~2 s when antivirus was scanning it.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, open as openFile, readdir, rename as renameFile, rm, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ATTACHMENT_BYTES, type ArtifactAttachment } from '../types/artifact-attachment.js';
import { ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES, resolveSliceWindow } from './artifact-download.js';
import type { SliceWindow } from './artifact-download.js';
import { logger } from '../utils/logger.js';
import { CoalescedFlusher } from './coalesced-flusher.js';
import { atomicWriteFile, atomicWriteFileSync, sleepSync } from './persistence-utils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export { MAX_ATTACHMENT_BYTES };
const INDEX_FILE = 'index.json';

interface AttachmentIndex {
  version: 1;
  attachments: ArtifactAttachment[];
}

export interface AddAttachmentInput {
  filename: string;
  content: Buffer;
  contentType?: string;
}

/** An attachment being written chunk by chunk; it only exists (in the index) once committed. */
export interface StreamedAttachment {
  write(chunk: Buffer): Promise<void>;
  /** Finish the file and register it. Same metadata `add()` would have produced. */
  commit(): Promise<ArtifactAttachment>;
  /** Drop the partial file. Safe after a failed write or commit. */
  abort(): Promise<void>;
}

/** Directories awaiting background removal live under this prefix in the root. */
const TRASH_PREFIX = '.trash-';
/** Temp files this manager's own writes leave behind if the process dies mid-write. */
const STRAY_INDEX_TMP = /^index\.json\.\d+\.\d+\.tmp$/;
const STRAY_PART = /^[0-9a-f-]{36}(?:\.[^./\\]+)?\.\d+\.helm-part$/i;
/** A temp file younger than this may belong to a write still running. */
const STRAY_MIN_AGE_MS = 5 * 60_000;

export class ArtifactAttachmentManager {
  private readonly rootDir: string;
  private readonly indexPath: string;
  private index: AttachmentIndex | null = null;
  private indexDirty = false;
  private readonly indexFlusher: CoalescedFlusher;

  constructor(configDir: string) {
    this.rootDir = join(configDir, 'artifact-attachments');
    this.indexPath = join(this.rootDir, INDEX_FILE);
    this.indexFlusher = new CoalescedFlusher({
      hasPending: () => this.indexDirty,
      flush: () => this.flushIndexAsync(),
      flushSync: () => this.flushIndexSync(),
    }, { coalesceMs: 0, label: 'ArtifactAttachmentManager' });
  }

  /** Write the index now and wait for it (app quit). */
  drain(): Promise<void> {
    return this.indexFlusher.drain();
  }

  /** Write the index now without blocking, and resolve once it has landed. */
  flushNow(): Promise<void> {
    return this.indexFlusher.flushNow();
  }

  /**
   * Stream an attachment to disk: the compaction snapshot copies a transcript of
   * up to MAX_ATTACHMENT_BYTES, which must not be read whole onto the main thread.
   * The bytes go to a `.part` file that is renamed into place on commit, so a
   * crash never leaves a truncated attachment that the index points at.
   */
  async beginStreamedAttachment(
    artifactId: string,
    input: { filename: string; contentType?: string },
  ): Promise<StreamedAttachment> {
    const safeFilename = sanitizeFilename(input.filename);
    const id = randomUUID();
    const storageDir = this.artifactStorageDir(artifactId);
    const storedFilename = `${id}${extname(safeFilename)}`;
    const storagePath = join(storageDir, storedFilename);
    this.assertInside(this.rootDir, storagePath);
    await mkdir(storageDir, { recursive: true });
    // A real attachment is stored as `<uuid>` or `<uuid>.<ext>` (one dot at most);
    // this name has the pid and a suffix after that, so no attachment can be mistaken for it.
    const partPath = `${storagePath}.${process.pid}.helm-part`;
    const handle = await openFile(partPath, 'w');
    let bytes = 0;
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await handle.close();
    };

    return {
      write: async (chunk: Buffer): Promise<void> => {
        if (bytes + chunk.byteLength > MAX_ATTACHMENT_BYTES) {
          throw new Error(`Attachment exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB size limit`);
        }
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
          offset += bytesWritten;
        }
        bytes += chunk.byteLength;
      },
      commit: async (): Promise<ArtifactAttachment> => {
        await handle.sync(); // the rename below must not outrun the bytes it names
        await close();
        await renameFile(partPath, storagePath);
        const attachment: ArtifactAttachment = {
          id,
          artifactId,
          filename: safeFilename,
          ...(input.contentType ? { contentType: input.contentType } : {}),
          sizeBytes: bytes,
          relativePath: `${artifactId}/${storedFilename}`,
          createdAt: Date.now(),
        };
        const index = this.loadIndex();
        index.attachments.push(attachment);
        this.saveIndex(index);
        logger.info(`[ArtifactAttachmentManager] Added attachment ${attachment.id} to artifact ${artifactId}`);
        return attachment;
      },
      abort: async (): Promise<void> => {
        await close().catch(() => undefined);
        await rm(partPath, { force: true }).catch(() => undefined);
      },
    };
  }

  /**
   * Add a file attachment for an artifact. Returns the attachment metadata.
   * Throws if the file exceeds MAX_ATTACHMENT_BYTES.
   */
  add(artifactId: string, input: AddAttachmentInput): ArtifactAttachment {
    const safeFilename = sanitizeFilename(input.filename);
    if (input.content.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB size limit`);
    }

    const now = Date.now();
    const id = randomUUID();
    const storageDir = this.artifactStorageDir(artifactId);
    mkdirSync(storageDir, { recursive: true });

    const storedFilename = `${id}${extname(safeFilename)}`;
    const storagePath = join(storageDir, storedFilename);
    this.assertInside(this.rootDir, storagePath);
    writeFileSync(storagePath, input.content);

    const attachment: ArtifactAttachment = {
      id,
      artifactId,
      filename: safeFilename,
      ...(input.contentType ? { contentType: input.contentType } : {}),
      sizeBytes: input.content.byteLength,
      relativePath: `${artifactId}/${storedFilename}`,
      createdAt: now,
    };

    const index = this.loadIndex();
    index.attachments.push(attachment);
    this.saveIndex(index);
    logger.info(`[ArtifactAttachmentManager] Added attachment ${attachment.id} to artifact ${artifactId}`);
    return attachment;
  }

  /** Store a generated result without buffering the whole file in memory. */
  async addGeneratedMediaFromFile(
    artifactId: string,
    input: { filePath: string; filename: string; contentType: string },
  ): Promise<ArtifactAttachment> {
    const source = statSync(input.filePath);
    if (!source.isFile()) throw new Error('Generated media result is not a file');
    if (source.size <= 0 || source.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Generated media must be between 1 byte and ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    const safeFilename = sanitizeFilename(input.filename);
    const id = randomUUID();
    const storageDir = this.artifactStorageDir(artifactId);
    mkdirSync(storageDir, { recursive: true });
    const storedFilename = `${id}${extname(safeFilename)}`;
    const storagePath = join(storageDir, storedFilename);
    this.assertInside(this.rootDir, storagePath);
    try {
      copyFileSync(input.filePath, storagePath);
      const copied = statSync(storagePath);
      if (!copied.isFile() || copied.size <= 0 || copied.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Generated media must be between 1 byte and ${MAX_ATTACHMENT_BYTES} bytes`);
      }
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(storagePath)) hash.update(chunk);
      const attachment: ArtifactAttachment = {
        id,
        artifactId,
        filename: safeFilename,
        contentType: input.contentType,
        sizeBytes: copied.size,
        sha256: hash.digest('hex'),
        generatedMedia: true,
        relativePath: `${artifactId}/${storedFilename}`,
        createdAt: Date.now(),
      };
      const index = this.loadIndex();
      index.attachments.push(attachment);
      this.saveIndex(index);
      logger.info(`[ArtifactAttachmentManager] Added generated media ${id} to artifact ${artifactId}`);
      return attachment;
    } catch (error) {
      if (existsSync(storagePath)) unlinkSync(storagePath);
      throw error;
    }
  }

  /** Get a single attachment's metadata. Returns null if not found. */
  get(artifactId: string, attachmentId: string): ArtifactAttachment | null {
    return this.loadIndex().attachments.find(
      a => a.artifactId === artifactId && a.id === attachmentId,
    ) ?? null;
  }

  /**
   * Get the absolute on-disk path for an attachment's stored file.
   * Throws if the attachment or file is missing.
   */
  getPath(artifactId: string, attachmentId: string): string {
    const attachment = this.get(artifactId, attachmentId);
    if (!attachment) throw new Error(`Attachment not found: ${attachmentId}`);
    const absPath = join(this.rootDir, attachment.relativePath);
    this.assertInside(this.rootDir, absPath);
    if (!existsSync(absPath)) throw new Error(`Attachment file missing: ${attachmentId}`);
    return absPath;
  }

  /** Metadata only: callers must make an explicit, bounded read for bytes. */
  list(artifactId: string): ArtifactAttachment[] {
    return this.loadIndex().attachments.filter(a => a.artifactId === artifactId);
  }

  /** Read attachment bytes without exposing a caller-controlled filesystem path. */
  readBytes(artifactId: string, attachmentId: string): Buffer {
    const attachment = this.get(artifactId, attachmentId);
    if (!attachment) throw new Error(`Attachment not found: ${attachmentId}`);
    if (attachment.sizeBytes > ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES) {
      throw new Error(`Attachment exceeds the mobile wire budget — fetch it on the desktop instead`);
    }
    const path = this.getPath(artifactId, attachmentId);
    const bytes = readFileSync(path);
    if (bytes.byteLength > ARTIFACT_DOWNLOAD_MAX_DECODED_BYTES) {
      throw new Error(`Attachment exceeds the mobile wire budget — fetch it on the desktop instead`);
    }
    return bytes;
  }

  /**
   * Read ONE window of an attachment, so a file far larger than a wire frame
   * can still cross in order. Only the window is read off disk — a 10MB photo
   * never becomes a 10MB Buffer here just to hand back 64KiB of it.
   *
   * `total` comes from the file on disk rather than the index: the index records
   * what was written, and a caller looping to `eof` must agree with the bytes it
   * is actually being given.
   */
  readSlice(
    artifactId: string,
    attachmentId: string,
    offset?: number,
    length?: number,
  ): { bytes: Buffer; window: SliceWindow; total: number } {
    const path = this.getPath(artifactId, attachmentId);
    const total = statSync(path).size;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment exceeds its ${MAX_ATTACHMENT_BYTES}-byte download limit`);
    const window = resolveSliceWindow(total, offset, length);
    if (window.length === 0) return { bytes: Buffer.alloc(0), window, total };

    const buffer = Buffer.alloc(window.length);
    const handle = openSync(path, 'r');
    try {
      const read = readSync(handle, buffer, 0, window.length, window.offset);
      // A short read means the file changed under us; report what is true now
      // rather than padding the tail with zeroes the caller would save as data.
      return read === window.length
        ? { bytes: buffer, window, total }
        : { bytes: buffer.subarray(0, read), window: { ...window, length: read, eof: true }, total };
    } finally {
      closeSync(handle);
    }
  }

  /** Delete one attachment, used to roll back a failed artifact update. */
  delete(artifactId: string, attachmentId: string): boolean {
    const index = this.loadIndex();
    const attachment = index.attachments.find(a => a.artifactId === artifactId && a.id === attachmentId);
    if (!attachment) return false;

    const storagePath = join(this.rootDir, attachment.relativePath);
    this.assertInside(this.rootDir, storagePath);
    index.attachments = index.attachments.filter(a => a.id !== attachmentId);
    this.saveIndex(index);
    this.discardPath(storagePath);
    return true;
  }

  /** Delete all attachments for an artifact. Returns count deleted. */
  deleteForArtifact(artifactId: string): number {
    const index = this.loadIndex();
    const owned = index.attachments.filter(a => a.artifactId === artifactId);
    if (owned.length === 0) return 0;

    index.attachments = index.attachments.filter(a => a.artifactId !== artifactId);
    this.saveIndex(index);

    this.discardPath(this.artifactStorageDir(artifactId));

    logger.info(`[ArtifactAttachmentManager] Deleted ${owned.length} attachment(s) for artifact ${artifactId}`);
    return owned.length;
  }

  /**
   * Duplicate an artifact's attachments under another artifact id. Attachment
   * ids are kept, so only the artifact segment of each path changes — matching
   * the id swap ArtifactManager.copySession applies to content. Returns the count.
   */
  copyForArtifact(fromArtifactId: string, toArtifactId: string): number {
    const index = this.loadIndex();
    const owned = index.attachments.filter(a => a.artifactId === fromArtifactId);
    if (owned.length === 0) return 0;

    const targetDir = this.artifactStorageDir(toArtifactId);
    this.assertInside(this.rootDir, targetDir);
    mkdirSync(targetDir, { recursive: true });
    for (const attachment of owned) {
      const storedFilename = basename(attachment.relativePath);
      const source = join(this.rootDir, attachment.relativePath);
      this.assertInside(this.rootDir, source);
      if (existsSync(source)) copyFileSync(source, join(targetDir, storedFilename));
      index.attachments.push({
        ...attachment,
        artifactId: toArtifactId,
        relativePath: `${toArtifactId}/${storedFilename}`,
      });
    }
    this.saveIndex(index);
    logger.info(`[ArtifactAttachmentManager] Copied ${owned.length} attachment(s) from artifact ${fromArtifactId} to ${toArtifactId}`);
    return owned.length;
  }

  /**
   * Remove attachment directories for artifacts that no longer exist. A startup
   * housekeeping step: if the index cannot be read right now (a scanner holding
   * it) the prune is skipped — it runs again next start — rather than failing the
   * launch.
   */
  pruneOrphans(liveArtifactIds: Set<string>): void {
    let index: AttachmentIndex;
    try {
      index = this.loadIndex();
    } catch (error) {
      logger.warn(`[ArtifactAttachmentManager] Orphan prune skipped: ${String(error)}`);
      return;
    }
    const pruned = index.attachments.filter(a => liveArtifactIds.has(a.artifactId));
    const removed = index.attachments.length - pruned.length;
    if (removed === 0) return;

    // Remove directories for orphaned artifacts
    const orphanIds = new Set<string>();
    for (const a of index.attachments) {
      if (!liveArtifactIds.has(a.artifactId)) orphanIds.add(a.artifactId);
    }
    for (const artifactId of orphanIds) {
      const dir = this.artifactStorageDir(artifactId);
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }

    index.attachments = pruned;
    this.saveIndex(index);
    logger.info(`[ArtifactAttachmentManager] Pruned ${removed} orphan attachment(s) across ${orphanIds.size} artifact(s)`);
  }

  private artifactStorageDir(artifactId: string): string {
    return join(this.rootDir, artifactId);
  }

  /** The index lives in memory once read; disk is written behind it (see saveIndex). */
  private loadIndex(): AttachmentIndex {
    if (this.index) return this.index;
    this.index = this.readIndexFile();
    void this.sweepStray();
    return this.index;
  }

  /**
   * Read the index from disk. Only an index that is THERE and does not parse is
   * treated as damaged (kept aside, then started empty). One that cannot be READ
   * (locked by a scanner, a handle shortage) is not: an empty index cached for the
   * run would be written over the real one, so this throws and the next call
   * simply tries again.
   */
  private readIndexFile(): AttachmentIndex {
    let text: string;
    try {
      text = this.readIndexText();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, attachments: [] };
      throw new Error(`The attachment index cannot be read right now: ${String(error)}`);
    }
    try {
      const raw = JSON.parse(text) as Partial<AttachmentIndex>;
      return {
        version: 1,
        attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
      };
    } catch (error) {
      logger.warn(`[ArtifactAttachmentManager] Attachment index does not parse: ${error}`);
      // Starting empty means the next write replaces this file; keep the damaged one.
      try { renameSync(this.indexPath, `${this.indexPath}.corrupt-${Date.now()}`); } catch { /* best effort */ }
      return { version: 1, attachments: [] };
    }
  }

  private readIndexText(): string {
    for (let attempt = 0; ; attempt++) {
      try {
        return readFileSync(this.indexPath, 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (attempt >= 4 || !['EBUSY', 'EPERM', 'EACCES', 'EMFILE'].includes(code)) throw error;
        sleepSync(100);
      }
    }
  }

  /** Called after every in-place change to the cached index. The write follows on the next turn. */
  private saveIndex(index: AttachmentIndex): void {
    this.index = index;
    this.indexDirty = true;
    this.indexFlusher.scheduleSoon();
  }

  private async flushIndexAsync(): Promise<boolean> {
    if (!this.index) return true;
    // The directory is gone (everything under it was removed): nothing to record it beside.
    if (!existsSync(this.rootDir)) { this.indexDirty = false; return true; }
    const json = JSON.stringify(this.index, null, 2);
    this.indexDirty = false;
    try {
      await atomicWriteFile(this.indexPath, json, { durable: true });
      return true;
    } catch (error) {
      this.indexDirty = true;
      logger.error(`[ArtifactAttachmentManager] Failed to write index: ${error}`);
      return false;
    }
  }

  private flushIndexSync(): boolean {
    if (!this.index) return true;
    if (!existsSync(this.rootDir)) { this.indexDirty = false; return true; }
    try {
      atomicWriteFileSync(this.indexPath, JSON.stringify(this.index, null, 2), { durable: true });
      this.indexDirty = false;
      return true;
    } catch (error) {
      logger.error(`[ArtifactAttachmentManager] Failed to write index: ${error}`);
      return false;
    }
  }

  /**
   * Remove a file or directory without waiting for the disk: rename it out of the
   * way (instant, and the original path is gone for every caller), then delete it
   * in the background. Falls back to a plain remove if the rename is refused.
   */
  private discardPath(path: string): void {
    if (!existsSync(path)) return;
    const trash = join(this.rootDir, `${TRASH_PREFIX}${randomUUID()}`);
    try {
      renameSync(path, trash);
    } catch {
      rmSync(path, { recursive: true, force: true });
      return;
    }
    void rm(trash, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      .catch(error => logger.warn(`[ArtifactAttachmentManager] Background removal of ${trash} failed: ${error}`));
  }

  /**
   * Clear what a crash can leave behind, once per run and off the hot path: trash
   * awaiting removal, an index temp file, and `.part` files of streams that
   * never finished. Only this manager's own files, by name, and only stale ones
   * (a young `.part` may be a stream still writing). Returns how many it removed.
   */
  async sweepStray(minAgeMs = STRAY_MIN_AGE_MS): Promise<number> {
    let swept = 0;
    const stale = async (path: string): Promise<boolean> => (Date.now() - (await stat(path)).mtimeMs) >= minAgeMs;
    let names: string[];
    try {
      names = await readdir(this.rootDir);
    } catch {
      return 0;
    }
    // Never touch a file the index points at, whatever it is called.
    let referenced: Set<string>;
    try {
      referenced = new Set((this.index ?? this.readIndexFile()).attachments.map(a => a.relativePath));
    } catch {
      return 0; // cannot tell what is live: sweep nothing
    }
    for (const name of names) {
      const path = join(this.rootDir, name);
      try {
        if (name.startsWith(TRASH_PREFIX)) {
          await rm(path, { recursive: true, force: true });
          swept++;
        } else if (STRAY_INDEX_TMP.test(name)) {
          if (await stale(path)) { await unlink(path); swept++; }
        } else if ((await stat(path)).isDirectory()) {
          for (const inner of await readdir(path)) {
            if (!STRAY_PART.test(inner) || referenced.has(`${name}/${inner}`)) continue;
            const part = join(path, inner);
            if (await stale(part)) { await unlink(part); swept++; }
          }
        }
      } catch { /* gone already, or locked: next start */ }
    }
    if (swept > 0) logger.info(`[ArtifactAttachmentManager] Swept ${swept} stray file(s)`);
    return swept;
  }

  private assertInside(root: string, target: string): void {
    const resolvedRoot = resolve(root);
    const resolvedTarget = resolve(target);
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}\\`) && !resolvedTarget.startsWith(`${resolvedRoot}/`)) {
      throw new Error('Resolved attachment path escapes storage directory');
    }
  }
}

function sanitizeFilename(filename: string): string {
  const base = basename(filename.trim()).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  return base.length > 0 ? base : 'attachment.bin';
}
