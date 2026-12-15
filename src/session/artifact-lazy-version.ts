/**
 * A version whose body is read from disk the first time it is used.
 *
 * `content` is an accessor, so the `ArtifactVersion` shape every caller sees is
 * unchanged, and it serialises like plain data (IPC clones it, MCP stringifies
 * it). A property read cannot throw there, so a body that cannot be read comes
 * back empty — but that emptiness is NOT remembered: a transient failure
 * (a file briefly locked by an indexer, a handle shortage) must not become a
 * permanent blank, and anything about to persist or copy a body asks
 * `isBodyUnreadable` first instead of taking the '' at face value.
 */

import { readFileSync } from 'node:fs';
import { logger } from '../utils/logger.js';
import type { ArtifactVersion } from '../types/artifact.js';

/** Versions whose last read failed, with the error code (ENOENT = the file is gone for good). */
const unreadable = new WeakMap<ArtifactVersion, string>();

/** True when the last attempt to read this version's body failed. */
export function isBodyUnreadable(version: ArtifactVersion): boolean {
  // Re-read so a file that has come back clears the flag rather than blocking a copy for good.
  void version.content;
  return unreadable.has(version);
}

/** What to tell someone who asked for a body that cannot be read — and only suggest a retry when one could help. */
export function unreadableMessage(artifact: { title: string }, version: ArtifactVersion): string {
  const what = `Artifact "${artifact.title}" version ${version.version} cannot be read`;
  return unreadable.get(version) === 'ENOENT'
    ? `${what}: its file is missing from the artifact store`
    : `${what} from disk right now — try again`;
}

/** Throw instead of handing a blank body to something that would export, serve or copy it as the real thing. */
export function assertBodyReadable(artifact: { title: string }, version: ArtifactVersion): void {
  if (isBodyUnreadable(version)) throw new Error(unreadableMessage(artifact, version));
}

export function lazyVersion(version: number, createdAt: number, filePath: string): ArtifactVersion {
  let body: string | undefined;
  const entry = { version, createdAt } as ArtifactVersion;
  Object.defineProperty(entry, 'content', {
    enumerable: true,
    configurable: true,
    get(): string {
      if (body !== undefined) return body;
      try {
        body = readFileSync(filePath, 'utf8');
        unreadable.delete(entry);
        return body;
      } catch (error) {
        // Log once per failure streak; the next read tries again.
        if (!unreadable.has(entry)) logger.error(`[ArtifactStore] Version body unreadable (${filePath}): ${String(error)}`);
        unreadable.set(entry, (error as NodeJS.ErrnoException).code ?? 'EIO');
        return '';
      }
    },
    set(next: string) {
      body = next;
      unreadable.delete(entry);
    },
  });
  return entry;
}
