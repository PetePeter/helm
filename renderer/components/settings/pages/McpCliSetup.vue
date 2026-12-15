<script setup lang="ts">
import AppButton from '../../common/AppButton.vue';
import { appClient, attachmentsClient, configClient, contextsClient, deliveryClient, dialogClient, eventsClient, incomingClient, keyboardClient, patternsClient, plansClient, projectsClient, schedulerClient, sessionsClient, systemClient, terminalClient, toolsClient } from '../../../ipc/clients.js';
/**
 * McpCliSetup.vue — Extracts Global CLI Setup section from McpTab.vue
 * with env var awareness, copy button, and a run-in-shell button per snippet.
 * Snippets and the run button are OS-dependent: cmd.exe syntax on Windows,
 * POSIX syntax on macOS/Linux (the PTY default shell there) — so the emitted
 * command actually runs in whatever shell doSpawnShell() opens.
 *
 * Every snippet must ALSO keep `${HELM_MCP_TOKEN}` unexpanded through
 * registration; see quoteArg() below for why that differs per shell.
 */
import { ref, computed, onMounted } from 'vue';
import { isWindows as detectWindows, getPlatform } from '../../../utils/platform.js';
import SectionHeader from '../primitives/SectionHeader.vue';
import ToggleRow from '../primitives/ToggleRow.vue';

const isWindows = detectWindows();
const shellName = isWindows ? 'cmd.exe' : (getPlatform() === 'darwin' ? 'zsh' : 'bash');
const runLabel = `Run in ${shellName}`;

/**
 * Quote a CLI argument so `${HELM_MCP_TOKEN}`-style placeholders survive
 * REGISTRATION UNEXPANDED and land literally in the client's config file.
 *
 * This is the whole reason MCP setup worked on Windows but not macOS: cmd.exe
 * has no `${...}` syntax, so double-quoted placeholders were stored verbatim
 * and the client expanded them per-launch from the PTY env that
 * resolveConfiguredSpawnEnv() injects — giving each session its own minted,
 * session-scoped token. POSIX shells expand `${...}` at registration time, so
 * the config froze one session's token forever and every later session got a
 * 401. Single quotes on POSIX restore the Windows semantics exactly.
 */
function quoteArg(text: string): string {
  if (isWindows) return `"${text}"`;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

const props = defineProps<{
  endpoint: string;
  tokenLiteral: string;
}>();

const emit = defineEmits<{
  'run-in-shell': [command: string];
}>();

const useEnvVar = ref(true);
type EnvEntry = { name: string; value: string };
type CliFamily = 'claude' | 'codex' | 'copilot' | 'opencode';
const cliEnvs = ref(new Map<CliFamily, EnvEntry[]>());

const FAMILY_WORD = /\b(claude|codex|copilot|opencode)\b/i;

/**
 * Which setup snippet a CLI type feeds. Types are UUID-keyed with free-text
 * names, so the family comes from the stamped `provider`, else from the words
 * in its label/spawn command (opencode has no provider, so it always guesses).
 */
function cliFamily(entry: Record<string, any>): CliFamily | null {
  if (entry.provider) return entry.provider;
  const match = FAMILY_WORD.exec(`${entry.displayName ?? ''} ${entry.spawnCommand ?? ''}`);
  return match ? (match[1].toLowerCase() as CliFamily) : null;
}

onMounted(async () => {
  try {
    const { cliTypes } = await toolsClient.toolsGetAll();
    // First type with env per family wins — list order is the user's order.
    for (const entry of Object.values(cliTypes ?? {}) as Array<Record<string, any>>) {
      const family = cliFamily(entry);
      if (family && entry.env?.length && !cliEnvs.value.has(family)) cliEnvs.value.set(family, entry.env);
    }
  } catch (error) {
    console.error('[McpCliSetup] Failed to load CLI env vars:', error);
  }
});

function envForCli(family: CliFamily): EnvEntry[] {
  return cliEnvs.value.get(family) ?? [];
}

function envSetupLines(entries: EnvEntry[]): string {
  const keyword = isWindows ? 'set ' : 'export ';
  return entries.map((e) => `${keyword}${e.name}=${e.value}`).join('\n');
}

const codexEnv = computed(() => envForCli('codex'));
const codexSetup = computed(() => {
  const env = envSetupLines(codexEnv.value);
  // --bearer-token-env-var passes a variable NAME, so it is inherently
  // shell-safe and resolves per-launch on every platform. The literal branch
  // bakes in the base token, which the server treats as anonymous read-only.
  const cmd = useEnvVar.value
    ? `codex mcp add helm --url ${props.endpoint} --bearer-token-env-var HELM_MCP_TOKEN`
    : `codex mcp add helm --url ${props.endpoint} --bearer-token ${quoteArg(props.tokenLiteral)}`;
  return env ? `${env}\n${cmd}` : cmd;
});

const claudeEnv = computed(() => envForCli('claude'));
const claudeSetup = computed(() => {
  const env = envSetupLines(claudeEnv.value);
  // No X-Helm-Session-Name header, deliberately. Session names are free text and
  // HTTP header values are ISO-8859-1, so one em dash or emoji in a name makes
  // `claude mcp add` reject the whole server ("has invalid value") and the CLI
  // silently loses every Helm tool. The server resolves the sender's name from
  // X-Helm-Session-Id and never reads a name header, so nothing is lost.
  const headers = [
    'Authorization: Bearer ${HELM_MCP_TOKEN}',
    'X-Helm-Session-Id: ${HELM_SESSION_ID}',
  ].map(h => `--header ${quoteArg(h)}`).join(' ');
  const cmd = `claude mcp add --transport http --scope user helm ${props.endpoint} ${headers}`;
  return env ? `${env}\n${cmd}` : cmd;
});

const copilotEnv = computed(() => envForCli('copilot'));
const copilotSetup = computed(() => {
  const env = envSetupLines(copilotEnv.value);
  const bearer = useEnvVar.value ? '${HELM_MCP_TOKEN}' : props.tokenLiteral;
  const cmd = `copilot mcp add --transport http helm ${props.endpoint} --header ${quoteArg(`Authorization: Bearer ${bearer}`)}`;
  return env ? `${env}\n${cmd}` : cmd;
});

const opencodeEnv = computed(() => envForCli('opencode'));
const opencodeSetup = computed(() => {
  const env = envSetupLines(opencodeEnv.value);
  const json = JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      helm: {
        type: 'remote',
        url: props.endpoint,
        enabled: true,
        headers: { Authorization: `Bearer ${props.tokenLiteral}` },
      },
    },
  });
  let cmd: string;
  if (isWindows) {
    const configDir = '%USERPROFILE%\\.config\\opencode';
    cmd = [
      `if not exist "${configDir}" mkdir "${configDir}"`,
      `powershell -Command "Set-Content -Path '${configDir}\\opencode.json' -Value '${json.replace(/'/g, "''")}'"`,
    ].join('\n');
  } else {
    // Quoted heredoc delimiter → no shell expansion/escaping of the JSON body.
    const configDir = '$HOME/.config/opencode';
    cmd = [
      `mkdir -p "${configDir}"`,
      `cat > "${configDir}/opencode.json" <<'HELM_EOF'`,
      json,
      'HELM_EOF',
    ].join('\n');
  }
  return env ? `${env}\n${cmd}` : cmd;
});

function copySnippet(text: string): void {
  navigator.clipboard.writeText(text);
}

/**
 * Sandbox mode: these commands re-register Helm in the user's REAL global CLI configs
 * (~/.claude.json, ~/.codex/config.toml, …) at THIS instance's port. Running them from a sandbox
 * would silently re-point the real Helm's CLIs at a throwaway instance, so Run is disabled there.
 */
const sandboxName = ref('');
onMounted(async () => {
  try {
    const info = await appClient.appGetSandbox();
    if (info?.active) sandboxName.value = info.name;
  } catch {
    // An older main process without the channel: not a sandbox.
  }
});

function onRunInShell(command: string): void {
  if (sandboxName.value) return;
  emit('run-in-shell', command);
}
</script>

<template>
  <div class="tg-section">
    <SectionHeader title="Global CLI Setup" />
    <p v-if="sandboxName" class="settings-form__hint" data-testid="sandbox-mcp-setup-warning">
      Sandbox "{{ sandboxName }}": these commands would re-register Helm in your REAL global CLI configs at
      this sandbox's port. Run is disabled; do not paste them into a normal terminal.
    </p>
    <ToggleRow v-model="useEnvVar" label="Codex: use env var" />
    <p class="settings-form__hint">
      All commands use {{ shellName }} syntax. Run them in your terminal to register Helm as an MCP.
      The <code>${{ '{' }}HELM_MCP_TOKEN{{ '}' }}</code> placeholder is stored as-is and resolved per session at launch — do not substitute it by hand.
    </p>

    <div class="settings-list-item">
      <div class="settings-list-item__info">
        <span class="settings-list-item__name">Codex setup</span>
        <pre class="mcp-command-block">{{ codexSetup }}</pre>
        <div class="mcp-snippet-actions">
          <AppButton variant="secondary" size="sm" class="focusable" @click="copySnippet(codexSetup)">
            Copy
          </AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" :disabled="!!sandboxName" @click="onRunInShell(codexSetup)">
            {{ runLabel }}
          </AppButton>
        </div>
      </div>
    </div>

    <div class="settings-list-item">
      <div class="settings-list-item__info">
        <span class="settings-list-item__name">Claude Code setup</span>
        <pre class="mcp-command-block">{{ claudeSetup }}</pre>
        <div class="mcp-snippet-actions">
          <AppButton variant="secondary" size="sm" class="focusable" @click="copySnippet(claudeSetup)">
            Copy
          </AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" :disabled="!!sandboxName" @click="onRunInShell(claudeSetup)">
            {{ runLabel }}
          </AppButton>
        </div>
      </div>
    </div>

    <div class="settings-list-item">
      <div class="settings-list-item__info">
        <span class="settings-list-item__name">Copilot CLI setup</span>
        <pre class="mcp-command-block">{{ copilotSetup }}</pre>
        <div class="mcp-snippet-actions">
          <AppButton variant="secondary" size="sm" class="focusable" @click="copySnippet(copilotSetup)">
            Copy
          </AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" :disabled="!!sandboxName" @click="onRunInShell(copilotSetup)">
            {{ runLabel }}
          </AppButton>
        </div>
      </div>
    </div>

    <div class="settings-list-item">
      <div class="settings-list-item__info">
        <span class="settings-list-item__name">OpenCode setup ⚠️ experimental — not actively tested</span>
        <pre class="mcp-command-block">{{ opencodeSetup }}</pre>
        <div class="mcp-snippet-actions">
          <AppButton variant="secondary" size="sm" class="focusable" @click="copySnippet(opencodeSetup)">
            Copy
          </AppButton>
          <AppButton variant="secondary" size="sm" class="focusable" :disabled="!!sandboxName" @click="onRunInShell(opencodeSetup)">
            {{ runLabel }}
          </AppButton>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mcp-command-block {
  margin: 8px 0 0;
  padding: 10px 12px;
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono, "Cascadia Code", "Fira Code", monospace);
  font-size: var(--font-size-sm);
  line-height: 1.45;
}

.mcp-snippet-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
</style>
