// Screens of the mock CLI. Every screen names its SOURCE: a recording of the real CLI, or NOT_RECORDED.
// Never add a screen from memory: a guessed screen would make a test "prove" that Helm knows a prompt that no
// real CLI shows. Anything not recorded is a plain placeholder that says so.
// Recorded screens carry no user path, account or model details.

export const NOT_RECORDED = 'MOCK, not recorded';

const RESET = '\x1b[m';
const dim = (text) => `\x1b[2m${text}${RESET}`;
const blue = (text) => `\x1b[94m${text}${RESET}`;
const red = (text) => `\x1b[91m${text}${RESET}`;
const rule = (cols) => '─'.repeat(cols);

/** Option rows: the marked one carries the glyph, the others are indented to match. */
function optionRows(options, selected, marker) {
  return options.map((option, index) => index === selected ? blue(`${marker} ${option}`) : `  ${option}`);
}

/**
 * Menus. `options` are the labels, `initial` the one marked on the first paint, `escape` the one Esc stands for.
 * `accept` is the answer that lets the CLI go on.
 */
export const MENUS = {
  // Text: Claude Code 2.1.354 (UAT round 4). The recording lost the line breaks; the layout follows 2.1.346 below.
  'claude-trust-2.1.354': {
    source: 'recorded text, Claude Code 2.1.354',
    options: ['No, exit', 'Yes, I trust this folder'], initial: 0, escape: 0, accept: [1],
    render: ({ cols, cwd, selected }) => [
      rule(cols), ' Trust this folder?', '', ` ${cwd}`, '', ' Files here can run code without asking.', '',
      ` ${dim('Learn more')}`, '',
      ...optionRows(MENUS['claude-trust-2.1.354'].options, selected, '❯').map(row => ` ${row}`),
      '', ` ${dim('enter to confirm · esc to cancel')}`,
    ],
  },
  // Terminal bytes: Claude Code 2.1.346 (tests/fixtures/claude-folder-trust-capture.ts).
  'claude-trust-2.1.346': {
    source: 'recorded terminal output, Claude Code 2.1.346',
    options: ['No, exit', 'Yes, I trust this folder'], initial: 0, escape: 0, accept: [1],
    render: ({ cols, cwd, selected }) => [
      rule(cols), ' Accessing workspace:', '', ` ${cwd}`, '',
      ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source',
      " project, or work from your team). If not, take a moment to review what's in this folder first.", '',
      " Claude Code'll be able to read, edit, and execute files here.", '', ` ${dim('Security guide')}`, '',
      ...optionRows(MENUS['claude-trust-2.1.346'].options, selected, '❯').map(row => ` ${row}`),
      '', ` ${dim('enter to confirm · esc to cancel')}`,
    ],
  },
  // Text: Codex 0.178.0 (UAT round 4, P-3134). The line breaks were not recorded.
  'codex-trust-0.178.0': {
    source: 'recorded text, Codex 0.178.0',
    options: ['1. Trust and continue', '2. Back to Agent Command Center'], initial: 0, escape: 1, accept: [0],
    render: ({ selected }) => [
      ' Trust this folder?', '',
      ' Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code',
      ' automatically, even without a model request. Continue only if you trust these files. Your trust decision will be',
      ' saved.', '',
      ...optionRows(MENUS['codex-trust-0.178.0'].options, selected, '›').map(row => ` ${row}`),
      '', ` ${dim('enter continue · esc back · ctrl+c quit')}`,
    ],
  },
  // Text: Copilot CLI 1.0.97 (UAT round 4, P-3135). The frame is simplified.
  'copilot-permission-1.0.97': {
    source: 'recorded text, Copilot CLI 1.0.97',
    options: ['1. Yes', "2. Yes, and don't ask again for `mkdir` in this repo", '3. No, and tell Copilot what to do differently (Esc to stop)'],
    initial: 0, escape: 2, accept: [0, 1],
    render: ({ cwd, selected }) => {
      const { options } = MENUS['copilot-permission-1.0.97'];
      const labels = [options[0], `${options[1]} (${cwd})`, options[2]];
      return [' Do you want to run this command?', '', ...optionRows(labels, selected, '❯').map(row => ` ${row}`),
        '', ` ${dim('↑/↓ to navigate · enter to select · esc to cancel')}`];
    },
  },
  // Placeholders. Wording is ours on purpose, so no rule for a real CLI can match it by accident.
  'unknown-startup': {
    source: NOT_RECORDED,
    options: ['Go on', 'Leave'], initial: 0, escape: 1, accept: [0],
    render: ({ selected }) => [` ${NOT_RECORDED}: a start-up question Helm has no rule for`, '',
      ...optionRows(MENUS['unknown-startup'].options, selected, '>').map(row => ` ${row}`)],
  },
  'unrecorded-permission': {
    source: NOT_RECORDED,
    options: ['Allow', 'Refuse'], initial: 0, escape: 1, accept: [0],
    render: ({ selected }) => [` ${NOT_RECORDED}: a permission question in the middle of work`, '',
      ...optionRows(MENUS['unrecorded-permission'].options, selected, '>').map(row => ` ${row}`)],
  },
};

/** The trust screens each CLI can start with; the first is the default. */
export const TRUST_SCREENS = {
  claude: ['claude-trust-2.1.354', 'claude-trust-2.1.346', 'unknown-startup'],
  codex: ['codex-trust-0.178.0', 'unknown-startup'],
  copilot: [],
};

export const PERMISSION_SCREENS = {
  claude: 'unrecorded-permission', codex: 'unrecorded-permission', copilot: 'copilot-permission-1.0.97',
};

const singleLine = (text) => text.replace(/\s+/g, ' ').trim();

/**
 * The main screen. Claude's header, finished turn and input box are recorded (2.1.354 pictures, header bytes from
 * 2.1.346); its working state is not. Codex's and Copilot's main screens are not recorded at all.
 */
export function mainScreen({ as, cols, cwd, turns, working, draft, resumed }) {
  const history = turns.flatMap(turn => as === 'claude'
    ? [`❯ ${singleLine(turn.prompt)}`, '', `● ${turn.reply}`, '', dim(`✻ Churned for ${turn.seconds}s`), '']
    : [`> ${singleLine(turn.prompt)}`, turn.reply, '']);
  const placeholder = (what) => dim(`${NOT_RECORDED}: ${what}`);
  const composer = draft.split('\n');
  if (as === 'claude') {
    return [
      `${red(' ▐▛███▛█ ')}  Claude Code ${dim('(mock)')}`, red('▝▜█████▛▀'), `${red('  ▝▝ ▝▝  ')}  ${cwd}`, '',
      ...(resumed ? [placeholder('resumed conversation'), ''] : []),
      ...history,
      ...(working ? [`❯ ${singleLine(working)}`, placeholder('working'), ''] : []),
      rule(cols), `❯ ${composer[0]}`, ...composer.slice(1).map(line => `  ${line}`), rule(cols),
    ];
  }
  return [
    placeholder(`${as} main screen`), cwd, '',
    ...(resumed ? [placeholder('resumed conversation'), ''] : []),
    ...history,
    ...(working ? [`> ${singleLine(working)}`, placeholder('working'), ''] : []),
    `> ${composer[0]}`, ...composer.slice(1).map(line => `  ${line}`),
  ];
}
