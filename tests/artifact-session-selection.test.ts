/**
 * The artifacts pane remembers, per session, which artifact and version was
 * open — switching sessions and back lands where you were.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../renderer/ipc/clients.js', () => ({
  configClient: {},
  artifactsClient: {
    artifactList: vi.fn().mockResolvedValue([]),
    artifactAttachmentList: vi.fn().mockResolvedValue([]),
  },
  eventsClient: { onArtifactChanged: vi.fn(), onArtifactReveal: vi.fn() },
}));

const { useArtifactViewer } = await import('../renderer/composables/useArtifactViewer.js');
const { artifactsClient } = await import('../renderer/ipc/clients.js');

const art = (id: string, sessionId: string) =>
  ({ id, title: id, kind: 'markdown', versions: [], createdAt: 1, updatedAt: 1, sessionId });

describe('per-session artifact selection', () => {
  it('restores the artifact and pinned version after a round trip, and falls back when it was deleted', async () => {
    const lists: Record<string, unknown[]> = {
      s1: [art('a1', 's1'), art('a2', 's1')],
      s2: [art('b1', 's2')],
    };
    (artifactsClient.artifactList as any).mockImplementation(async (id: string) => lists[id] ?? []);
    const viewer = useArtifactViewer();

    await viewer.setActiveSession('s1');
    expect(viewer.selectedId.value).toBe('a1');
    viewer.select('a2');
    viewer.setVersion(3);

    await viewer.setActiveSession('s2');
    expect(viewer.selectedId.value).toBe('b1');

    await viewer.setActiveSession('s1');
    expect(viewer.selectedId.value).toBe('a2');
    expect(viewer.selectedVersion.value).toBe(3);

    await viewer.setActiveSession('s2');
    lists.s1 = [art('a1', 's1')];
    await viewer.setActiveSession('s1');
    expect(viewer.selectedId.value).toBe('a1');
    expect(viewer.selectedVersion.value).toBeNull();
  });
});
