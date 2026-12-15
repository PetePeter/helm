import type { Artifact } from '../../src/types/artifact.js';

/**
 * A deterministic artifact store shaped like a heavy real one: a few
 * manifesto-style artifacts that accumulate dozens of large versions, plus many
 * small ones. The shape matters more than the bytes — cost of a full-store
 * rewrite scales with TOTAL version history, which is what the per-artifact
 * layout exists to stop paying on every change.
 */
export interface LargeStoreOptions {
  sessions?: number;
  /** Artifacts spread across the sessions. */
  artifacts?: number;
  /** Versions of the single big manifesto artifact. */
  manifestoVersions?: number;
  /** Bytes (approx.) of each manifesto version. */
  manifestoVersionBytes?: number;
  /** [min, max] bytes of each version of every other artifact. */
  smallVersionBytes?: [number, number];
}

export interface LargeStore {
  all: Record<string, Artifact[]>;
  manifesto: Artifact;
  totalBytes: number;
}

/** Small seeded PRNG (mulberry32) so every run builds the same bytes. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['plan', 'session', 'artifact', 'queue', 'worker', 'review', 'merge', 'build', 'agent', 'context',
  'handover', 'manifesto', 'compact', 'deliver', 'terminal', 'pipeline', 'state', 'config', 'token', 'quota'];

function markdown(rand: () => number, approxBytes: number, tag: string): string {
  const out: string[] = [`# ${tag}`, ''];
  let size = out[0].length;
  while (size < approxBytes) {
    const words = Array.from({ length: 12 }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(' ');
    const line = rand() < 0.15 ? `## ${words}` : `- ${words}: \`${Math.floor(rand() * 1e6)}\` "quoted" # not-a-comment`;
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n');
}

export function buildLargeStore(options: LargeStoreOptions = {}): LargeStore {
  const sessions = options.sessions ?? 52;
  const artifactCount = options.artifacts ?? 143;
  const manifestoVersions = options.manifestoVersions ?? 138;
  const manifestoBytes = options.manifestoVersionBytes ?? 126 * 1024;
  const [smallMin, smallMax] = options.smallVersionBytes ?? [2_000, 42_000];
  const rand = prng(20261216);
  const all: Record<string, Artifact[]> = {};
  let totalBytes = 0;
  let manifesto!: Artifact;

  for (let i = 0; i < artifactCount; i++) {
    const sessionId = `session-${i % sessions}`;
    const isManifesto = i === 0;
    const versionCount = isManifesto ? manifestoVersions : 1 + Math.floor(rand() * 8);
    const created = 1_700_000_000_000 + i * 60_000;
    const versions = Array.from({ length: versionCount }, (_, v) => {
      const bytes = isManifesto ? manifestoBytes : smallMin + Math.floor(rand() * (smallMax - smallMin));
      const content = markdown(rand, bytes, `artifact ${i} v${v + 1}`);
      totalBytes += content.length;
      return { version: v + 1, content, createdAt: created + v * 1000 };
    });
    const artifact: Artifact = {
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      sessionId,
      title: isManifesto ? 'manifesto.md' : `Report ${i}`,
      kind: i % 7 === 3 ? 'compact' : i % 5 === 2 ? 'html' : 'markdown',
      versions,
      createdAt: created,
      updatedAt: created + (versionCount - 1) * 1000,
      source: i % 3 === 0 ? 'ai' : 'manual',
      intent: isManifesto ? 'manifesto' : 'normal',
    };
    if (isManifesto) manifesto = artifact;
    (all[sessionId] ??= []).push(artifact);
  }
  return { all, manifesto, totalBytes };
}
