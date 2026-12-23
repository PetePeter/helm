import { describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { ComfyUiSessionHost } from '../src/session/comfyui/comfyui-session-host.js';
import { cloneDefaultComfyUiConfigForKind } from '../src/session/comfyui/comfyui-config.js';

describe('ComfyUI session input', () => {
  it('does not turn generic PTY writes into generation jobs', () => {
    const postChat = vi.fn(async () => undefined);
    const host = new ComfyUiSessionHost({
      tempDir: tmpdir(),
      storesForProfile: () => ({
        artifacts: { getForSession: () => [], create: () => ({}) as never },
        attachments: { addGeneratedMediaFromFile: async () => ({}) as never, getPath: () => '' } as never,
      }),
      postChat,
    });
    const process = host.create('session-1', cloneDefaultComfyUiConfigForKind('image'));

    process.write('a reminder must not render\r');

    expect(postChat).not.toHaveBeenCalled();
    process.kill();
  });

  it('does not queue an image-only request when its gallery reference is unavailable', () => {
    const getAttachment = vi.fn(() => null);
    const postChat = vi.fn(async () => undefined);
    const host = new ComfyUiSessionHost({
      tempDir: tmpdir(),
      storesForProfile: () => ({
        artifacts: { getForSession: () => [{ id: 'chat-files', title: 'Chat files' }] as never, create: () => ({}) as never },
        attachments: {
          add: () => ({}) as never,
          addGeneratedMediaFromFile: async () => ({}) as never,
          get: getAttachment,
          getPath: () => '',
        } as never,
      }),
      postChat,
    });
    const process = host.create('session-5', cloneDefaultComfyUiConfigForKind('image'));

    expect(() => host.submit('session-5', '', 'image-qwen-image-2-1', undefined, undefined, undefined, ['missing']))
      .toThrow('A selected reference image is no longer available in this session');
    expect(getAttachment).toHaveBeenCalledWith('chat-files', 'missing');
    expect(postChat).not.toHaveBeenCalled();
    process.kill();
  });
});
