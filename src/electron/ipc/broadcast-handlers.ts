import { ipcMain } from 'electron';
import type { ProfileRuntime } from '../../session/profile-runtime.js';
import type { PtyManager } from '../../session/pty-manager.js';
import type { ChatBroker } from '../../session/chat/chat-broker.js';
import type { MobileChatJournal } from '../../mobile/mobile-chat-journal.js';
import type { HelmControlService } from '../../mcp/helm-control-service.js';
import { logger } from '../../utils/logger.js';
import { findOpenPrompt } from '../../session/open-prompt.js';
import { ParentProbe, TIMEOUT_MS } from '../../session/process-parents.js';
import { BroadcastService, type BroadcastPreview, type BroadcastResult } from '../../session/broadcast-service.js';

export type BroadcastPreviewReply = ({ ok: true } & BroadcastPreview) | { ok: false; error: string };
export type BroadcastSendReply = ({ ok: true } & BroadcastResult) | { ok: false; error: string };

/** The second try is shorter: a phone gives the call up after 10 s, and must get the reason before that. */
const PROCESS_LIST_LIMITS_MS = [TIMEOUT_MS, 3_000];

/** One BroadcastService per profile, kept for the app's life: it holds the request ids already used. */
export function createBroadcastServices(deps: {
  runtimeFor: (profileId: string) => ProfileRuntime;
  serviceFor: (profileId: string) => Pick<HelmControlService, 'sendNoticeToSession'>;
  ptyManager: PtyManager;
  journal: MobileChatJournal;
  chatBroker: ChatBroker;
  probe?: Pick<ParentProbe, 'read'>;
}): (profileId: string) => BroadcastService {
  const services = new Map<string, BroadcastService>();
  const probe = deps.probe ?? new ParentProbe(undefined, undefined, PROCESS_LIST_LIMITS_MS);
  return profileId => {
    let service = services.get(profileId);
    if (!service) {
      service = new BroadcastService({
        sessions: () => deps.runtimeFor(profileId).sessionManager.getAllSessions(),
        facts: async () => {
          const parents = await probe.read();
          // After the slow process snapshot, so the screens are as fresh as they can be.
          const atPrompt = new Set<string>();
          const unreadable = new Set<string>();
          await Promise.all(deps.runtimeFor(profileId).sessionManager.getAllSessions().map(async ({ id }) => {
            try {
              if (findOpenPrompt(await deps.ptyManager.getTerminalViewport(id)) !== null) atPrompt.add(id);
            } catch (error) {
              // It may stand at a prompt. The other sessions still get their answer.
              unreadable.add(id);
              logger.warn(`[Broadcast] Could not read the screen of ${id}: ${error}`);
            }
          }));
          return {
            cliEntry: cliType => deps.runtimeFor(profileId).configLoader.getCliTypeEntry(cliType),
            isRunning: id => deps.ptyManager.has(id),
            hasCliExited: id => deps.ptyManager.hasCliLeftShell(id),
            isCliLive: id => unreadable.has(id) ? false : deps.ptyManager.isCliLive(id, parents),
            isAtPrompt: id => atPrompt.has(id),
          };
        },
        deliver: (id, text, assertStillWanted) => deps.serviceFor(profileId).sendNoticeToSession(id, text, assertStillWanted),
        wasDelivered: (id, originId) => deps.journal.findByOriginId(id, originId) !== null,
        // `source: 'desktop'` = the user's own words, so desktop voice does not read them out.
        record: async (sessionId, text, originId) => {
          await deps.chatBroker.send({ sessionId, text, originId, source: 'desktop', broadcast: true });
        },
      });
      services.set(profileId, service);
    }
    return service;
  };
}

/** The desktop's own door. `activeService` is asked per call: the visible profile can change. */
export function setupBroadcastHandlers(activeService: () => BroadcastService): void {
  ipcMain.handle('broadcast:preview', async (): Promise<BroadcastPreviewReply> =>
    reply(() => activeService().preview()));
  ipcMain.handle('broadcast:send', async (_event, input: unknown): Promise<BroadcastSendReply> =>
    reply(() => activeService().send(input)));
}

async function reply<T>(run: () => Promise<T>): Promise<({ ok: true } & T) | { ok: false; error: string }> {
  try {
    return { ok: true, ...await run() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
