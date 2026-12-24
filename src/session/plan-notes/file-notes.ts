/**
 * The notes about a file, for a session that just read or edited it: one line per
 * file, once per session, and again for a note that is new or was changed.
 *
 * Runs on every file tool call, so the common case, a file nobody wrote about, is
 * one look in a map. Which notes a session may see is asked of the memory
 * manager each time, and never kept in that map.
 */
import { RING_ME_PREFIX } from '../memory-kind-policy.js';
import type { MemoryWrite } from '../memory-manager.js';
import { readKind, type MemoryRecord } from '../../types/memory.js';
import { logger } from '../../utils/logger.js';
import { fileKey, hashFile, projectPathOf } from './file-paths.js';
import { hasSeen } from './note-feed.js';
import { byImportance, renderFileLine } from './note-lines.js';
import type { ToldState, ToldStore } from './told-store.js';

const HASH_WAIT_MS = 200;
/** Files whose line found no room, per session. */
const WAITING_MAX = 10;

export interface NoteProject {
  id: string;
  /** The main folder, whose file list old notes are matched with. */
  root: string;
  /** Every folder of the project, the main one included. */
  dirs: string[];
}

export interface FileNotesDeps {
  projectOf(sessionId: string): NoteProject | null;
  /** All live notes of a project, whoever may see them. */
  notesOfProject(projectId: string): MemoryRecord[];
  /** Those of `ids` that the session may be told now. */
  visibleNotes(sessionId: string, ids: ReadonlySet<string>): MemoryRecord[];
  getNote(id: string): MemoryRecord | null;
  files: { refresh(root: string): void; namedIn(text: string, root: string, dirs: readonly string[]): string[] };
}

export interface UsedFile {
  /** From the project root, as the CLI spelled it. */
  path: string;
  hash?: string;
}

const entryOf = (note: MemoryRecord) => `${note.id}@${note.updatedAt}`;

export class FileNotes {
  /** Project -> file -> note ids. Dropped on every change, built again at the next look. */
  private readonly maps = new Map<string, Map<string, Set<string>>>();
  /** What the text of an old note names, so a rebuild does not read every text again. */
  private named = new Map<string, { entry: string; files: string[] }>();
  private readonly waiting = new Map<string, UsedFile[]>();

  constructor(private readonly deps: FileNotesDeps, private readonly told: ToldStore) {}

  /** The files of a tool call that this session is due a line about, with their content hashed. */
  async lookUp(sessionId: string, files: readonly string[]): Promise<UsedFile[]> {
    const project = files.length > 0 ? this.deps.projectOf(sessionId) : null;
    if (!project) return [];
    this.deps.files.refresh(project.root);
    if (this.mapOf(project).size === 0) return [];
    const paths = files.map((file) => ({ file, path: projectPathOf(file, project.dirs) }));
    const due = paths.filter((item): item is { file: string; path: string } =>
      item.path !== null && this.unseen(sessionId, project, item.path).length > 0);
    return Promise.all(due.map(async ({ file, path }) => {
      const hash = await withinTime(hashFile(file));
      return { path, ...(hash ? { hash } : {}) };
    }));
  }

  hasWaiting(sessionId: string): boolean {
    return this.waiting.has(sessionId);
  }

  /**
   * The lines for these files, and for those that found no room before, within
   * `budget`. Asks again what is due: another hook may have told it meanwhile.
   */
  render(sessionId: string, used: readonly UsedFile[], budget: number): { text: string; sent(): void } | null {
    const project = this.deps.projectOf(sessionId);
    if (!project) return null;
    const files = [...new Map([...this.waiting.get(sessionId) ?? [], ...used].map((file) => [fileKey(file.path), file])).values()];
    const lines: string[] = [];
    const shown: Array<{ path: string; notes: MemoryRecord[] }> = [];
    const left: UsedFile[] = [];
    for (const file of files) {
      const notes = this.unseen(sessionId, project, file.path).sort((a, b) => byImportance(lineOf(a), lineOf(b)));
      if (notes.length === 0) continue;
      const line = renderFileLine(file.path, notes.map((note) => ({ ...lineOf(note), stale: isStale(note, file) })));
      if ([...lines, line].join('\n').length > budget) {
        left.push(file);
        continue;
      }
      lines.push(line);
      shown.push({ path: file.path, notes });
    }
    if (left.length > 0) this.waiting.set(sessionId, left.slice(-WAITING_MAX));
    else this.waiting.delete(sessionId);
    if (lines.length === 0) return null;
    return {
      text: lines.join('\n'),
      sent: () => this.markKnown(sessionId, shown.map(({ path, notes }) => ({ file: fileKey(path), notes }))),
    };
  }

  /** The writer knows what it wrote. Called from the memory write itself, so it must never fail one. */
  recordWrite({ sessionId, noteIds }: MemoryWrite): void {
    try {
      const project = this.deps.projectOf(sessionId);
      if (!project) return;
      const notes = noteIds.map((id) => this.deps.getNote(id)).filter((note) => note !== null);
      this.markKnown(sessionId, notes.flatMap((note) => this.filesOf(note, project).map((file) => ({ file, notes: [note] }))));
    } catch (error) {
      logger.warn(`[FileNotes] Could not note what ${sessionId} wrote: ${String(error)}`);
    }
  }

  /** Notes, projects or the list of files changed. */
  invalidate(): void {
    this.maps.clear();
  }

  /** A new file list can change what every text names. */
  filesChanged(): void {
    this.named.clear();
    this.invalidate();
  }

  /** What was told goes with the told store; this drops what was still to be told. */
  forget(sessionId: string): void {
    this.waiting.delete(sessionId);
  }

  private unseen(sessionId: string, project: NoteProject, path: string): MemoryRecord[] {
    const file = fileKey(path);
    const ids = this.mapOf(project).get(file);
    if (!ids) return [];
    const told: ToldState = this.told.get(sessionId);
    const known = new Set(told.files?.[file]);
    return this.deps.visibleNotes(sessionId, ids)
      .filter((note) => note.projectId === project.id && !known.has(entryOf(note)) && !hasSeen(told, note));
  }

  private markKnown(sessionId: string, items: ReadonlyArray<{ file: string; notes: readonly MemoryRecord[] }>): void {
    if (items.length === 0) return;
    const told = this.told.get(sessionId);
    const files = { ...told.files };
    for (const { file, notes } of items) {
      const ids = new Set(notes.map((note) => note.id));
      files[file] = [...(files[file] ?? []).filter((entry) => !ids.has(entry.slice(0, entry.lastIndexOf('@')))), ...notes.map(entryOf)];
    }
    this.told.set(sessionId, { ...told, files });
  }

  private mapOf(project: NoteProject): Map<string, Set<string>> {
    const known = this.maps.get(project.id);
    if (known) return known;
    const map = new Map<string, Set<string>>();
    for (const note of this.deps.notesOfProject(project.id)) {
      // Results of a run, summaries and watches are not about the file.
      if (note.agentRun || note.summary || note.tldr.startsWith(RING_ME_PREFIX)) continue;
      for (const file of this.filesOf(note, project)) {
        const ids = map.get(file);
        if (ids) ids.add(note.id);
        else map.set(file, new Set([note.id]));
      }
    }
    this.maps.set(project.id, map);
    return map;
  }

  /** The note's own list; for an old note without one, the files its text names. */
  private filesOf(note: MemoryRecord, project: NoteProject): string[] {
    if (note.files) return note.files.map(fileKey);
    if (note.kind) return [];
    const entry = entryOf(note);
    const known = this.named.get(note.id);
    if (known?.entry === entry) return known.files;
    const files = this.deps.files.namedIn(`${note.tldr}\n${note.content}`, project.root, project.dirs);
    this.named.set(note.id, { entry, files });
    return files;
  }
}

function lineOf(note: MemoryRecord) {
  return {
    id: note.id,
    kind: readKind(note),
    tldr: note.tldr,
    updatedAt: note.updatedAt,
    ...(note.scope ? { scope: note.scope } : {}),
    ...(note.disputedWith ? { disputedWith: note.disputedWith } : {}),
  };
}

/** Only with both hashes at hand, and only against the note's last check: a date alone proves nothing. */
function isStale(note: MemoryRecord, { path, hash }: UsedFile): boolean {
  const checked = note.checkedFiles;
  if (!hash || !checked || checked.at !== note.verifiedAt) return false;
  const before = Object.entries(checked.hashes).find(([file]) => fileKey(file) === fileKey(path))?.[1];
  return before !== undefined && before !== hash;
}

/** A slow disk costs the session the "check again", not its time. */
async function withinTime<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((done) => { timer = setTimeout(done, HASH_WAIT_MS, undefined); })]);
  } finally {
    clearTimeout(timer);
  }
}
