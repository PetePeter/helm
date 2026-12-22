import { createWriteStream } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { Zip, ZipPassThrough } from 'fflate';
import type {
  StartupConfigBackupEntry,
  StartupConfigBackupProgress,
  StartupConfigBackupZipEntry,
} from './startup-config-backup-types.js';
import { zipEntryName } from './startup-config-backup-scan.js';
import { syncBackupFile } from './startup-config-backup-storage.js';

const IO_CHUNK_BYTES = 128 * 1024;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;

export class ConfigSourceChangedError extends Error {
  constructor(path: string) {
    super(`Config file changed while backing up: ${path}`);
    this.name = 'ConfigSourceChangedError';
  }
}

export class ConfigSourceReadError extends Error {
  constructor(readonly path: string) {
    super(`Cannot read config file: ${path}`);
    this.name = 'ConfigSourceReadError';
  }
}

export class ConfigArchiveWriteError extends Error {
  constructor(readonly path: string, readonly causeError: unknown) {
    super(`Cannot write config backup archive: ${path}`);
    this.name = 'ConfigArchiveWriteError';
  }
}

export async function writeZipPart(options: {
  outputPath: string;
  entries: readonly StartupConfigBackupEntry[];
  manifest?: Buffer;
  attempt: number;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  onProgress?: (progress: StartupConfigBackupProgress) => void;
  signal?: AbortSignal;
  openSource?: (path: string) => Promise<import('node:fs/promises').FileHandle>;
  createOutput?: (path: string) => Writable;
  syncFile?: (path: string) => Promise<void>;
}): Promise<StartupConfigBackupZipEntry[]> {
  throwIfAborted(options.signal);
  const output = options.createOutput?.(options.outputPath)
    ?? createWriteStream(options.outputPath, { flags: 'wx', mode: 0o600 });
  const complete = finished(output).then(() => undefined);
  void complete.catch(() => undefined);
  const expected: StartupConfigBackupZipEntry[] = [];
  let outputError: ConfigArchiveWriteError | null = null;
  let rejectOutputFailure!: (error: ConfigArchiveWriteError) => void;
  const outputFailure = new Promise<never>((_resolve, reject) => {
    rejectOutputFailure = reject;
  });
  void outputFailure.catch(() => undefined);
  output.on('error', error => {
    if (outputError) return;
    outputError = new ConfigArchiveWriteError(options.outputPath, error);
    rejectOutputFailure(outputError);
  });
  let drainPromise: Promise<void> | null = null;
  let finalChunkSeen = false;
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      const writeError = new ConfigArchiveWriteError(options.outputPath, error);
      outputError = writeError;
      rejectOutputFailure(writeError);
      output.destroy(writeError);
      return;
    }
    if (chunk?.byteLength) {
      if (!output.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)) && !drainPromise) {
        drainPromise = once(output, 'drain').then(() => undefined);
      }
    }
    if (final) finalChunkSeen = true;
  });

  const waitForOutput = async (): Promise<void> => {
    if (outputError) throw outputError;
    if (drainPromise) {
      await Promise.race([drainPromise, outputFailure]);
      drainPromise = null;
    }
    if (outputError) throw outputError;
  };

  const push = async (stream: ZipPassThrough, chunk: Uint8Array, final = false): Promise<void> => {
    stream.push(chunk, final);
    await waitForOutput();
  };

  try {
    for (const entry of options.entries) {
      throwIfAborted(options.signal);
      if (entry.kind === 'symlink') continue;
      const name = zipEntryName(entry);
      const stream = new ZipPassThrough(name);
      zip.add(stream);
      await waitForOutput();

      if (entry.kind === 'directory') {
        await push(stream, new Uint8Array(0), true);
        expected.push({ name, size: 0, crc32: stream.crc >>> 0 });
        options.onProgress?.({
          stage: 'file-complete', attempt: options.attempt,
          bytesDone: options.bytesDone, bytesTotal: options.bytesTotal,
          filesDone: options.filesDone, filesTotal: options.filesTotal, sourcePath: entry.sourcePath,
        });
        options.filesDone++;
        continue;
      }

      let fileHandle: Awaited<ReturnType<typeof open>>;
      try {
        fileHandle = options.openSource
          ? await options.openSource(entry.sourcePath)
          : await open(entry.sourcePath, 'r');
      } catch (error) {
        throw sourceOpenError(entry.sourcePath, error);
      }
      try {
        throwIfAborted(options.signal);
        assertSameSource(entry, await fileHandle.stat(), await lstat(entry.sourcePath));
        let readBytes = 0;
        while (readBytes < entry.size) {
          throwIfAborted(options.signal);
          const size = Math.min(IO_CHUNK_BYTES, entry.size - readBytes);
          const buffer = Buffer.allocUnsafe(size);
          const { bytesRead } = await fileHandle.read(buffer, 0, size, readBytes);
          if (bytesRead === 0) throw new ConfigSourceChangedError(entry.sourcePath);
          readBytes += bytesRead;
          await push(stream, buffer.subarray(0, bytesRead));
          options.onProgress?.({
            stage: 'write', attempt: options.attempt,
            bytesDone: options.bytesDone + readBytes, bytesTotal: options.bytesTotal,
            filesDone: options.filesDone, filesTotal: options.filesTotal, sourcePath: entry.sourcePath,
          });
        }
        if (readBytes !== entry.size) throw new ConfigSourceChangedError(entry.sourcePath);
        await push(stream, new Uint8Array(0), true);
        assertSameSource(entry, await fileHandle.stat(), await lstat(entry.sourcePath));
      } catch (error) {
        if (outputError) throw outputError;
        if (error instanceof ConfigSourceChangedError || error instanceof ConfigSourceReadError || isAbortError(error)) throw error;
        if (isMissingSourceError(error)) throw new ConfigSourceChangedError(entry.sourcePath);
        throw new ConfigSourceReadError(entry.sourcePath);
      } finally {
        await fileHandle.close();
      }

      expected.push({ name, size: stream.size, crc32: stream.crc >>> 0 });
      options.onProgress?.({
        stage: 'file-complete', attempt: options.attempt,
        bytesDone: options.bytesDone + entry.size, bytesTotal: options.bytesTotal,
        filesDone: options.filesDone, filesTotal: options.filesTotal, sourcePath: entry.sourcePath,
      });
      options.filesDone++;
      options.bytesDone += entry.size;
    }

    if (options.manifest) {
      throwIfAborted(options.signal);
      const stream = new ZipPassThrough('backup-manifest.json');
      zip.add(stream);
      await waitForOutput();
      await push(stream, options.manifest, true);
      expected.push({ name: stream.filename, size: stream.size, crc32: stream.crc >>> 0 });
    }

    zip.end();
    throwIfAborted(options.signal);
    await waitForOutput();
    output.end();
    try {
      await complete;
    } catch (error) {
      throw outputError ?? new ConfigArchiveWriteError(options.outputPath, error);
    }
    if (outputError) throw outputError;
    if (!finalChunkSeen) throw new Error(`ZIP writer did not finish: ${options.outputPath}`);
    try {
      await syncBackupFile(options.outputPath, options.syncFile);
    } catch (error) {
      throw new ConfigArchiveWriteError(options.outputPath, error);
    }
    return expected;
  } catch (error) {
    zip.terminate();
    if (!output.destroyed) output.destroy();
    await complete.catch(() => undefined);
    throw outputError ?? error;
  }
}

function sourceOpenError(path: string, error: unknown): ConfigSourceChangedError | ConfigSourceReadError {
  return isMissingSourceError(error) ? new ConfigSourceChangedError(path) : new ConfigSourceReadError(path);
}

function isMissingSourceError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return code === 'ENOENT' || code === 'ESTALE' || code === 'ENOTDIR' || code === 'ELOOP';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('Config backup cancelled during startup');
  error.name = 'AbortError';
  throw error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Read the ZIP central directory and stream every stored payload through CRC32. */
export async function verifyZipPart(
  archivePath: string,
  expectedEntries?: readonly StartupConfigBackupZipEntry[],
): Promise<void> {
  const handle = await open(archivePath, 'r');
  try {
    const archiveSize = (await handle.stat()).size;
    if (archiveSize < 22) throw new Error(`ZIP is too short: ${archivePath}`);
    const tailLength = Math.min(archiveSize, 65_557);
    const tail = await readExact(handle, archiveSize - tailLength, tailLength);
    const endOffset = findEndRecord(tail, archiveSize - tailLength, archivePath);
    const endRecordIndex = endOffset - (archiveSize - tailLength);
    const diskNumber = tail.readUInt16LE(endRecordIndex + 4);
    const centralDisk = tail.readUInt16LE(endRecordIndex + 6);
    const entriesOnDisk = tail.readUInt16LE(endRecordIndex + 8);
    const entryCount = tail.readUInt16LE(endRecordIndex + 10);
    const centralSize = tail.readUInt32LE(endRecordIndex + 12);
    const centralOffset = tail.readUInt32LE(endRecordIndex + 16);
    const commentLength = tail.readUInt16LE(endRecordIndex + 20);
    if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
      throw new Error(`Unsupported multi-disk ZIP: ${archivePath}`);
    }
    if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
      throw new Error(`ZIP64 is not supported in this backup part: ${archivePath}`);
    }
    if (endRecordIndex + 22 + commentLength !== tail.length || centralOffset + centralSize !== endOffset) {
      throw new Error(`ZIP central directory is incomplete: ${archivePath}`);
    }

    const expected = expectedEntries ? new Map(expectedEntries.map(entry => [entry.name, entry])) : undefined;
    if (expected && expected.size !== entryCount) throw new Error(`ZIP entry count did not verify: ${archivePath}`);
    const seen = new Set<string>();
    let position = centralOffset;

    for (let index = 0; index < entryCount; index++) {
      const header = await readExact(handle, position, 46);
      if (header.readUInt32LE(0) !== ZIP_CENTRAL_SIGNATURE) throw new Error(`ZIP entry header is corrupt: ${archivePath}`);
      const flags = header.readUInt16LE(8);
      const method = header.readUInt16LE(10);
      const crc = header.readUInt32LE(16);
      const compressedSize = header.readUInt32LE(20);
      const uncompressedSize = header.readUInt32LE(24);
      const nameLength = header.readUInt16LE(28);
      const extraLength = header.readUInt16LE(30);
      const entryCommentLength = header.readUInt16LE(32);
      const startDisk = header.readUInt16LE(34);
      const localOffset = header.readUInt32LE(42);
      const variableLength = nameLength + extraLength + entryCommentLength;
      const variable = await readExact(handle, position + 46, variableLength);
      const name = variable.subarray(0, nameLength).toString('utf8');
      position += 46 + variableLength;
      if (seen.has(name)) throw new Error(`Duplicate ZIP path during verification: ${name}`);
      seen.add(name);
      if ((flags & 1) !== 0 || method !== 0 || startDisk !== 0 || compressedSize !== uncompressedSize) {
        throw new Error(`Unsupported ZIP entry during verification: ${name}`);
      }

      const local = await readExact(handle, localOffset, 30);
      if (local.readUInt32LE(0) !== ZIP_LOCAL_SIGNATURE) throw new Error(`ZIP local header is corrupt: ${name}`);
      if (local.readUInt16LE(6) & 1) throw new Error(`Encrypted ZIP entry is unsupported: ${name}`);
      if (local.readUInt16LE(8) !== 0) throw new Error(`Unexpected ZIP compression method: ${name}`);
      const localNameLength = local.readUInt16LE(26);
      const localExtraLength = local.readUInt16LE(28);
      const localName = (await readExact(handle, localOffset + 30, localNameLength)).toString('utf8');
      if (localName !== name) throw new Error(`ZIP file path did not verify: ${name}`);
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      if (dataOffset + compressedSize > centralOffset) throw new Error(`ZIP file data is truncated: ${name}`);
      const actualCrc = await crcOfRange(handle, dataOffset, compressedSize);
      if (actualCrc !== crc) throw new Error(`ZIP CRC did not verify: ${name}`);
      const expectedEntry = expected?.get(name);
      if (expected && !expectedEntry) throw new Error(`Unexpected ZIP path during verification: ${name}`);
      if (expectedEntry && (expectedEntry.size !== uncompressedSize || expectedEntry.crc32 !== crc)) {
        throw new Error(`ZIP size or CRC did not match source: ${name}`);
      }
    }

    if (position !== centralOffset + centralSize) throw new Error(`ZIP entry list is incomplete: ${archivePath}`);
    if (expected && seen.size !== expected.size) throw new Error(`ZIP entry list did not match source: ${archivePath}`);
  } finally {
    await handle.close();
  }
}

function assertSameSource(
  entry: StartupConfigBackupEntry,
  opened: Awaited<ReturnType<import('node:fs/promises').FileHandle['stat']>>,
  current: Awaited<ReturnType<typeof lstat>>,
): void {
  if (current.isSymbolicLink() || !current.isFile() || !opened.isFile()
    || current.size !== entry.size || opened.size !== entry.size
    || current.mtimeMs !== entry.mtimeMs || opened.mtimeMs !== entry.mtimeMs
    || current.ctimeMs !== entry.ctimeMs || opened.ctimeMs !== entry.ctimeMs
    || (entry.ino !== 0 && current.ino !== entry.ino)) {
    throw new ConfigSourceChangedError(entry.sourcePath);
  }
}

async function readExact(
  handle: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<Buffer> {
  const result = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(result, read, length - read, position + read);
    if (bytesRead === 0) throw new Error('Unexpected end of ZIP file');
    read += bytesRead;
  }
  return result;
}

function findEndRecord(tail: Buffer, tailOffset: number, archivePath: string): number {
  for (let index = tail.length - 22; index >= 0; index--) {
    if (tail.readUInt32LE(index) === ZIP_EOCD_SIGNATURE) {
      const commentLength = tail.readUInt16LE(index + 20);
      if (index + 22 + commentLength === tail.length) return tailOffset + index;
    }
  }
  throw new Error(`ZIP end record was not found: ${archivePath}`);
}

async function crcOfRange(
  handle: Awaited<ReturnType<typeof open>>,
  position: number,
  length: number,
): Promise<number> {
  let remaining = length;
  let offset = position;
  let state = 0xffffffff;
  while (remaining > 0) {
    const size = Math.min(IO_CHUNK_BYTES, remaining);
    const chunk = await readExact(handle, offset, size);
    state = updateCrc32(state, chunk);
    remaining -= size;
    offset += size;
  }
  return (state ^ 0xffffffff) >>> 0;
}

function updateCrc32(state: number, chunk: Uint8Array): number {
  let crc = state;
  for (let index = 0; index < chunk.length; index++) {
    crc = CRC_TABLE[(crc ^ chunk[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return crc >>> 0;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < table.length; value++) {
    let crc = value;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    table[value] = crc >>> 0;
  }
  return table;
})();
