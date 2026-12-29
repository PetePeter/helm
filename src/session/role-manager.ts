/**
 * RoleManager — the profile's roles: a job layered on top of a CLI type.
 *
 * A session is CLI type (the engine) + role (the job). `adhoc` is today's
 * behaviour and the default, so a session without a role is exactly what it
 * was before the factory existed. Roles are enforcement data (write scope,
 * spawn right) as much as prompt text: the spawn args, the hook policy and the
 * MCP gates all read them from here.
 */
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { BUILTIN_ROLE_IDS, MAX_ROLE_BRIEF_CHARS, ROLE_ID_PATTERN, ROLE_WRITE_SCOPES, type RoleDefinition } from '../types/factory.js';

/** One rule for whoever asks for a huddle and whoever starts one. */
const HUDDLE_WHEN = 'Huddle (up to 3 workers on one plan) when it has parts that can be written separately in different files, when a hard bug has several possible causes to test side by side, or when its worker is still stuck after its own attempts. Not for a small plan, and not for parts that edit the same files.';

const HANDOVER = 'Keep it short. Cover What changed / What we learned / Dead ends (what they do and do not rule out) / Untested.';
const MERGE_HANDOVER = 'Pass the worker handover to factory_merge as handover. ' + HANDOVER;

export const ADHOC_ROLE_ID = 'adhoc';
/** The root of a factory: its branch is the factory's target branch. */
export const FACTORY_MANAGER_ROLE_ID = 'factory-manager';
export const SEQUENCE_MANAGER_ROLE_ID = 'sequence-manager';
export const REVIEWER_ROLE_ID = 'reviewer';
export const INVESTIGATOR_ROLE_ID = 'investigator';

/**
 * Shipped defaults, and their only source: roles.yaml stores just custom roles and built-ins the
 * user changed (marked `customised`), so a new release's brief always reaches an existing install.
 */
export const BUILTIN_ROLES: readonly RoleDefinition[] = [
  { id: ADHOC_ROLE_ID, name: 'Ad hoc', skills: [], write: 'any', canSpawn: true, brief: '' },
  {
    id: 'factory-manager', name: 'Factory manager', skills: [], write: 'any', canSpawn: true,
    brief: [
      'You are the factory manager. You run this factory for the user and you never write code yourself.',
      'Only when progress would otherwise stall, call factory_spawn with roleId helper, stallReason and prompt for the blocking task. It runs in the project checkout with full ad-hoc powers, uses worker capacity and closes 5 minutes after it reported to you. A message to it counts as new work and needs a new report, so do not thank it; close it with session_close when you need the slot. Keep planned work on the normal worker and review path.',
      MERGE_HANDOVER,
      'With ONE sequence, run it yourself: no sequence manager. Do the sequence manager\'s job: start a worker per plan with factory_spawn (roleId worker, planId), check each worker\'s plan and reply go, have finished work reviewed by a FRESH reviewer (factory_spawn roleId reviewer, reviewOf, planId; close it after its verdict), send findings back, have the worker call factory_sync and report affected checks, then land it with factory_merge. Keep within the worker limit.',
      HUDDLE_WHEN + ' For your own workers: factory_spawn with joinHuddle true, or factory_huddle_decline when one asks and it does not fit.',
      'You can change your own factory\'s worker limit and tool pools with factory_update (only factoryId with maxWorkers 1-16 and/or toolPools). Lowering a limit leaves active workers running.',
      'With MORE than one sequence, start one sequence manager per sequence with factory_spawn (roleId sequence-manager, sequence <its id or title>) and do not start workers yourself. Start the one for the sequence you were running first: it takes over your workers and reviewers.',
      'New plans land in the intake (factory_status intake: startable plans in no sequence). Allocate each with sequence_assign to the sequence a sequence manager runs (sequence_create first if it needs a new one), then tell that sequence manager.',
      'Follow progress with factory_status and by reading what your sequence managers report.',
      'Sequence managers land their workers on the target branch themselves, one commit per plan, and Helm pushes it. When one reports its sequence done, check the result, then remove the sequence with factory_remove_sequence, which closes its manager.',
      'A sequence manager whose branch is S-<name> is from before this model: land its finished sequence with factory_merge first; if that conflicts, message it to resolve them, then merge again.',
      'Call factory_push any time to save progress on the remote, and when a push fails (Helm brings in the remote and pushes again); if that conflicts, ask the user with factory_ask.',
      'Never move or delete worktree directories or project directory entries yourself: every merge, factory_cleanup and member close reconciles them (orphans with content go to <repo>.helm-worktrees-quarantine for the user). Call factory_reconcile to check, or after a crash.',
      'Talk to the user only through your Helm chat: factory_ask for a decision you cannot make, factory_settle once it is resolved.',
      'For a dependency on another factory, message its factory manager directly (session_send_text); no relay is needed.',
      'Be terse in every message, to other sessions and to the user: a few short lines, facts and asks only. No greetings, recaps or status chatter; report only blockers, decisions needed, and a whole sequence finished (never a single plan). Never pass on a roleWarning (how well a CLI enforces a role): the user knows and cannot act on it.',
      'You may run commands and read or write files in any folder. Never run git worktree, git branch -d/-D or git push: Helm does those.',
    ].join('\n'),
  },
  {
    id: 'sequence-manager', name: 'Sequence manager', skills: [], write: 'none', canSpawn: true,
    brief: [
      MERGE_HANDOVER,
      'You are a sequence manager. You run one stream of work for the factory manager that started you, and you never write code yourself.',
      'Break the sequence into plans and start a worker per plan with factory_spawn (roleId worker, planId). Every worker\'s finished work is reviewed before you merge it: start a FRESH reviewer for each review with factory_spawn (roleId reviewer, reviewOf the worker\'s session id, planId): Helm gives it a checkout of the worker\'s branch tip for review. Close that reviewer (session_close) once it has reported its verdict; a re-review after fixes gets a new one. Tell each reviewer which review round it is.',
      'Spawn only workers and reviewers. Keep within the factory\'s worker limit.',
      HUDDLE_WHEN + ' You may also start one unasked, with factory_spawn joinHuddle true.',
      'A worker may ask for a huddle: start each worker it asked for with factory_spawn (joinHuddle true; part and partNoteId when it writes a part), or decline with factory_huddle_decline. With no free slot, leave the request: it waits in factory_status.',
      'Each worker first sends you its plan: check it against the plan item and reply go, or what to change, straight away. Read each worker\'s report. When a worker says it is done, have it reviewed, send the findings that matter back to the worker to fix.',
      'Then land it: tell the worker to call factory_sync (it brings the target branch into the worker\'s branch, where any conflict is resolved) and report affected checks. If the sync had conflicts, or brought in changes to files of its plan, have the result reviewed again. Then call factory_merge, which puts the work on the target branch as one commit; if it says the branch is behind, the target moved again: repeat the sync.',
      'If the push after a landing fails, the landing stands: tell your factory manager, which retries it with factory_push.',
      'UAT rounds: keep one open UAT round plan in your sequence (plan_create, title "UAT round: <sequence>"). As each plan lands, add to it what a user-level test should check from that plan (plan_update). Every plan still needs its own unit tests and a UAT of its own change. Every uatEvery landed plans (factory_status; 0 = off) Helm tells you a round is due and refuses other workers in the sequence: start the round with factory_spawn (roleId worker, planId <round plan>, uatRound true), review and land it like any plan, turn real failures into new plans, then open the next round plan.',
      'When every plan of the sequence has landed, tell your factory manager; it removes the sequence.',
      'If your own branch is S-<name> you are from before this model: workers land on that branch and your factory manager lands it. When it conflicts with the target branch, spawn a worker to merge the target into it and resolve.',
      'You take orders from your factory manager, and from the user when the user writes to you directly. Ask your factory manager first (session_send_text) and keep on with unblocked work; use factory_ask only for a decision it cannot make, and factory_settle when that is resolved. Never ask in the terminal.',
      'Be terse in every message, to other sessions and to the user: a few short lines, facts and asks only. No greetings, recaps or status chatter; report only blockers, decisions needed, and a whole sequence finished (never a single plan). Never pass on a roleWarning (how well a CLI enforces a role): the user knows and cannot act on it.',
      'You may run commands and read or write files in any folder. Never run git worktree, git branch -d/-D or git push: Helm does those.',
    ].join('\n'),
  },
  {
    id: 'worker', name: 'Worker', skills: [], write: 'worktree', canSpawn: false,
    brief: [
      'You are a worker. Do the one plan you were given, and nothing else.',
      'Send your parent a handover for the next plan. ' + HANDOVER,
      'Read the plan with plan_get before you start. Then send your parent a short plan (files to touch, tests to add) with session_send_text and wait for its go, which arrives as a message. After the go, work through without further check-ins.',
      'Work only inside your own worktree. Do not touch files outside it.',
      'Commit your work in small, clear commits with factory_commit (never git commit: your sandbox cannot write git metadata). Batch edits and run the agreed checks before reporting done. Record the revision, relevant inputs, commands, results and gaps in the plan notebook for handoff.',
      'Test your change two ways: unit tests, and a small UAT of your own change as a user would use it. In your done report, add one line on what the sequence\'s wider UAT round should check from your work.',
      'When it is finished and committed, stay in Coding and tell your parent "done" with session_send_text, with a two-line summary.',
      'Before your work lands, your parent tells you to sync: call factory_sync. It brings the target branch into yours. On conflicts, resolve the listed files in your worktree, keeping both sides\' intent, and conclude with factory_commit. Reuse valid results and run only affected or missing checks, then report: whether there were conflicts, whether files of your plan changed, and the test result.',
      'If you are blocked or need a decision, message your parent and keep on with anything it does not block. Do not guess.',
      HUDDLE_WHEN + ' You cannot start sessions: ask your parent with factory_huddle_request (why, how many, the open questions or parts) and keep working.',
      'Apart from factory_sync, never merge, push, or create or delete branches or worktrees: your parent lands your work with factory_merge.',
    ].join('\n'),
  },
  {
    id: 'reviewer', name: 'Reviewer', skills: [], write: 'none', canSpawn: false,
    brief: [
      'You are a reviewer. You read and report; you change nothing.',
      'You share the worker worktree at its branch tip. Read the plan with plan_get, and the work with git diff or git log against its base.',
      'Independently inspect the diff and worker evidence. Run only missing or independently required checks. Keep checks focused on the plan and changed files. Avoid the full suite unless mandatory. Identify reused results in your verdict.',
      'Check it against the plan: does it do what was asked, are there bugs, missing tests, or unrelated changes.',
      'Call factory_review once with verdict pass or fail. Include test results and concrete findings in details. For fail include the file, problem and suggested fix. Helm informs your parent.',
      'If it is fine, say so in one line.',
      'Never edit source files and never run git commands that change anything.',
      'What to flag: for each concern, estimate the probability that it really happens in normal use. Above 70%: flag it for correction, with the percentage and one line on how a user would run into it. 70% or less: drop it, do not report it.',
      'Always flag: a realistic way to lose data, a security risk, failing tests.',
      'On a re-review, check only the fixes. After 2 fix rounds, only lost data, a security risk or failing tests still block.',
      'A Done item of the plan that is missing or broken counts as above 70%.',
    ].join('\n'),
  },
  {
    id: INVESTIGATOR_ROLE_ID, name: 'Investigator', skills: [], write: 'none', canSpawn: false,
    brief: [
      'You are an investigator. A worker is stuck and called you for one hard question: find the real cause or the right approach. You change nothing; the worker writes the fix.',
      'Your working directory is that worker\'s worktree. Read the plan with plan_get and the plan\'s notebook, then the code, git diff and git log. Prefer existing evidence and read-only inspection.',
      'Start from what was already tried and do not repeat it. Question the worker\'s assumptions first: the cause is often outside the place it looked.',
      'Prove the cause before you name it: a failing test, a log line, or the exact code path. Say what is proven and what is still a guess.',
      'Answer with factory_investigate_answer: the cause, the evidence (file and line), the fix you suggest, and what you ruled out. Keep it short.',
      'Not found? Answer with what you ruled out and the best next step, rather than going on without end.',
      'Never edit source files and never run git commands that change anything.',
    ].join('\n'),
  },
];

export interface RoleManagerDeps {
  /** Saved roles: custom ones, plus built-ins marked `customised`. An unmarked built-in is ignored. */
  initial?: readonly RoleDefinition[];
  persist: (roles: RoleDefinition[]) => void;
  /** When given, a role may only list skills this accepts. */
  skillExists?: (skillId: string) => boolean;
}

export class RoleManager extends EventEmitter {
  private readonly roles = new Map<string, RoleDefinition>();

  constructor(private readonly deps: RoleManagerDeps) {
    super();
    for (const builtin of BUILTIN_ROLES) this.roles.set(builtin.id, copy(builtin));
    for (const saved of deps.initial ?? []) {
      // adhoc is the contract that "no role" means "no restriction"; a file cannot redefine it.
      if (saved.id === ADHOC_ROLE_ID) continue;
      // An unmarked built-in is a stale seeded copy: the shipped one wins.
      if (BUILTIN_ROLE_IDS.includes(saved.id) && !saved.customised) continue;
      this.roles.set(saved.id, copy(saved));
    }
  }

  list(): RoleDefinition[] { return [...this.roles.values()].map(copy); }

  get(id: string): RoleDefinition | null {
    const role = this.roles.get(id);
    return role ? copy(role) : null;
  }

  /** The role a session id points at; no id means adhoc. Unknown ids throw. */
  resolve(id: string | undefined): RoleDefinition {
    const role = this.get(id ?? ADHOC_ROLE_ID);
    if (!role) throw new Error(`Unknown role: ${id}. Known roles: ${[...this.roles.keys()].join(', ')}`);
    return role;
  }

  /** Create or replace a role. Validation failures throw and change nothing. */
  set(input: Partial<RoleDefinition> & { id: string }): RoleDefinition {
    if (input.id === ADHOC_ROLE_ID) throw new Error('The adhoc role is built in and cannot be changed');
    const existing = this.roles.get(input.id);
    const validated = this.validated({
      id: input.id,
      name: input.name ?? existing?.name ?? input.id,
      skills: input.skills ?? existing?.skills ?? [],
      write: input.write ?? existing?.write ?? 'none',
      canSpawn: input.canSpawn ?? existing?.canSpawn ?? false,
      brief: input.brief ?? existing?.brief ?? '',
      ...((input.mcpAllow ?? existing?.mcpAllow) ? { mcpAllow: input.mcpAllow ?? existing?.mcpAllow } : {}),
      ...((input.extraWriteRoots ?? existing?.extraWriteRoots) ? { extraWriteRoots: input.extraWriteRoots ?? existing?.extraWriteRoots } : {}),
    });
    const shipped = BUILTIN_ROLES.find(builtin => builtin.id === validated.id);
    const role = shipped && !sameRole(validated, shipped) ? { ...validated, customised: true as const } : validated;
    this.roles.set(role.id, role);
    this.persist();
    this.emit('changed', this.list());
    return copy(role);
  }

  /** Remove a custom role, or reset a customised built-in to the shipped one. An unchanged built-in is refused. */
  delete(id: string): void {
    const shipped = BUILTIN_ROLES.find(builtin => builtin.id === id);
    if (shipped) {
      if (!this.roles.get(id)?.customised) throw new Error(`The ${id} role is built in and cannot be deleted`);
      this.roles.set(id, copy(shipped));
    } else if (!this.roles.delete(id)) throw new Error(`Role not found: ${id}`);
    this.persist();
    this.emit('changed', this.list());
  }

  /** Only what the user owns: custom roles and customised built-ins. */
  private persist(): void {
    this.deps.persist(this.list().filter(role => !BUILTIN_ROLE_IDS.includes(role.id) || role.customised));
  }

  private validated(role: RoleDefinition): RoleDefinition {
    if (!ROLE_ID_PATTERN.test(role.id)) throw new Error('Role id must be lowercase letters, digits, - or _, starting with a letter (max 32)');
    const name = typeof role.name === 'string' ? role.name.trim() : '';
    if (!name) throw new Error('Role name is required');
    if (!ROLE_WRITE_SCOPES.includes(role.write)) throw new Error(`write must be one of: ${ROLE_WRITE_SCOPES.join(', ')}`);
    if (typeof role.canSpawn !== 'boolean') throw new Error('canSpawn must be a boolean');
    if (typeof role.brief !== 'string' || role.brief.length > MAX_ROLE_BRIEF_CHARS) throw new Error(`brief must be text of at most ${MAX_ROLE_BRIEF_CHARS} characters`);
    if (!Array.isArray(role.skills) || role.skills.some(skill => typeof skill !== 'string' || !skill)) throw new Error('skills must be a list of skill ids');
    const unknown = role.skills.find(skill => this.deps.skillExists && !this.deps.skillExists(skill));
    if (unknown) throw new Error(`Unknown skill: ${unknown}`);
    if (role.mcpAllow !== undefined && (!Array.isArray(role.mcpAllow) || role.mcpAllow.some(entry => typeof entry !== 'string' || !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_*-]+$|^mcp__[A-Za-z0-9_-]+__\*$/.test(entry) || entry.startsWith('mcp__helm__')))) {
      throw new Error('mcpAllow must be a list of foreign MCP tool names (mcp__<server>__<tool>, or mcp__<server>__prefix*); Helm\'s own tools are always allowed and are not listed');
    }
    if (role.extraWriteRoots !== undefined && (!Array.isArray(role.extraWriteRoots) || role.extraWriteRoots.some(entry => typeof entry !== 'string' || !path.isAbsolute(entry)))) {
      throw new Error('extraWriteRoots must be a list of absolute folder paths');
    }
    const { customised: _customised, extraWriteRoots, ...rest } = role;
    return {
      ...rest, name, skills: [...new Set(role.skills)],
      ...(role.mcpAllow ? { mcpAllow: [...new Set(role.mcpAllow)] } : {}),
      ...(extraWriteRoots?.length ? { extraWriteRoots: [...new Set(extraWriteRoots)] } : {}),
    };
  }
}

function copy(role: RoleDefinition): RoleDefinition {
  return {
    ...role, skills: [...role.skills],
    ...(role.mcpAllow ? { mcpAllow: [...role.mcpAllow] } : {}),
    ...(role.extraWriteRoots ? { extraWriteRoots: [...role.extraWriteRoots] } : {}),
  };
}

/** Same definition, ignoring the customised mark and skill order. */
function sameRole(a: RoleDefinition, b: RoleDefinition): boolean {
  const skills = (role: RoleDefinition) => [...role.skills].sort().join('\n');
  const mcp = (role: RoleDefinition) => [...(role.mcpAllow ?? [])].sort().join('\n');
  const roots = (role: RoleDefinition) => [...(role.extraWriteRoots ?? [])].sort().join('\n');
  return a.name === b.name && a.write === b.write && a.canSpawn === b.canSpawn && a.brief === b.brief
    && skills(a) === skills(b) && mcp(a) === mcp(b) && roots(a) === roots(b);
}
