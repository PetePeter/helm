import { pendingRolePrompt } from './session-reload-prompt.js';
import type { PlanTransition } from '../types/plan.js';
import type { SessionInfo, SessionRemovedEvent } from '../types/session.js';
import { logger } from '../utils/logger.js';
import { intakeOf } from './factory-status.js';
import type { ProfileRuntime } from './profile-runtime.js';
import { FACTORY_MANAGER_ROLE_ID } from './role-manager.js';
import type { WalkthroughManager } from './walkthrough-manager.js';

export function bindWalkthroughIssues(
  walkthroughs: WalkthroughManager,
  { planManager, factoryManager, sessionManager, projectStore }: ProfileRuntime,
  notify: (sessionId: string, text: string) => Promise<unknown>,
): () => void {
  const waiting = new Set<Promise<void>>();
  function refresh(planId: string) {
    const plan = planManager.getItem(planId);
    if (!plan) return;
    let recipient: string | undefined;
    const updated = walkthroughs.updateIssue(planId, () => {
      if (plan.status === 'done') return 'fixed';
      if (plan.status === 'coding' || plan.status === 'review') return 'building';
      if (plan.status === 'blocked') return 'blocked';
      if (plan.status !== 'ready') return 'investigating';
      if (plan.sequenceId || plan.sessionId) return 'planned';

      const projectId = plan.projectId ?? projectStore.findByPath(plan.dirPath)?.id;
      if (!projectId) return 'no factory';
      const sessions = sessionManager.getAllSessions();
      const active = factoryManager.list(projectId).filter(factory => !factory.paused);
      const manager = sessions.find(s => !s.frozen && s.factoryRoleId === FACTORY_MANAGER_ROLE_ID
        && active.some(factory => factory.id === s.factoryId));
      if (!manager) return 'no factory';
      const startup = pendingRolePrompt(manager);
      if (startup) {
        // Re-evaluate all eligibility (including pause, claim and manager
        // replacement) once per startup, without committing a stale send.
        if (!waiting.has(startup)) {
          waiting.add(startup);
          void startup.then(() => {
            if (waiting.delete(startup)) refreshIssues();
          }, () => { waiting.delete(startup); }); // Its CLI quit: nobody is there to notify.
        }
        return 'no factory';
      }

      // factory_status derives intake from unclaimed startable plans. Only the manager
      // allocates them to sequences and starts workers under the normal factory gates.
      const dir = projectStore.getById(projectId)?.canonicalPath;
      const candidates = dir ? planManager.getStartableForDirectory(dir).filter(item => item.id === planId) : [];
      if (!intakeOf(candidates).length) return 'no factory';
      recipient = manager.id;
      return 'planned';
    });
    if (updated && recipient) {
      void notify(recipient, '[Helm] Walkthrough issue ' + (plan.humanId ?? planId)
        + ' is in factory intake. Investigate the annotated failure and allocate it as soon as factory rules allow.')
        .catch(error => logger.warn(`[Walkthrough] Intake notice failed for ${planId}: ${error}`));
    }
  }

  const pending = new Set<string>();
  const changed = ({ planId }: Pick<PlanTransition, 'planId'>) => {
    // Computed ready fires before the state assignment and before filing can commit or roll back.
    if (pending.has(planId)) return;
    pending.add(planId);
    queueMicrotask(() => {
      if (!pending.delete(planId)) return;
      try {
        refresh(planId);
      } catch (error) {
        logger.error(`[Walkthrough] Cannot refresh issue ${planId}: ${error}`);
      }
    });
  };
  const refreshIssues = () => {
    for (const planId of walkthroughs.issuePlanIds()) changed({ planId });
  };
  // The factory is created before its manager session starts.
  const managerChanged = (session: SessionInfo) => {
    if (session.factoryRoleId === FACTORY_MANAGER_ROLE_ID) refreshIssues();
  };
  const removed = ({ session }: SessionRemovedEvent) => managerChanged(session);
  planManager.on('plan:state', changed);
  factoryManager.on('changed', refreshIssues);
  sessionManager.on('session:added', managerChanged);
  sessionManager.on('session:removed', removed);
  refreshIssues();
  return () => {
    planManager.off('plan:state', changed);
    factoryManager.off('changed', refreshIssues);
    sessionManager.off('session:added', managerChanged);
    sessionManager.off('session:removed', removed);
    waiting.clear();
    pending.clear();
  };
}
