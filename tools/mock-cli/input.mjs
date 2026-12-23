// Turns raw terminal bytes into the events a TUI sees. A sequence may be split over reads, so an incomplete one is
// kept until the rest arrives; `flush` settles a lone Esc.

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const KEYS = new Map([
  ['\x1b[A', 'up'], ['\x1b[B', 'down'], ['\x1b[C', 'right'], ['\x1b[D', 'left'],
  ['\x1bOA', 'up'], ['\x1bOB', 'down'], ['\x1bOC', 'right'], ['\x1bOD', 'left'],
]);
const CONTROL = new Map([['\r', 'enter'], ['\x03', 'ctrl-c'], ['\x15', 'clear-line'], ['\x7f', 'backspace'], ['\b', 'backspace']]);

export class InputParser {
  #buffer = '';
  #paste = null;

  /** True while a paste has begun and its end has not arrived. */
  get pasting() { return this.#paste !== null; }

  feed(chunk) {
    this.#buffer += chunk;
    return this.#drain(false);
  }

  /** No more bytes are coming for now: a held Esc was the Esc key. A sequence already begun, or a paste, stays open. */
  flush() { return this.#drain(true); }

  #drain(final) {
    const events = [];
    const text = (value) => {
      const last = events[events.length - 1];
      if (last?.type === 'text') last.text += value;
      else events.push({ type: 'text', text: value });
    };
    while (this.#buffer) {
      if (this.#paste !== null) {
        const end = this.#buffer.indexOf(PASTE_END);
        if (end < 0) {
          // The end marker itself may be split: keep its possible beginning.
          const keep = partialSuffix(this.#buffer, PASTE_END);
          this.#paste += this.#buffer.slice(0, this.#buffer.length - keep);
          this.#buffer = this.#buffer.slice(this.#buffer.length - keep);
          break;
        }
        events.push({ type: 'paste', text: (this.#paste + this.#buffer.slice(0, end)).replace(/\r\n?/g, '\n') });
        this.#paste = null;
        this.#buffer = this.#buffer.slice(end + PASTE_END.length);
        continue;
      }
      if (this.#buffer.startsWith(PASTE_START)) {
        this.#paste = '';
        this.#buffer = this.#buffer.slice(PASTE_START.length);
        continue;
      }
      const first = this.#buffer[0];
      if (first === '\x1b') {
        const sequence = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Za-z])/.exec(this.#buffer)?.[0];
        if (sequence) {
          events.push(KEYS.has(sequence) ? { type: KEYS.get(sequence) } : { type: 'other', text: sequence });
          this.#buffer = this.#buffer.slice(sequence.length);
          continue;
        }
        if (!(final && this.#buffer === '\x1b') && /^\x1b(?:$|O$|\[[0-?]*[ -/]*$)/.test(this.#buffer)) break;
        events.push({ type: 'esc' });
        this.#buffer = this.#buffer.slice(1);
        continue;
      }
      if (CONTROL.has(first)) events.push({ type: CONTROL.get(first) });
      else text(first);
      this.#buffer = this.#buffer.slice(1);
    }
    return events;
  }
}

function partialSuffix(value, marker) {
  for (let length = Math.min(marker.length - 1, value.length); length > 0; length--) {
    if (value.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}
