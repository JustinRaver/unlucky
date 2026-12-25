// Shows what the search found. Time runs downwards, each node is a column, each pod a small shape.
const SVG = 'http://www.w3.org/2000/svg';
const COLOURS = 5;
/** A wider cluster shows only the nodes that have a part in the story. */
const MOST_NODES = 8;
const MOST_EVENTS = 4;

export function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (value === true) node.setAttribute(name, '');
    else if (value !== false && value != null) node.setAttribute(name, value);
  }
  node.append(...children.flat(2).filter((child) => child != null && child !== false));
  return node;
}

const count = (value) => value.toLocaleString('en');

/** A sentence begins with a capital letter, but the name of a node or a workload stays as it is. */
function sentence(text, names) {
  const [first] = text.split(' ', 1);
  return names.has(first) ? text : text[0].toUpperCase() + text.slice(1);
}

/** Long names may break after the slash. */
const breakable = (name) => {
  const [kind, rest] = name.split('/');
  return [`${kind}/`, document.createElement('wbr'), rest];
};

// ---- pods ----

const POD_WORDS = {
  ready: 'ready',
  starting: 'starts',
  stopping: 'stops',
  lost: 'on a dead node',
  waiting: 'waits for a node',
};

function podShape({ state, version, label }, colour) {
  const shape = document.createElementNS(SVG, 'svg');
  shape.setAttribute('class', `pod ${state} colour-${colour}`);
  shape.setAttribute('viewBox', '0 0 16 16');
  shape.setAttribute('aria-hidden', 'true');
  const add = (tag, attributes, text = '') => {
    const part = shape.appendChild(document.createElementNS(SVG, tag));
    for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
    part.textContent = text;
  };
  add('rect', { x: 1.25, y: 1.25, width: 13.5, height: 13.5, rx: version > 1 ? 6.75 : 3 });
  if (state === 'lost') add('path', { d: 'M5 5l6 6M11 5l-6 6' });
  else if (state === 'stopping') add('path', { d: 'M5 8h6' });
  else if (label) add('text', { x: 8, y: 11.4 }, label);
  return shape;
}

const isNumbered = ({ name, workload }) => name !== workload;
const labelOf = (pod) => (isNumbered(pod) ? pod.name.slice(pod.workload.length + 1) : '');

function describePods(pods) {
  return pods
    .map(
      ({ name, state, version }) =>
        `${name}${version > 1 ? `, version ${version}` : ''}: ${POD_WORDS[state]}`,
    )
    .join('; ');
}

// ---- the table ----

const NODE_WORDS = { up: 'back', cordoned: 'cordon', draining: 'drain', down: 'down', gone: 'gone' };
/** A longer name does not fit into its column. */
const LONG_NAME = 8;

/** Names of nodes differ in a small part, which is all that a narrow column can show. */
function shortenNames(nodes) {
  const names = nodes.map(({ name }) => name);
  if (names.length < 2) return names.map((name) => ({ name, before: '', own: name }));
  const [first, last] = [names.toSorted()[0], names.toSorted().at(-1)];
  let start = 0;
  while (start < first.length && first[start] === last[start]) start++;
  start = first.slice(0, start).search(/[^-.]*$/);
  let end = 0;
  const shortest = Math.min(...names.map((name) => name.length)) - start;
  while (end < shortest && names.every((name) => name.at(-1 - end) === first.at(-1 - end))) end++;
  const tail = first.slice(first.length - end).search(/[-.]/);
  end = tail < 0 ? 0 : end - tail;
  return names.map((name) => ({
    name,
    before: name.slice(0, start),
    own: name.slice(start, name.length - end) || name,
  }));
}

function nodeName({ name, before, own }) {
  if (name.length > LONG_NAME) return element('span', { title: name }, own);
  return [before && element('span', { class: 'common' }, before), name.slice(before.length)];
}

function columnsOf(pictures) {
  const { nodes } = pictures[0];
  const hasPart = (index) =>
    pictures.some(
      ({ nodes, pods }) => nodes[index].state !== 'up' || pods.some(({ node }) => node === index),
    );
  const all = nodes.map((_, index) => index);
  const shown = nodes.length > MOST_NODES ? all.filter(hasPart) : all;
  const zones = [...new Set(shown.map((index) => nodes[index].zone))];
  return {
    hidden: nodes.length - shown.length,
    zones: zones.map((zone) => ({ zone, nodes: shown.filter((index) => nodes[index].zone === zone) })),
  };
}

function nodeCell(picture, before, index, isFirst, colourOf) {
  const { state, name } = picture.nodes[index];
  const pods = picture.pods.filter(({ node }) => node === index);
  const isNews = state !== (before?.nodes[index].state ?? 'up');
  return element(
    'div',
    { role: 'cell', class: `node ${state}${isFirst ? ' first' : ''}` },
    element(
      'span',
      { class: 'unseen' },
      `${name}${state === 'up' ? '' : ` is ${state}`}. ${describePods(pods)}`,
    ),
    isNews && element('span', { class: 'state', 'aria-hidden': 'true' }, NODE_WORDS[state]),
    element(
      'span',
      { class: 'pods' },
      pods.map((pod) => podShape({ ...pod, label: labelOf(pod) }, colourOf(pod.workload))),
    ),
  );
}

function readyCell({ services }, leastOf) {
  return element(
    'div',
    { role: 'cell', class: 'ready-pods' },
    services.map(({ service, ready, wanted }) =>
      element(
        'span',
        { class: ready < leastOf(service) ? 'too-few' : '' },
        services.length > 1 && element('i', {}, `${service} `),
        `${ready}/${wanted}`,
      ),
    ),
  );
}

const ENDS = {
  outage: ({ title, ready }) =>
    `${title} has ${ready === 0 ? 'no ready pod' : `only ${ready} ready ${ready === 1 ? 'pod' : 'pods'}`}.`,
  'stuck-drain': () => 'From here on, the drain waits for ever.',
  'stuck-rollout': () => 'From here on, the rollout is stuck.',
  'stuck-workload': ({ title }) => `From here on, ${title} stays without the pods that it wants.`,
};

function storyTable(finding, pictures, { leastOf, withLinks }) {
  const { zones, hidden } = columnsOf(pictures);
  const nodes = zones.flatMap((zone) => zone.nodes);
  const shortNames = shortenNames(pictures[0].nodes);
  const firsts = new Set(zones.map((zone) => zone.nodes[0]));
  const workloads = [...new Set(pictures.flatMap(({ pods }) => pods.map(({ workload }) => workload)))];
  const colourOf = (workload) => (workloads.indexOf(workload) % COLOURS) + 1;
  const hasWaiting = pictures.some(({ pods }) => pods.some(({ node }) => node === null));
  const row = (kind, what, picture, before) =>
    element(
      'div',
      { role: 'row', class: kind },
      element('div', { role: 'cell', class: 'what' }, what),
      nodes.map((index) => nodeCell(picture, before, index, firsts.has(index), colourOf)),
      hasWaiting && waitingCell(picture, colourOf),
      readyCell(picture, leastOf),
    );

  const names = new Set([
    ...workloads,
    ...pictures.flatMap(({ nodes, pods }) => [...nodes, ...pods].map(({ name }) => name)),
  ]);
  let events = 0;
  const rows = pictures.map((picture, index) => {
    if (index === 0) return row('start', 'At the start', picture);
    const step = finding.trace.steps[index - 1];
    const text = withLinks(sentence(step.text, names));
    if (!step.event) return row('follows', text, picture, pictures[index - 1]);
    return row(
      'event',
      [element('b', {}, ++events), element('span', {}, text)],
      picture,
      pictures[index - 1],
    );
  });
  const end = ENDS[finding.kind]?.(finding);
  const table = element(
    'div',
    {
      role: 'table',
      class: nodes.length + hasWaiting > 5 ? 'table many' : 'table',
      'aria-label': 'What happens, step by step',
      style: `--nodes: ${nodes.length + hasWaiting}`,
    },
    zones.some(({ zone }) => zone) &&
      element(
        'div',
        { role: 'row', class: 'zones', 'aria-hidden': 'true' },
        element('div', { class: 'what' }),
        zones.map((zone) =>
          element('div', { style: `grid-column: span ${zone.nodes.length}` }, zone.zone ?? ''),
        ),
      ),
    element(
      'div',
      { role: 'row', class: 'names' },
      element(
        'div',
        { role: 'columnheader', class: 'what' },
        element('span', { class: 'unseen' }, 'What happens'),
      ),
      nodes.map((index) =>
        element(
          'div',
          { role: 'columnheader', class: firsts.has(index) ? 'first' : '' },
          nodeName(shortNames[index]),
        ),
      ),
      hasWaiting && element('div', { role: 'columnheader', class: 'first' }, 'no node'),
      element('div', { role: 'columnheader', class: 'ready-pods' }, 'ready'),
    ),
    rows,
    end && element('div', { role: 'row', class: 'end' }, element('div', { role: 'cell' }, end)),
  );
  return [table, legend(pictures, workloads, colourOf, hidden)];
}

function waitingCell({ pods }, colourOf) {
  const waiting = pods.filter(({ node }) => node === null);
  return element(
    'div',
    { role: 'cell', class: 'node none first' },
    element('span', { class: 'unseen' }, describePods(waiting)),
    element(
      'span',
      { class: 'pods' },
      waiting.map((pod) => podShape({ ...pod, label: labelOf(pod) }, colourOf(pod.workload))),
    ),
  );
}

function legend(pictures, workloads, colourOf, hidden) {
  const pods = pictures.flatMap(({ pods }) => pods);
  const states = Object.keys(POD_WORDS).filter((state) => pods.some((pod) => pod.state === state));
  const entry = (pod, colour, text) => element('li', {}, podShape(pod, colour), text);
  return element(
    'ul',
    { class: 'legend', 'aria-hidden': 'true' },
    workloads.length > 1 &&
      workloads.map((name) => entry({ state: 'ready', version: 1 }, colourOf(name), name)),
    states.map((state) => entry({ state, version: 1 }, 0, POD_WORDS[state])),
    pods.some(({ version }) => version > 1) && entry({ state: 'ready', version: 2 }, 0, 'new version'),
    hidden > 0 && element('li', {}, `${hidden} more nodes have no part in this`),
  );
}

// ---- findings and fixes ----

/** Keeps a comma or a full stop beside the name before it. */
const NO_BREAK = '\u2060';

const nameList = (names, withLinks) =>
  element(
    'ul',
    { class: 'all-names' },
    names.map((name) => element('li', {}, withLinks(name))),
  );

/** Services with a single pod share one story: the first of them stands for all. */
function groupFindings(findings) {
  const alone = findings.filter(({ onePod }) => onePod);
  const isGroup = alone.length > 1;
  return findings
    .filter((finding) => !isGroup || !finding.onePod || finding === alone[0])
    .map((finding) => ({ finding, others: isGroup && finding === alone[0] ? alone.slice(1) : [] }));
}

/** Objects by kind and name. Two of the same name in two namespaces have no line of their own here. */
function findLines(objects) {
  const lines = new Map();
  for (const { kind, name, line } of objects)
    lines.set(`${kind}/${name}`, lines.has(`${kind}/${name}`) ? undefined : line);
  return lines;
}

/** `onObject` gets the line of an object that a sentence names, `onApply` a patch, `onDeeper` a number of events. */
export function showReport(
  { report, headlines, pictures, objects, notes, unfinished },
  { onObject, onApply, onDeeper },
) {
  const { findings, verdict, covered, checked } = report;
  const lineOf = findLines(objects);
  const leastOf = (service) =>
    checked.find(({ namespace, name }) => name === service || `${namespace}/${name}` === service)?.minReady ??
    1;

  function withLinks(text) {
    return text.split(/((?:[A-Z][A-Za-z]+)\/[\w.-]*\w)/).map((part, index) => {
      const line = index % 2 ? lineOf.get(part) : undefined;
      if (line) {
        const onclick = () => onObject(line);
        return element('button', { type: 'button', class: 'name', onclick }, breakable(part));
      }
      return part.replace(/^(?=[:,.;)])/, NO_BREAK);
    });
  }

  function titleOf({ finding, others }) {
    if (others.length === 0) return headlines[findings.indexOf(finding)];
    const all = [finding, ...others];
    const services = all.filter(({ object }) => object.kind === 'Service').length;
    const amounts = [
      [services, 'service'],
      [all.length - services, 'workload'],
    ];
    const names = amounts
      .filter(([amount]) => amount > 0)
      .map(([amount, noun]) => `${amount} ${noun}${amount === 1 ? '' : 's'}`);
    return `${names.join(' and ')} have only one pod. One node failure or one drain takes each of them down.`;
  }

  function tell({ finding, others }) {
    const { trace, why, unlikely, likely } = finding;
    const parts = [];
    if (others.length > 0) {
      parts.push(
        nameList(
          [finding, ...others].map(({ title }) => title),
          withLinks,
        ),
      );
      parts.push(element('p', { class: 'example' }, `For example ${finding.title}:`));
    }
    if (unlikely) parts.push(element('p', {}, `Unlikely: ${unlikely}.`));
    if (trace.steps.length > 0)
      parts.push(...storyTable(finding, pictures[findings.indexOf(finding)], { leastOf, withLinks }));
    if (why.length > 0)
      parts.push(
        element(
          'ul',
          { class: 'why' },
          why.map((text) => element('li', {}, withLinks(text))),
        ),
      );
    if (trace.unlikelyPlacement && !unlikely) {
      const events = likely?.steps.filter(({ event }) => event).length;
      const more = likely
        ? `With the nodes that it prefers it takes ${events} events.`
        : 'With the nodes that it prefers no way was found.';
      parts.push(
        element(
          'p',
          { class: 'soft' },
          `The scheduler is free to place pods like this, but its default scoring prefers other nodes. ${more}`,
        ),
      );
    }
    if (!trace.confirmed) {
      parts.push(
        element(
          'p',
          { class: 'soft' },
          'The search found this on a simplified cluster and ran out of states before it could repeat it on the full one.',
        ),
      );
    }
    return parts;
  }

  /** The stories of the others are drawn when somebody wants to see them. */
  function fold(group) {
    const details = element('details', { class: 'finding' }, element('summary', {}, titleOf(group)));
    details.addEventListener(
      'toggle',
      () => details.childElementCount === 1 && details.append(...tell(group)),
    );
    return details;
  }

  const fixes = element('div', { class: 'fixes' });
  const isBroken = verdict === 'broken';
  const groups = groupFindings(findings);
  const isFinished = verdict === 'holds';
  const title = isBroken
    ? titleOf(groups[0])
    : `No unlucky day found${isFinished ? '' : ', but the search is not finished'}`;
  const deeper = report.bounds.budget + 1;
  const parts = [
    element('div', { class: 'verdict' }, element('h2', {}, title), !isBroken && element('p', {}, covered)),
    isFinished &&
      deeper <= MOST_EVENTS &&
      element('button', { type: 'button', onclick: () => onDeeper(deeper) }, `Allow ${deeper} events`),
    ...(isBroken ? tell(groups[0]) : []),
    fixes,
    ...groups.slice(isBroken ? 1 : 0).map(fold),
    unfinished.length > 0 &&
      element(
        'div',
        { class: 'soft' },
        element('p', {}, 'Not searched to the end:'),
        element(
          'ul',
          {},
          unfinished.map((text) => element('li', {}, text)),
        ),
      ),
    isBroken && element('p', { class: 'soft' }, covered),
    notes.length > 0 &&
      element(
        'details',
        { class: 'soft' },
        element('summary', {}, 'What the result does not cover'),
        notes.map((text) => element('p', {}, text)),
      ),
  ];
  return {
    title,
    parts: parts.filter(Boolean),
    showFixes(found) {
      const kinds = groupFixes(found);
      fixes.replaceChildren(...kinds.map((group) => showFix(group, kinds.length > 1, withLinks, onApply)));
    },
    waitForFixes: () =>
      fixes.replaceChildren(
        element('p', { class: 'soft' }, 'Looking for the smallest change that prevents it …'),
      ),
  };
}

const ownPart = (change) => change.replace(/^[A-Z][A-Za-z]+\/\S+: /, '');

/** The same change for several workloads is one fix to read. Fixes with steps by hand stay alone: the steps carry names. */
function groupFixes(found) {
  const groups = Map.groupBy(found, (fix) =>
    fix.steps.length + fix.needs.length > 0
      ? fix
      : JSON.stringify([fix.changes?.map(ownPart), fix.onlyLikely, fix.complete, fix.rollouts.length > 0]),
  );
  return [...groups.values()];
}

function showFix(group, isOneOfMany, withLinks, onApply) {
  const [{ needs, changes, steps, rollouts, onlyLikely, complete }] = group;
  const names =
    group.length > 3 ? `${group.length} workloads` : group.flatMap(({ workloads }) => workloads).join(', ');
  const section = (title, ...parts) =>
    element('section', { class: 'fix' }, element('h3', {}, title), ...parts);
  const everyName =
    group.length > 1 &&
    nameList(
      group.flatMap(({ workloads }) => workloads),
      withLinks,
    );
  if (changes === null) {
    const reason = complete
      ? 'None of the changes that unlucky knows prevents this, and no three of them together.'
      : 'The search for one came to its limit.';
    return section(`No fix found${isOneOfMany ? ` for ${names}` : ''}`, element('p', {}, reason), everyName);
  }
  const states = group.reduce((sum, fix) => sum + fix.states, 0);
  const proof = onlyLikely
    ? 'With it, the search finds only ways that need a placement which the scheduler avoids'
    : `With it, the same search finds no way in ${count(states)} states`;
  const condition =
    needs.length > 0 ? `, once ${needs.join(', ')} ${needs.length === 1 ? 'is' : 'are'} fixed, too` : '';
  const restarted = group.length > 1 ? 'each of them' : rollouts.join(', ');
  const rollout = rollouts.length > 0 ? ` It starts a rollout of ${restarted}, which was searched, too.` : '';
  const patches = group.map(({ patch }) => patch).filter(Boolean);
  return section(
    isOneOfMany ? `A change that prevents it for ${names}` : 'The smallest change that prevents it',
    element(
      'ul',
      {},
      changes.map((change) => element('li', {}, withLinks(group.length > 1 ? ownPart(change) : change))),
    ),
    everyName,
    element('p', {}, `${proof}${condition}.${rollout}`),
    steps.length > 0 && element('p', {}, 'By hand, in this order:'),
    steps.length > 0 &&
      element(
        'ol',
        {},
        steps.map((step) => element('li', {}, step)),
      ),
    patches.length > 0 &&
      element(
        'button',
        { type: 'button', class: 'primary', onclick: () => onApply(patches.join('---\n')) },
        'Change the manifests',
      ),
  );
}
