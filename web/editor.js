// A small editor for YAML: a plain text field, with colours, line numbers and marks behind it.
const TOKENS = new RegExp(
  [
    '(?<comment>(?<=^|[ \\t])#[^\\n]*)',
    "(?<string>\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:''|[^'\\n])*')",
    '(?<separator>^---[^\\n]*)',
    '(?<key>(?<=^|[\\s{,])[A-Za-z_][\\w./-]*(?=:(?:\\s|$)))',
    '(?<value>(?<=[\\s\\[{:,])(?:true|false|null|\\d[\\w.%]*)(?=[\\s,\\]}]|$))',
  ].join('|'),
  'gm',
);

function paint(text) {
  const parts = [];
  let at = 0;
  for (const match of text.matchAll(TOKENS)) {
    const span = document.createElement('span');
    span.className = Object.keys(match.groups).find((name) => match.groups[name] !== undefined);
    span.textContent = match[0];
    parts.push(text.slice(at, match.index), span);
    at = match.index + match[0].length;
  }
  parts.push(text.slice(at), '\n');
  return parts;
}

export function createEditor(root, onChange) {
  const field = root.querySelector('textarea');
  const back = root.querySelector('.paint');
  const numbers = root.querySelector('.numbers');
  const scroll = root.querySelector('.scroll');
  let marks = new Map();

  function draw() {
    back.replaceChildren(...paint(field.value));
    drawNumbers();
  }

  function drawNumbers() {
    const lines = field.value.split('\n').length;
    numbers.replaceChildren(
      ...Array.from({ length: lines }, (_, index) => {
        const line = document.createElement('span');
        line.textContent = index + 1;
        if (marks.has(index + 1)) line.className = `mark ${marks.get(index + 1)}`;
        return line;
      }),
    );
  }

  /** Keeps what the browser knows for undo, which a change of `value` would throw away. */
  function insert(text) {
    if (!document.execCommand?.('insertText', false, text)) {
      field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
      field.dispatchEvent(new Event('input'));
    }
  }

  field.addEventListener('input', () => {
    marks = new Map();
    draw();
    onChange();
  });

  field.addEventListener('keydown', (event) => {
    // Tab indents. After Escape it moves the focus, as everywhere else.
    if (event.key === 'Escape') field.dataset.leaving = 'yes';
    else if (event.key !== 'Tab') delete field.dataset.leaving;
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    if (event.key === 'Tab' && !field.dataset.leaving) {
      event.preventDefault();
      insert('  ');
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const line = field.value.slice(0, field.selectionStart).split('\n').at(-1);
      insert(`\n${line.match(/^ */)[0]}${/:\s*$/.test(line) ? '  ' : ''}`);
    }
  });

  return {
    /** On a small screen the editor may be far away from what the visitor pressed. */
    show() {
      scroll.scrollIntoView({ block: 'nearest' });
    },
    get text() {
      return field.value;
    },
    set text(text) {
      field.value = text;
      marks = new Map();
      draw();
      scroll.scrollTo(0, 0);
    },
    /** Marks lines, as a map from line to a class name, and shows the first one. */
    mark(lines) {
      marks = lines;
      drawNumbers();
      const first = numbers.querySelector('.mark');
      if (!first) return;
      const box = scroll.getBoundingClientRect();
      const at = first.getBoundingClientRect();
      if (at.top < box.top || at.bottom > box.bottom)
        scroll.scrollBy({ top: at.top - box.top - box.height / 3 });
    },
  };
}
