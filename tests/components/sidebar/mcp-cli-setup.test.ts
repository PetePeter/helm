/**
 * McpCliSetup component tests — OS-dependent snippet/button behavior.
 *
 * The "Run in <shell>" button and the generated snippets must match the shell
 * that doSpawnShell() opens: cmd.exe on Windows, the user's $SHELL on
 * macOS/Linux.
 *
 * NOTE: these tests stub `window.helmPlatform` (the preload-exposed constant),
 * NOT `process.platform`. An earlier version of this suite stubbed
 * process.platform and passed green while the shipped app was broken on macOS —
 * `process` is undefined in the real renderer (contextIsolation:true,
 * nodeIntegration:false, no Vite define), so every platform branch resolved to
 * Windows. Stubbing the real mechanism is what makes these tests meaningful.
 *
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import McpCliSetup from '../../../renderer/components/settings/pages/McpCliSetup.vue';

function setPlatform(value: NodeJS.Platform): void {
  (window as any).helmPlatform = value;
}

async function mountSetup() {
  const wrapper = mount(McpCliSetup, {
    props: {
      endpoint: 'http://127.0.0.1:47421/mcp',
      tokenLiteral: 'secret-token',
    },
  });
  await wrapper.vm.$nextTick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  return wrapper;
}

const OPENCODE_ID = '1a2b3c4d-0000-4000-8000-000000000002';
const CLAUDE_ID = '1a2b3c4d-0000-4000-8000-000000000003';

/** CLI types reach the renderer keyed by UUID, exactly as tools:getAll returns them. */
function stubCliTypes(cliTypes: Record<string, Record<string, unknown>>): void {
  (window as any).gamepadCli = { toolsGetAll: vi.fn().mockResolvedValue({ cliTypes }) };
}

describe('McpCliSetup.vue env lookup by CLI family', () => {
  beforeEach(() => setPlatform('win32'));
  afterEach(() => { delete (window as any).helmPlatform; });

  // Regression: env was looked up by pre-UUID slug ('claude-code'), so once
  // types were UUID-keyed no snippet ever carried its env lines.
  it('puts a UUID-keyed claude type env into the claude snippet', async () => {
    stubCliTypes({
      [CLAUDE_ID]: { id: CLAUDE_ID, displayName: 'Work Claude', provider: 'claude', env: [{ name: 'ANTHROPIC_BASE_URL', value: 'x' }] },
    });
    const text = (await mountSetup()).text();
    expect(text).toMatch(/set ANTHROPIC_BASE_URL=x\s*claude mcp add/);
    // Only the claude family gets it.
    expect(text.match(/ANTHROPIC_BASE_URL/g)).toHaveLength(1);
  });

  it('infers the family from the spawn command when no provider is set', async () => {
    stubCliTypes({
      [OPENCODE_ID]: { id: OPENCODE_ID, displayName: 'Mine', spawnCommand: 'opencode --x', env: [{ name: 'OC', value: '1' }] },
    });
    const text = (await mountSetup()).text();
    // Exactly one snippet (opencode's) carries it.
    expect(text.match(/set OC=1/g)).toHaveLength(1);
    expect(text).toMatch(/set OC=1\s*if not exist/);
  });
});

/**
 * The core cross-platform correctness property.
 *
 * ${HELM_MCP_TOKEN} must reach the client's config file UNEXPANDED so the CLI
 * resolves it per-launch from the PTY env, giving each Helm session its own
 * HMAC-minted, session-scoped token. cmd.exe has no ${...} syntax so double
 * quotes suffice; POSIX shells expand it at registration time, which froze one
 * session's token into the config forever and 401'd every later session.
 */
describe('McpCliSetup.vue placeholder preservation', () => {
  beforeEach(() => {
    stubCliTypes({});
  });

  afterEach(() => {
    delete (window as any).helmPlatform;
  });

  it('single-quotes placeholder-bearing headers on POSIX', async () => {
    setPlatform('darwin');
    const text = (await mountSetup()).text();

    expect(text).toContain("--header 'Authorization: Bearer ${HELM_MCP_TOKEN}'");
    expect(text).toContain("--header 'X-Helm-Session-Id: ${HELM_SESSION_ID}'");
    // A double-quoted placeholder would be expanded by the shell at
    // registration time — the exact macOS bug this guards against.
    expect(text).not.toContain('--header "Authorization: Bearer ${HELM_MCP_TOKEN}"');
  });

  it('double-quotes placeholder-bearing headers on Windows (unchanged)', async () => {
    setPlatform('win32');
    const text = (await mountSetup()).text();

    expect(text).toContain('--header "Authorization: Bearer ${HELM_MCP_TOKEN}"');
    expect(text).toContain('--header "X-Helm-Session-Id: ${HELM_SESSION_ID}"');
  });

  // A session named "Windows verify — artifacts" made `claude mcp add` refuse
  // the whole server: HTTP header values are ISO-8859-1, so the em dash is an
  // invalid value and the CLI drops the connection with
  //   Header 'X-Helm-Session-Name' has invalid value
  // The server resolves the sender's name from the session id, never from this
  // header, so the safe fix is to stop sending a free-text name as a header.
  it('never puts the free-text session name in a header', async () => {
    for (const platform of ['darwin', 'win32'] as NodeJS.Platform[]) {
      setPlatform(platform);
      const text = (await mountSetup()).text();

      expect(text).not.toContain('X-Helm-Session-Name');
      expect(text).not.toContain('HELM_SESSION_NAME');
    }
  });

  it('preserves the placeholder for every MCP client, on both platforms', async () => {
    for (const platform of ['darwin', 'win32'] as NodeJS.Platform[]) {
      setPlatform(platform);
      const text = (await mountSetup()).text();

      // Claude + Copilot carry the placeholder in a quoted header...
      expect(text).toContain('Authorization: Bearer ${HELM_MCP_TOKEN}');
      // ...Codex passes the variable NAME, which needs no quoting at all.
      expect(text).toContain('--bearer-token-env-var HELM_MCP_TOKEN');
    }
  });
});
