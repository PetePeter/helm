/**
 * One file per plan with its conversation. Entries stay the objects they were
 * read as, so what a newer Helm added to them survives this one.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, isNumber, isRecord, isString } from '../persistence-utils.js';
import { logger } from '../../utils/logger.js';
import type { PlanChatTargetInput, PlanChatWaiting } from '../../types/plan-chat.js';

interface EntryBase {
  id: string;
  at: number;
  text: string;
}

export interface UserEntry extends EntryBase {
  from: 'user';
  target: PlanChatTargetInput;
  /** A question's note in the pool. */
  noteId?: string;
  /** Every session on the plan that has had it in a hook. */
  seenBy: string[];
  /** Managers that got their copy. */
  copiedTo?: string[];
  /** Sessions that were told that the answer is theirs to give. */
  asked?: string[];
  /** Sessions that were woken because the question was settled and the user still had no answer. */
  reminded?: string[];
  waiting?: PlanChatWaiting;
}
export interface SessionEntry extends EntryBase {
  from: 'session';
  sessionId: string;
  lead?: true;
  replyTo: string;
}
export interface FactEntry extends EntryBase {
  from: 'fact';
  sessionId: string;
  noteId: string;
}
export interface HelmEntry extends EntryBase {
  from: 'helm';
  about?: string;
}
export type StoredEntry = UserEntry | SessionEntry | FactEntry | HelmEntry;

export interface StoredPerson {
  name: string;
  colour: number;
}

export interface Conversation {
  entries: StoredEntry[];
  /** Everybody who was ever on the plan, so old messages keep their name. */
  people: Record<string, StoredPerson>;
  /** Which entries each session has in its context now. A compaction empties its list. */
  told: Record<string, string[]>;
  /** Written back as they were. */
  unreadable: unknown[];
  extra: Record<string, unknown>;
}

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const isOptional = (value: unknown, test: (value: unknown) => boolean) => value === undefined || test(value);

function isTarget(value: unknown): boolean {
  return isRecord(value) && (value.kind === 'everyone' || value.kind === 'question'
    || (value.kind === 'session' && isString(value.sessionId)));
}

function isEntry(value: unknown): value is StoredEntry {
  if (!isRecord(value) || !isString(value.id) || !isNumber(value.at) || !isString(value.text)) return false;
  switch (value.from) {
    case 'user': return isTarget(value.target) && isStringList(value.seenBy)
      && isOptional(value.noteId, isString) && isOptional(value.copiedTo, isStringList) && isOptional(value.asked, isStringList)
      && isOptional(value.reminded, isStringList);
    case 'session': return isString(value.sessionId) && isString(value.replyTo);
    case 'fact': return isString(value.sessionId) && isString(value.noteId);
    case 'helm': return true;
    default: return false;
  }
}

export class PlanChatStore {
  private readonly cache = new Map<string, Conversation>();
  private readonly saved: Set<string>;

  constructor(private readonly dir: string) {
    this.saved = new Set(existsSync(dir)
      ? readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length))
      : []);
  }

  /** Plans with a conversation, plus those somebody looked at since the start. */
  planIds(): string[] {
    return [...new Set([...this.saved, ...this.cache.keys()])];
  }

  get(planId: string): Conversation {
    let conversation = this.cache.get(planId);
    if (!conversation) {
      conversation = this.load(planId);
      this.cache.set(planId, conversation);
    }
    return conversation;
  }

  /** Throws when it cannot be written: a message that is not kept must not look sent. */
  save(planId: string): void {
    const { entries, people, told, unreadable, extra } = this.get(planId);
    mkdirSync(this.dir, { recursive: true });
    atomicWriteFileSync(this.fileOf(planId),
      `${JSON.stringify({ ...extra, version: 1, planId, entries: [...entries, ...unreadable], people, told }, null, 1)}\n`);
    this.saved.add(planId);
  }

  /** Change and save as one: what could not be saved is not remembered either. */
  change(planId: string, change: (conversation: Conversation) => void): void {
    const conversation = this.get(planId);
    const before = structuredClone(conversation);
    try {
      change(conversation);
      this.save(planId);
    } catch (error) {
      Object.assign(conversation, before);
      throw error;
    }
  }

  remove(planId: string): void {
    this.cache.delete(planId);
    if (this.saved.delete(planId)) rmSync(this.fileOf(planId), { force: true });
  }

  private fileOf(planId: string): string {
    if (!SAFE_ID.test(planId)) throw new Error(`Invalid plan id: "${planId}"`);
    return join(this.dir, `${planId}.json`);
  }

  private load(planId: string): Conversation {
    const file = this.fileOf(planId);
    const empty: Conversation = { entries: [], people: {}, told: {}, unreadable: [], extra: {} };
    if (!this.saved.has(planId)) return empty;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isRecord(parsed) || !Array.isArray(parsed.entries)) throw new Error('no entries');
      const { version: _version, planId: _planId, entries, people, told, ...extra } = parsed;
      return {
        entries: entries.filter(isEntry),
        unreadable: entries.filter((entry) => !isEntry(entry)),
        people: Object.fromEntries(Object.entries(isRecord(people) ? people : {})
          .filter((item): item is [string, StoredPerson & Record<string, unknown>] =>
            isRecord(item[1]) && isString(item[1].name) && isNumber(item[1].colour))),
        told: Object.fromEntries(Object.entries(isRecord(told) ? told : {})
          .filter((item): item is [string, string[]] => isStringList(item[1]))),
        extra,
      };
    } catch (error) {
      // Set aside, not overwritten: the user's words may still be read from it by hand.
      logger.error(`[PlanChat] Could not read the conversation of ${planId}, starting a new one: ${String(error)}`);
      renameSync(file, `${file}.unreadable-${Date.now()}`);
      this.saved.delete(planId);
      return empty;
    }
  }
}
