import { createEditor } from './editor.js';
import { element, showReport } from './story.js';

const OWN = 'own';
const DEFAULTS = {
  nodes: 3,
  zones: 3,
  cpu: '',
  memory: '',
  events: ['rollout', 'drain', 'node-failure', 'zone-failure', 'crash', 'scale-down'],
  budget: 2,
  failureBudget: 1,
  parallelDrains: 1,
  minReady: 1,
  placement: 'likely-first',
  nodesReturn: true,
  drainedNodes: 'return',
};
const LIMITS = { maxStates: 1_000_000, maxSeconds: 20 };
/** Typing pauses so long before a search begins, in milliseconds. */
const PAUSE = 150;
/** A search that takes longer is announced. */
const NOTICEABLE = 300;

const $ = (selector) => document.querySelector(selector);
const select = $('#example');
const form = $('#options');
const result = $('#result');
const claim = $('#claim');
const origin = $('#origin');
const share = $('#share');
const editor = createEditor($('.editor'), () => {
  leaveExample();
  searchSoon();
});
const examples = await (await fetch('examples.json')).json();

// ---- the options ----

function writeForm(options) {
  for (const field of form.elements) {
    if (field.name === 'events') field.checked = options.events.includes(field.value);
    else if (field.name) field.value = String(options[field.name]);
  }
}

function readForm() {
  const options = { ...DEFAULTS, events: [] };
  for (const field of form.elements) {
    const { name, value } = field;
    if (name === 'events') field.checked && options.events.push(value);
    else if (field.type === 'number')
      options[name] = field.validity.valid && value !== '' ? Number(value) : DEFAULTS[name];
    else if (name === 'nodesReturn') options[name] = value === 'true';
    else if (name) options[name] = value.trim();
  }
  return options;
}

const hasNodes = (yaml) => /^[ \t-]*"?kind"?:\s*"?Node"?,?\s*$/m.test(yaml);

function forSearch(yaml, { nodes, zones, cpu, memory, events, minReady, placement, ...model }) {
  return {
    ...(!hasNodes(yaml) && { nodes, zones, cpu: cpu || null, memory: memory || null }),
    placement,
    model: { ...model, events: new Set(events), defaultMinReady: minReady },
    ...LIMITS,
  };
}

const FLAGS = {
  nodes: 'nodes',
  zones: 'zones',
  cpu: 'cpu',
  memory: 'memory',
  budget: 'budget',
  failureBudget: 'failures',
  parallelDrains: 'drains',
  minReady: 'min',
};
const CLUSTER_FLAGS = new Set(['nodes', 'zones', 'cpu', 'memory']);

function writeCommand(command, yaml, options) {
  const parts = Object.entries(FLAGS)
    .filter(([name]) => options[name] !== DEFAULTS[name] && !(CLUSTER_FLAGS.has(name) && hasNodes(yaml)))
    .map(([name, flag]) => `--${flag} ${options[name]}`);
  if (String(options.events) !== String(DEFAULTS.events)) parts.push(`--allow ${options.events.join(',')}`);
  if (options.placement === 'any') parts.push('--any-placement');
  if (options.placement === 'likely') parts.push('--likely');
  if (!options.nodesReturn) parts.push('--nodes-stay-down');
  if (options.drainedNodes === 'stay') parts.push('--drained-nodes-stay-cordoned');
  if (options.drainedNodes === 'leave') parts.push('--drained-nodes-leave');
  return ['unlucky', command, 'manifests.yaml', ...parts].join(' ');
}

// ---- the search ----

let worker;
let isBusy = false;
let turn = 0;
let timer;

function ask(message) {
  if (isBusy) worker.terminate();
  if (isBusy || !worker) worker = new Worker(new URL('worker.js', import.meta.url), { type: 'module' });
  isBusy = true;
  return new Promise((resolve) => {
    const finish = (answer) => {
      isBusy = false;
      resolve(answer);
    };
    worker.onmessage = ({ data }) => finish(data);
    worker.onerror = (event) =>
      finish({ problem: 'bug', text: event.message ?? 'The search does not start in this browser.' });
    worker.postMessage(message);
  });
}

function searchSoon() {
  clearTimeout(timer);
  timer = setTimeout(search, PAUSE);
}

async function search() {
  const own = ++turn;
  const yaml = editor.text;
  $('#cluster').disabled = hasNodes(yaml);
  if (!yaml.trim())
    return show('Paste your manifests', [
      element('p', {}, 'Or drop the files anywhere on this page. They stay in your browser.'),
    ]);
  const options = readForm();
  const notice = setTimeout(() => result.classList.add('busy'), NOTICEABLE);
  const found = await ask({ yaml, options: forSearch(yaml, options) });
  clearTimeout(notice);
  if (own !== turn) return;
  if (found.problem) return showProblem(found);

  const { title, parts, showFixes, waitForFixes } = showReport(found, {
    onObject: showLine,
    onApply: applyFix,
    onDeeper: allowEvents,
  });
  show(title, [...parts, showCommands(yaml, options, found.report.findings.length > 0)], true);
  if (found.report.findings.length === 0) return;
  const waiting = setTimeout(waitForFixes, NOTICEABLE);
  const fixed = await ask({ yaml, options: { ...forSearch(yaml, options), fix: true } });
  clearTimeout(waiting);
  if (own === turn) showFixes(fixed.report?.fixes ?? []);
}

function show(title, parts, hasTitle = false) {
  result.classList.remove('busy');
  result.replaceChildren(
    ...(hasTitle ? parts : [element('div', { class: 'verdict' }, element('h2', {}, title), ...parts)]),
  );
  $('#status').textContent = title;
}

function showProblem({ problem, text }) {
  const line = Number(text.match(/(?:^manifests:|\bline )(\d+)/)?.[1]);
  if (line) editor.mark(new Map([[line, 'bad']]));
  const title = problem === 'input' ? 'The manifests cannot be read' : 'This did not work';
  const message = text.replace(/^manifests:(\d+)/, 'line $1').replace(/^manifests: ?/, '');
  show(title, [element('pre', { class: 'message' }, message)]);
}

function showCommands(yaml, options, isBroken) {
  return element(
    'div',
    { class: 'repeat' },
    element(
      'p',
      {},
      isBroken
        ? 'The same on the command line, and once more on a real control plane:'
        : 'The same on the command line:',
    ),
    element(
      'pre',
      {},
      [writeCommand('fix', yaml, options), ...(isBroken ? [writeCommand('replay', yaml, options)] : [])].join(
        '\n',
      ),
    ),
  );
}

function showLine(line) {
  editor.mark(new Map([[line, 'named']]));
  editor.show();
}

async function applyFix(patch) {
  const before = editor.text;
  const { yaml, text } = await ask({ yaml: before, patch });
  if (yaml === undefined) return showProblem({ problem: 'bug', text });
  leaveExample();
  editor.text = yaml;
  editor.mark(changedLines(before, yaml));
  editor.show();
  search();
}

function allowEvents(amount) {
  form.elements.budget.value = amount;
  search();
}

/** Lines of the new text that are not in the old one, by the longest common subsequence. */
function changedLines(before, after) {
  const old = before.split('\n');
  const now = after.split('\n');
  const common = Array.from({ length: old.length + 1 }, () => new Uint32Array(now.length + 1));
  for (let i = old.length - 1; i >= 0; i--) {
    for (let k = now.length - 1; k >= 0; k--) {
      common[i][k] =
        old[i] === now[k] ? common[i + 1][k + 1] + 1 : Math.max(common[i + 1][k], common[i][k + 1]);
    }
  }
  const changed = new Map();
  for (let i = 0, k = 0; k < now.length;) {
    if (i < old.length && old[i] === now[k]) (i++, k++);
    else if (i < old.length && common[i + 1][k] >= common[i][k + 1]) i++;
    else changed.set(++k, 'new');
  }
  return changed;
}

// ---- examples, files and links ----

function leaveExample() {
  if (select.value === OWN) return;
  select.value = OWN;
  claim.textContent = 'What takes your service down?';
  origin.replaceChildren();
  $('.editor').classList.add('own');
  history.replaceState(null, '', location.pathname);
}

function choose(id) {
  const example = examples.find((one) => one.id === id);
  if (!example) {
    leaveExample();
    return search();
  }
  const { title, source, yaml, options } = example;
  select.value = id;
  claim.textContent = title;
  origin.replaceChildren('This example comes from ', element('a', { href: source }, nameOf(source)), '.');
  $('.editor').classList.remove('own');
  history.replaceState(null, '', id === examples[0].id ? location.pathname : `#${id}`);
  editor.text = yaml;
  writeForm({ ...DEFAULTS, ...options });
  search();
}

function nameOf(source) {
  const { hostname, pathname } = new URL(source);
  const issue = pathname.match(/^\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)/);
  return issue ? `${issue[1]}#${issue[2]}` : hostname.replace(/^www\./, '');
}

async function open(files) {
  const texts = await Promise.all([...files].map((file) => file.text()));
  leaveExample();
  editor.text = texts.map((text) => (text.endsWith('\n') ? text : `${text}\n`)).join('---\n');
  search();
}

async function squeeze(text, Stream) {
  const stream = new Blob([text]).stream().pipeThrough(new Stream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function writeLink() {
  const bytes = await squeeze(JSON.stringify({ yaml: editor.text, options: readForm() }), CompressionStream);
  const letters = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
  return letters.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function readLink(letters) {
  const text = atob(letters.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = await squeeze(
    Uint8Array.from(text, (letter) => letter.charCodeAt(0)),
    DecompressionStream,
  );
  return JSON.parse(new TextDecoder().decode(bytes));
}

share.addEventListener('click', async () => {
  if (select.value === OWN) history.replaceState(null, '', `#s=${await writeLink()}`);
  const copied = navigator.clipboard.writeText(location.href).then(() => 'Copied');
  share.textContent = await copied.catch(() => 'See the address');
  setTimeout(() => (share.textContent = 'Copy link'), 1500);
});

const nameOfExample = (id) => id.replace(/^\d+-/, '').replaceAll('-', ' ');

select.replaceChildren(
  ...examples.map(({ id }) => element('option', { value: id }, `Example: ${nameOfExample(id)}`)),
  element('option', { value: OWN }, 'Your own manifests'),
);
select.addEventListener('change', () => choose(select.value));
form.addEventListener('input', searchSoon);
form.addEventListener('submit', (event) => event.preventDefault());
$('#files').addEventListener('change', (event) => event.target.files.length > 0 && open(event.target.files));

addEventListener('dragover', (event) => {
  event.preventDefault();
  document.body.classList.add('dropping');
});
addEventListener('dragleave', (event) => event.relatedTarget || document.body.classList.remove('dropping'));
addEventListener('drop', (event) => {
  event.preventDefault();
  document.body.classList.remove('dropping');
  if (event.dataTransfer.files.length > 0) open(event.dataTransfer.files);
});

async function start() {
  const link = location.hash.match(/^#s=(.+)/)?.[1];
  const shared = link && (await readLink(link).catch(() => null));
  if (!shared) return choose(examples.find(({ id }) => location.hash === `#${id}`)?.id ?? examples[0].id);
  const { hash } = location;
  leaveExample();
  history.replaceState(null, '', hash);
  editor.text = shared.yaml;
  writeForm({ ...DEFAULTS, ...shared.options });
  search();
}

addEventListener('hashchange', start);
await start();
