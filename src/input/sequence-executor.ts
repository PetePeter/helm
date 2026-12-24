import { parseSequence, type SequenceAction } from './sequence-parser.js';

export type SequenceWrite = (sessionId: string, data: string) => void | Promise<void>;
export type SequenceDeliverText = (sessionId: string, text: string) => Promise<void>;
export type SequenceSubmit = (sessionId: string, kind: 'explicit' | 'implied') => void | Promise<void>;

export interface ExecuteSequenceOptions {
  sessionId: string;
  input: string;
  write: SequenceWrite;
  deliverText: SequenceDeliverText;
  submit?: SequenceSubmit;
  impliedSubmit?: boolean;
  isCancelled?: () => boolean;
  /** Pause before every submit, for a CLI that is still taking the text in. */
  settle?: () => Promise<void>;
  /**
   * Whether a permission or choice prompt is open. Pass it when the keys may go to one: a sequence of keys
   * only then gets no implied Enter, which the prompt would take as its answer.
   */
  isPromptOpen?: () => Promise<boolean>;
}

export const KEY_TO_PTY_ESCAPE: Record<string, string> = {
  Enter: '\r', Tab: '\t', Esc: '\x1b', Escape: '\x1b', Space: ' ', Backspace: '\x7f', Delete: '\x1b[3~',
  Up: '\x1b[A', Down: '\x1b[B', Right: '\x1b[C', Left: '\x1b[D', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~', Insert: '\x1b[2~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS', F5: '\x1b[15~', F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~', F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
};

export function keyToPtySequence(key: string): string | null {
  const entry = Object.entries(KEY_TO_PTY_ESCAPE).find(([name]) => name.toLowerCase() === key.toLowerCase());
  return entry?.[1] ?? null;
}

export function comboToPtySequence(keys: string[]): string | null {
  if (keys.length === 2 && keys[0].toLowerCase() === 'ctrl') {
    const key = keys[1].toUpperCase();
    if (key.length === 1 && key >= 'A' && key <= 'Z') return String.fromCharCode(key.charCodeAt(0) - 64);
    if (key === '[') return '\x1b';
  }
  return null;
}

export function actionToPtyData(action: SequenceAction): string | null {
  switch (action.type) {
    case 'text': return action.value;
    case 'key': return keyToPtySequence(action.key);
    case 'combo': return comboToPtySequence(action.keys);
    case 'wait': case 'modDown': case 'modUp': case 'noSubmit': return null;
  }
}

const isSubmitKey = (action: SequenceAction): boolean => action.type === 'key' && (action.key === 'Enter' || action.key === 'Send');

export async function executeSequenceString(options: ExecuteSequenceOptions): Promise<void> {
  const { sessionId, input, write, deliverText, isCancelled } = options;
  const submit = options.submit ?? ((sid: string) => write(sid, '\r'));
  const impliedSubmit = options.impliedSubmit ?? true;
  const actions = parseSequence(input);
  let bufferedText = '';
  let sawAction = false;
  let submitted = false;
  let suppressImpliedSubmit = false;
  const impliesSubmit = impliedSubmit && !actions.some(action => action.type === 'noSubmit' || isSubmitKey(action));
  const isPromptOpen = impliesSubmit && actions.every(action => action.type !== 'text') ? options.isPromptOpen : undefined;
  /** Looked at before each key too: the keys may close the prompt they were meant for. */
  const lookForPrompt = async () => {
    if (!suppressImpliedSubmit && await isPromptOpen?.()) suppressImpliedSubmit = true;
  };

  const flush = async () => {
    if (!bufferedText) return;
    const text = bufferedText;
    bufferedText = '';
    await deliverText(sessionId, text);
  };

  const doSubmit = async (kind: 'explicit' | 'implied') => {
    await flush();
    await options.settle?.();
    if (kind === 'implied') {
      await lookForPrompt();
      if (suppressImpliedSubmit) return;
    }
    await submit(sessionId, kind);
    submitted = true;
  };

  for (const action of actions) {
    if (isCancelled?.()) break;
    sawAction = true;

    if (action.type === 'text') {
      bufferedText += action.value;
      continue;
    }

    if (action.type === 'noSubmit') {
      suppressImpliedSubmit = true;
      continue;
    }

    if (isSubmitKey(action)) {
      await doSubmit('explicit');
      continue;
    }

    if (action.type === 'wait') {
      await flush();
      await new Promise(resolve => setTimeout(resolve, action.ms));
      continue;
    }

    await flush();
    const data = actionToPtyData(action);
    if (data === null) continue;
    await lookForPrompt();
    await write(sessionId, data);
  }

  await flush();

  if (impliedSubmit && sawAction && !submitted && !suppressImpliedSubmit && !isCancelled?.()) {
    await doSubmit('implied');
  }
}
