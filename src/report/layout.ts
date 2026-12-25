/** Colours for a terminal, or plain text. */
export class Painter {
  readonly #color: boolean;
  constructor(color: boolean) {
    this.#color = color;
  }
  #paint(code: string, text: string): string {
    return this.#color && text ? `\u001b[${code}m${text}\u001b[0m` : text;
  }
  bad = (text: string) => this.#paint('31;1', text);
  good = (text: string) => this.#paint('32;1', text);
  warn = (text: string) => this.#paint('33', text);
  dim = (text: string) => this.#paint('2', text);
  bold = (text: string) => this.#paint('1', text);
}

const COLOR = /\u001b\[[\d;]*m/g;

const widthOf = (text: string) => text.replace(COLOR, '').length;

/**
 * Breaks a text into lines of at most `width` characters. `first` stands before the first line, and as many
 * spaces before the others. A colour that is open at a line break stays open, which terminals allow.
 */
export function wrap(text: string, width: number, first = ''): string[] {
  const indent = ' '.repeat(widthOf(first));
  const lines: string[] = [];
  let line = first;
  let isEmpty = true;
  for (const word of text.split(' ')) {
    if (!isEmpty && widthOf(line) + 1 + widthOf(word) > width) {
      lines.push(line);
      line = indent;
      isEmpty = true;
    }
    line += isEmpty ? word : ` ${word}`;
    isEmpty = false;
  }
  return [...lines, line];
}
