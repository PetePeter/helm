/**
 * The plan's conversation with the user (docs/plan-chat.md): who a message is
 * for, who answers it, and what each screen shows.
 *
 * `sendFromUser` is the only way to write as the user and takes no author. Only
 * the desktop's IPC handler and the phone gate call it; no MCP tool does.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { huddleWorkers } from '../huddle-members.js';
import { isCheckedKind, isOpenKind } from '../memory-kind-policy.js';
import type { MemoryManager, MemoryWrite } from '../memory-manager.js';
import type { NotePool } from '../plan-notes/note-pool.js';
import { SEQUENCE_MANAGER_ROLE_ID } from '../role-manager.js';
import { logger } from '../../utils/logger.js';
import { readKind, type MemoryRecord } from '../../types/memory.js';
import type { PlanItem } from '../../types/plan.js';
import type { SessionInfo } from '../../types/session.js';
import {
  PLAN_CHAT_TEXT_MAX,
  PLAN_NOT_FOUND,
  type PlanChatEntryView,
  type PlanChatMember,
  type PlanChatPerson,
  type PlanChatPlan,
  type PlanChatReadInput,
  type PlanChatSendInput,
  type PlanChatSendResult,
  type PlanChatTargetInput,
  type PlanChatView,
  type PlanChatWaiting,
  type PlanNotebookNote,
  type PlanNotebookView,
} from '../../types/plan-chat.js';
import type { PlanChatStore, StoredEntry, UserEntry } from './plan-chat-store.js';

const PAGE_DEFAULT = 100;
const PAGE_MAX = 200;
const QUESTION_TITLE_MAX = 200;
const REQUEST_REUSED = 'This requestId was already used for a different message';

export interface PlanChatDeps {
  store: PlanChatStore;
  memory: MemoryManager;
  pool: NotePool;
  getPlan(planId: string): PlanItem | null;
  /** The claiming sessions in order, also those that are not loaded yet. */
  claimantsOf(plan: PlanItem): string[];
  getSession(sessionId: string): SessionInfo | null;
  allSessions(): SessionInfo[];
  /** The plan's project, for a question the user asks. */
  projectOf(plan: PlanItem): string | null;
  now?: () => number;
}

/** A turn that died on the account's limit. Other failures end with the next prompt, so they do not make a session unavailable. */
export function isOutOfQuota(session: Pick<SessionInfo, 'hookStall'>): boolean {
  return /limit|quota|billing|credit/i.test(session.hookStall?.reason ?? '');
}

export const isAvailable = (session: SessionInfo): boolean => !session.frozen && !isOutOfQuota(session);

/**
 * Events: `changed` (planId) after anything a screen shows has changed, and
 * `reply` ({ planId, sessionId, text }) for the notification on the phone.
 */
export class PlanChat extends EventEmitter {
  private readonly now: () => number;

  constructor(private readonly deps: PlanChatDeps) {
    super();
    this.now = deps.now ?? Date.now;
  }

  // -- The user writes ------------------------------------------------------

  sendFromUser(input: unknown): PlanChatSendResult {
    const { requestId, planId, target, text } = parseSend(input);
    const plan = this.requirePlan(planId);
    const { entries } = this.deps.store.get(planId);
    const known = entries.find((entry) => entry.id === requestId);
    if (known) {
      if (known.from !== 'user' || known.text !== text) throw new Error(REQUEST_REUSED);
      return resultOf(known);
    }
    if (!isOpen(plan)) throw new Error('This plan is closed. Reopen it to write to it.');
    if (target.kind === 'session' && !this.deps.claimantsOf(plan).includes(target.sessionId)) {
      throw new Error('That session is no longer on this plan.');
    }
    const entry: UserEntry = { id: requestId, at: this.now(), from: 'user', target, text, seenBy: [] };
    if (target.kind === 'question') entry.noteId = this.askInPool(plan, text, requestId);
    this.syncPeople(plan);
    this.append(planId, entry);
    this.refreshWaiting(planId);
    this.emit('sent', planId);
    return resultOf(entry);
  }

  /** A send that failed or was cut off halfway left its question in the pool: the retry takes that one. */
  private askInPool(plan: PlanItem, text: string, requestId: string): string {
    const asked = this.deps.memory.listRecords().find((note) => note.planId === plan.id && note.userRequestId === requestId);
    if (asked) {
      if (asked.content !== text) throw new Error(REQUEST_REUSED);
      return asked.id;
    }
    const line = text.replace(/\s+/g, ' ').trim();
    const tldr = line.length > QUESTION_TITLE_MAX ? `${line.slice(0, QUESTION_TITLE_MAX - 1)}…` : line;
    return this.deps.memory.createForUser(
      { tldr, content: text, kind: 'question' },
      { planId: plan.id, projectId: this.deps.projectOf(plan), requestId },
    ).id;
  }

  // -- A session answers ----------------------------------------------------

  /** The one answer the user gets: from the lead, the picked session, or whoever took the question. */
  reply(sessionId: string, message: string, messageId?: string): { planId: string; entryId: string } {
    const text = checkText(message);
    const open = this.plansOf(sessionId);
    if (open.length === 0) throw new Error('You are not on an open plan the user wrote to.');
    const owed = open.flatMap((plan) => this.userEntries(plan.id).map((entry) => ({ plan, entry })));
    const found = messageId === undefined
      ? owed.filter(({ plan, entry }) => this.answererOf(plan, entry) === sessionId && !this.replyTo(plan.id, entry)).at(-1)
      : owed.find(({ entry }) => entry.id === messageId);
    if (!found) throw new Error(messageId === undefined
      ? 'No message from the user is waiting for your answer. Pass messageId to add to one you answered.'
      : `No message ${messageId} on your plans.`);
    const { plan, entry } = found;
    const given = this.replyTo(plan.id, entry);
    const owner = given?.sessionId ?? this.answererOf(plan, entry);
    if (owner !== sessionId) {
      if (!owner) throw new Error(`Nobody has taken this question yet. Take it first: memory_take {"id": "${entry.noteId}"}`);
      const name = this.personOf(plan.id, owner).name;
      throw new Error(given
        ? `"${name}" already answered this message. Give it what you know with session_send_text.`
        : `The user gets one answer, and "${name}" gives it. Give it what you know, in the notebook or with session_send_text.`);
    }
    const lead = this.liveMembers(plan)[0]?.id === sessionId;
    this.syncPeople(plan);
    const id = randomUUID();
    this.append(plan.id, { id, at: this.now(), from: 'session', sessionId, ...(lead ? { lead } : {}), replyTo: entry.id, text });
    this.emit('reply', { planId: plan.id, sessionId, text });
    return { planId: plan.id, entryId: id };
  }

  /** Who gives the user the answer. Null: a question nobody has taken, or nobody is there. */
  answererOf(plan: PlanItem, entry: UserEntry): string | null {
    if (entry.target.kind === 'session') return entry.target.sessionId;
    const members = this.liveMembers(plan);
    const lead = members.find(isAvailable) ?? members[0];
    if (entry.target.kind === 'question') {
      const note = entry.noteId ? this.deps.memory.getRecord(entry.noteId) : null;
      if (note?.taken) return note.taken.sessionId;
      if (this.isQuestionOpen(entry)) return null;
      // Settling ends the take, not the duty to answer. It passes to the lead when who settled it cannot.
      const settledBy = note?.answeredBy ? note.answeredBySessionId : note?.verifiedBySessionId;
      return (members.find((member) => member.id === settledBy && isAvailable(member)) ?? lead)?.id ?? null;
    }
    return lead?.id ?? null;
  }

  replyTo(planId: string, entry: UserEntry) {
    return this.deps.store.get(planId).entries.find((item) => item.from === 'session' && item.replyTo === entry.id) as
      Extract<StoredEntry, { from: 'session' }> | undefined;
  }

  /** The user has no answer yet. A settled question counts too: the user reads the answer, not the notebook. */
  isUnanswered(planId: string, entry: UserEntry): boolean {
    return !this.replyTo(planId, entry);
  }

  /** Found out, but nobody told the user. */
  isOnlySettled(planId: string, entry: UserEntry): boolean {
    return entry.target.kind === 'question' && this.isUnanswered(planId, entry) && !this.isQuestionOpen(entry);
  }

  markReminded(planId: string, sessionId: string, entryIds: readonly string[]): void {
    if (entryIds.length === 0) return;
    this.deps.store.change(planId, () => {
      for (const entry of this.userEntries(planId)) {
        if (entryIds.includes(entry.id)) entry.reminded = union(entry.reminded, sessionId);
      }
    });
  }

  isQuestionOpen(entry: UserEntry): boolean {
    const note = entry.noteId ? this.deps.memory.getRecord(entry.noteId) : null;
    if (!note || !isOpenKind(note.kind)) return false;
    return !(note.answeredBy && isCheckedKind(this.deps.memory.getRecord(note.answeredBy)?.kind));
  }

  // -- Who is on a plan -----------------------------------------------------

  /** Open plans with a conversation that this session is on. */
  plansOf(sessionId: string): PlanItem[] {
    return this.openPlans().filter((plan) => this.deps.claimantsOf(plan).includes(sessionId));
  }

  /** Open plans whose manager this session is, without being on them. */
  managedPlansOf(sessionId: string): PlanItem[] {
    const session = this.deps.getSession(sessionId);
    if (!session?.factoryId) return [];
    return this.openPlans().filter((plan) => this.managersOf(plan).some((manager) => manager.id === sessionId));
  }

  /** In a factory: the manager of the plan's sequence, or else who started the sessions on it. */
  managersOf(plan: PlanItem): SessionInfo[] {
    const claimants = this.deps.claimantsOf(plan);
    const bySequence = plan.sequenceId === undefined ? [] : this.deps.allSessions()
      .filter((session) => session.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID && session.factorySequenceId === plan.sequenceId);
    const parents = bySequence.length > 0 ? bySequence : this.liveMembers(plan).flatMap((member) => {
      const parent = member.factoryId && member.createdBySessionId ? this.deps.getSession(member.createdBySessionId) : null;
      return parent?.factoryId === member.factoryId && parent ? [parent] : [];
    });
    return [...new Set(parents)].filter((session) => !claimants.includes(session.id));
  }

  private openPlans(): PlanItem[] {
    return this.deps.store.planIds().map((id) => this.deps.getPlan(id)).filter((plan): plan is PlanItem => plan !== null && isOpen(plan));
  }

  liveMembers(plan: PlanItem): SessionInfo[] {
    return this.deps.claimantsOf(plan).map((id) => this.deps.getSession(id)).filter((session) => session !== null);
  }

  userEntries(planId: string): UserEntry[] {
    return this.deps.store.get(planId).entries.filter((entry): entry is UserEntry => entry.from === 'user');
  }

  personOf(planId: string, sessionId: string): PlanChatPerson {
    const person = this.deps.store.get(planId).people[sessionId];
    const name = this.deps.getSession(sessionId)?.name ?? person?.name ?? 'A closed session';
    return { sessionId, name, colour: person?.colour ?? 0 };
  }

  /**
   * Give everybody on the plan a number: the lowest nobody else on it has. Who
   * has one keeps it. Goes by claims, not by loaded sessions, so a start of Helm
   * takes nobody's number away.
   */
  private syncPeople(plan: PlanItem): boolean {
    const { people } = this.deps.store.get(plan.id);
    const taken = new Set<number>();
    let changed = false;
    // Those who came first keep theirs; somebody who comes back may find the number given away.
    const claimants = this.deps.claimantsOf(plan);
    for (const id of claimants) {
      let colour = people[id]?.colour;
      if (colour === undefined || taken.has(colour)) {
        const others = new Set([...taken, ...claimants.filter((other) => other !== id).map((other) => people[other]?.colour)]);
        colour = 1;
        while (others.has(colour)) colour++;
      }
      taken.add(colour);
      const name = this.deps.getSession(id)?.name ?? people[id]?.name ?? 'A closed session';
      if (people[id]?.colour === colour && people[id]?.name === name) continue;
      people[id] = { ...people[id], name, colour };
      changed = true;
    }
    return changed;
  }

  /** Claims moved: number whoever is new at once, so the order of joining decides. */
  membersChanged(planId: string): void {
    const plan = this.deps.getPlan(planId);
    if (plan && this.syncPeople(plan) && this.deps.store.get(planId).entries.length > 0) this.deps.store.save(planId);
  }

  /** The plan went with its project. A single deleted plan keeps its conversation: it can come back from the recycle bin. */
  remove(planId: string): void {
    this.deps.store.remove(planId);
  }

  /** Plans that have a conversation or were looked at. */
  knownPlans(): string[] {
    return this.deps.store.planIds();
  }

  /** Something a screen shows about the plan has moved. */
  touch(planId: string): void {
    this.refreshWaiting(planId);
    this.emit('changed', planId);
  }

  // -- What sessions were told ----------------------------------------------

  /** Remember what went out in a hook. `asked`: the ones it was told to answer. */
  markTold(sessionId: string, told: ReadonlyArray<{ planId: string; entryId: string; asked: boolean; copy: boolean }>): void {
    for (const planId of new Set(told.map((item) => item.planId))) {
      this.deps.store.change(planId, (conversation) => {
        for (const { entryId, asked, copy } of told.filter((item) => item.planId === planId)) {
          const entry = this.userEntries(planId).find((item) => item.id === entryId);
          if (!entry) continue;
          if (copy) entry.copiedTo = union(entry.copiedTo, sessionId);
          else {
            entry.seenBy = union(entry.seenBy, sessionId);
            conversation.told[sessionId] = union(conversation.told[sessionId], entryId);
          }
          if (asked) entry.asked = union(entry.asked, sessionId);
        }
        this.refreshWaiting(planId, false);
      });
      this.emit('changed', planId);
    }
  }

  isTold(planId: string, sessionId: string, entryId: string): boolean {
    return this.deps.store.get(planId).told[sessionId]?.includes(entryId) ?? false;
  }

  /** The session lost its context, or is gone. */
  forget(sessionId: string): void {
    for (const planId of this.deps.store.planIds()) {
      const { told } = this.deps.store.get(planId);
      if (!told[sessionId]) continue;
      delete told[sessionId];
      this.deps.store.save(planId);
    }
  }

  // -- Things that happen on the plan ---------------------------------------

  /** One small line for each new fact. */
  recordWrite({ sessionId, noteIds }: MemoryWrite): void {
    for (const id of noteIds) {
      const note = this.deps.memory.getRecord(id);
      const plan = note?.planId ? this.deps.getPlan(note.planId) : null;
      if (!note || !plan || !isOpen(plan) || note.kind !== 'fact') continue;
      if (!this.deps.claimantsOf(plan).includes(sessionId)) continue;
      if (this.deps.store.get(plan.id).entries.some((entry) => entry.from === 'fact' && entry.noteId === id)) continue;
      this.syncPeople(plan);
      this.append(plan.id, { id: randomUUID(), at: this.now(), from: 'fact', sessionId, noteId: id, text: note.tldr });
    }
  }

  /** Work out why each unseen message waits, and tell the user once per reason. */
  refreshWaiting(planId: string, save = true): void {
    const plan = this.deps.getPlan(planId);
    if (!plan || !isOpen(plan)) return;
    let changed = false;
    for (const entry of this.userEntries(planId)) {
      const waiting = this.waitingFor(plan, entry);
      if (waiting === entry.waiting) continue;
      changed = true;
      if (waiting) {
        entry.waiting = waiting;
        this.deps.store.get(planId).entries.push({
          id: randomUUID(), at: this.now(), from: 'helm', about: entry.id, text: this.waitingText(planId, entry, waiting),
        });
      } else delete entry.waiting;
    }
    if (!changed || !save) return;
    this.deps.store.save(planId);
    this.emit('changed', planId);
  }

  private waitingFor(plan: PlanItem, entry: UserEntry): PlanChatWaiting | undefined {
    if (entry.seenBy.length > 0 || !this.isUnanswered(plan.id, entry)) return undefined;
    const { target } = entry;
    if (target.kind === 'session') {
      if (!this.deps.claimantsOf(plan).includes(target.sessionId)) return 'left';
      const session = this.deps.getSession(target.sessionId);
      if (!session) return undefined;
      return session.frozen ? 'frozen' : isOutOfQuota(session) ? 'quota' : undefined;
    }
    if (this.deps.claimantsOf(plan).length === 0) return 'nobody';
    const members = this.liveMembers(plan);
    return members.length > 0 && !members.some(isAvailable) ? 'unavailable' : undefined;
  }

  private waitingText(planId: string, { target }: UserEntry, waiting: PlanChatWaiting): string {
    const name = target.kind === 'session' ? this.personOf(planId, target.sessionId).name : '';
    switch (waiting) {
      case 'nobody': return 'Nobody is on this plan. Your message is kept, and the next session that joins sees it first.';
      case 'unavailable': return 'Everybody on this plan is frozen or out of quota. Your message waits for them.';
      case 'frozen': return `${name} is frozen. Your message waits for it.`;
      case 'quota': return `${name} is out of quota. Your message waits for it.`;
      case 'left': return `${name} left the plan before it saw your message.`;
    }
  }

  private append(planId: string, entry: StoredEntry): void {
    const { entries } = this.deps.store.get(planId);
    entries.push(entry);
    try {
      this.deps.store.save(planId);
    } catch (error) {
      entries.splice(entries.indexOf(entry), 1);
      throw error;
    }
    this.emit('changed', planId);
  }

  // -- What the screens read ------------------------------------------------

  read(input: unknown): PlanChatView {
    const { planId, before, limit } = parseRead(input);
    const plan = this.requirePlan(planId);
    if (this.syncPeople(plan)) logger.debug(`[PlanChat] New on ${planId}`);
    const { entries } = this.deps.store.get(planId);
    const end = before === undefined ? entries.length : Math.max(0, entries.findIndex((entry) => entry.id === before));
    const start = Math.max(0, end - limit);
    return {
      plan: this.planView(plan),
      members: this.membersView(plan),
      entries: entries.slice(start, end).map((entry) => this.entryView(plan, entry)),
      more: start > 0,
    };
  }

  private planView(plan: PlanItem): PlanChatPlan {
    const huddle = huddleWorkers(this.liveMembers(plan)).length;
    return {
      id: plan.id,
      ...(plan.humanId ? { humanId: plan.humanId } : {}),
      title: plan.title,
      status: plan.status,
      open: isOpen(plan),
      ...(huddle ? { huddle } : {}),
    };
  }

  private membersView(plan: PlanItem): PlanChatMember[] {
    const takenBy = new Map(this.notesOf(plan).flatMap((note) => (note.taken ? [[note.taken.sessionId, note] as const] : [])));
    return this.liveMembers(plan).map((session, index) => {
      const note = takenBy.get(session.id);
      return {
        ...this.personOf(plan.id, session.id),
        lead: index === 0,
        activity: session.activityLevel ?? 'idle',
        ...(session.factoryRoleId ? { roleId: session.factoryRoleId } : {}),
        ...(session.lastActiveAt !== undefined ? { lastActiveAt: session.lastActiveAt } : {}),
        ...(session.frozen ? { frozen: true as const } : {}),
        ...(isOutOfQuota(session) ? { outOfQuota: true as const } : {}),
        ...(note?.taken ? { taken: { noteId: note.id, kind: readKind(note), text: note.tldr, at: note.taken.at, releasesAt: this.deps.pool.releasesAt(note.taken) } } : {}),
      };
    });
  }

  private entryView(plan: PlanItem, entry: StoredEntry): PlanChatEntryView {
    const base = { id: entry.id, at: entry.at, text: entry.text };
    const person = (sessionId: string) => this.personOf(plan.id, sessionId);
    switch (entry.from) {
      case 'user': {
        const { target } = entry;
        const audience = target.kind === 'session' ? [target.sessionId]
          : union(this.deps.claimantsOf(plan), ...entry.seenBy);
        const taker = target.kind === 'question' ? this.answererOf(plan, entry) : null;
        return {
          ...base,
          from: 'user',
          target: target.kind === 'session' ? { kind: 'session', ...person(target.sessionId) } : { kind: target.kind },
          seen: { count: entry.seenBy.length, of: audience.length },
          answered: !this.isUnanswered(plan.id, entry),
          ...(entry.waiting ? { waiting: entry.waiting } : {}),
          ...(entry.noteId ? { noteId: entry.noteId } : {}),
          ...(taker ? { takenBy: person(taker) } : {}),
        };
      }
      case 'session': {
        const asked = this.userEntries(plan.id).find((item) => item.id === entry.replyTo);
        const factsAdded = !asked ? 0 : this.deps.store.get(plan.id).entries.filter((item) =>
          item.from === 'fact' && item.sessionId === entry.sessionId && item.at >= asked.at && item.at <= entry.at).length;
        return {
          ...base,
          from: 'session',
          author: person(entry.sessionId),
          replyTo: entry.replyTo,
          replyToKind: asked?.target.kind ?? 'everyone',
          ...(entry.lead ? { lead: true as const } : {}),
          ...(factsAdded ? { factsAdded } : {}),
        };
      }
      case 'fact': return { ...base, from: 'fact', author: person(entry.sessionId), noteId: entry.noteId };
      case 'helm': return { ...base, from: 'helm', ...(entry.about ? { about: entry.about } : {}) };
    }
  }

  notebook(input: unknown): PlanNotebookView {
    const plan = this.requirePlan(parseRead(input).planId);
    this.syncPeople(plan);
    const notes = this.notesOf(plan);
    const open = this.deps.pool.poolOf(plan.id).map((item) => item.id);
    const view = (list: MemoryRecord[]) => list.map((note) => this.noteView(plan, note));
    const settled = notes.filter((note) => !open.includes(note.id)).sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      plan: this.planView(plan),
      open: view(open.map((id) => notes.find((note) => note.id === id)).filter((note) => note !== undefined)),
      facts: view(settled.filter((note) => note.kind === 'fact')),
      deadEnds: view(settled.filter((note) => note.kind === 'deadend')),
      other: view(settled.filter((note) => note.kind !== 'fact' && note.kind !== 'deadend')),
    };
  }

  /** The project is checked too: a note's planId alone must never carry another project's text out. */
  private notesOf(plan: PlanItem): MemoryRecord[] {
    const projectId = this.deps.projectOf(plan) ?? undefined;
    return this.deps.memory.listRecords().filter((note) =>
      note.planId === plan.id && note.projectId === projectId && note.dormantSince === undefined && !note.wrong);
  }

  private noteView(plan: PlanItem, note: MemoryRecord): PlanNotebookNote {
    return {
      id: note.id,
      kind: readKind(note),
      text: note.tldr,
      at: note.updatedAt,
      ...(note.content && note.content !== note.tldr ? { detail: note.content } : {}),
      ...(note.sessionId ? { author: this.personOf(plan.id, note.sessionId) } : {}),
      ...(note.taken ? { taken: { ...this.personOf(plan.id, note.taken.sessionId), at: note.taken.at, releasesAt: this.deps.pool.releasesAt(note.taken) } } : {}),
      ...(note.stuck ? { stuck: true as const } : {}),
      ...(note.tried ? { tries: note.tried.length } : {}),
      ...(note.scope ? { scope: note.scope } : {}),
      ...(note.evidence ? { evidence: { ...note.evidence } } : {}),
    };
  }

  private requirePlan(planId: string): PlanItem {
    const plan = this.deps.getPlan(planId);
    if (!plan) throw new Error(PLAN_NOT_FOUND);
    return plan;
  }
}

export function isOpen(plan: PlanItem): boolean {
  return !plan.archivedAt && plan.status !== 'done';
}

function union(list: readonly string[] | undefined, ...added: string[]): string[] {
  return [...new Set([...list ?? [], ...added])];
}

function resultOf(entry: UserEntry): PlanChatSendResult {
  return { entryId: entry.id, ...(entry.waiting ? { waiting: entry.waiting } : {}) };
}

function checkText(text: unknown): string {
  if (typeof text !== 'string' || !text.trim()) throw new Error('The message is empty');
  if (text.length > PLAN_CHAT_TEXT_MAX) throw new Error(`The message is ${text.length} characters; at most ${PLAN_CHAT_TEXT_MAX}.`);
  return text;
}

const record = (input: unknown) => (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

function parseSend(input: unknown): PlanChatSendInput {
  const { requestId, planId, target, text } = record(input);
  if (typeof requestId !== 'string' || !/^[\w-]{8,100}$/.test(requestId)) {
    throw new Error('requestId must be 8 to 100 letters, digits, "-" or "_"');
  }
  if (typeof planId !== 'string') throw new Error(PLAN_NOT_FOUND);
  return { requestId, planId, target: parseTarget(target), text: checkText(text) };
}

function parseTarget(value: unknown): PlanChatTargetInput {
  const { kind, sessionId } = record(value);
  if (kind === 'everyone' || kind === 'question') return { kind };
  if (kind === 'session' && typeof sessionId === 'string' && sessionId) return { kind, sessionId };
  throw new Error('target must be {kind: "everyone"}, {kind: "question"} or {kind: "session", sessionId}');
}

function parseRead(input: unknown): Required<Pick<PlanChatReadInput, 'planId' | 'limit'>> & Pick<PlanChatReadInput, 'before'> {
  const { planId, before, limit } = record(input);
  if (typeof planId !== 'string') throw new Error(PLAN_NOT_FOUND);
  return {
    planId,
    limit: typeof limit === 'number' && limit >= 1 ? Math.min(Math.floor(limit), PAGE_MAX) : PAGE_DEFAULT,
    ...(typeof before === 'string' ? { before } : {}),
  };
}
