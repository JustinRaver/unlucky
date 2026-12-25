import type { Fix } from '../fix/search.ts';
import { Painter, wrap } from './layout.ts';
import { renderNotes, renderUnfinished, shorten } from './notes.ts';
import type { Finding, FindingKind, Report, StoryStep, StoryTrace } from './types.ts';
import { count, listOf } from './words.ts';

export interface TextOptions {
  color: boolean;
  /** Print every step of the controllers, too. */
  verbose: boolean;
  /** Tell the story of every finding, also of the plain, the unlikely and the known ones. */
  all: boolean;
  /** Columns of the terminal. */
  width?: number;
}

/** Follow-up steps that a reader needs to understand the story; the others are counted. */
const TELLING = new Set([
  'evict',
  'taint-eviction',
  'preempt',
  'node-detected',
  'node-back',
  'drain-done',
  'autoscaler-restores',
  'revert',
]);

/** Keeps `2/2 → 1/2` on one line; the output has ordinary spaces. */
const NO_BREAK = '\u00a0';
const LABEL_WIDTH = 5;
const DEFAULT_WIDTH = 80;
/** Longer lines are hard to read. */
const MOST_WIDTH = 110;

export function renderText(report: Report, options: TextOptions): string {
  return `${new TextReport(report, options).render().replaceAll(NO_BREAK, ' ')}\n`;
}

function beginsWithChange({ steps }: StoryTrace): boolean {
  return steps[0]?.step === 'apply';
}

/** One sentence that stands for the finding, without its reasons. */
export function headline(finding: Finding): string {
  const { title: name, ready, minReady, events, node, trace } = finding;
  const takes = beginsWithChange(trace)
    ? events === 0
      ? 'The change alone is enough.'
      : `After the change it takes ${count(events, 'ordinary event')}.`
    : events === 0
      ? 'It needs no event for this.'
      : `It takes ${count(events, 'ordinary event')}.`;
  switch (finding.kind) {
    case 'outage':
      return `${name} can have ${count(ready!, 'ready pod')}${minReady! > 1 ? ` (the minimum is ${minReady})` : ''}. ${takes}`;
    case 'stuck-drain':
      return `A drain${node ? ` of ${node}` : ''} can wait for ever on ${name}. ${takes}`;
    case 'stuck-rollout':
      return `A rollout of ${name} can stay stuck for ever. ${takes}`;
    case 'stuck-workload':
      return `${name} can stay without its wanted pods for ever. ${takes}`;
    case 'cannot-start':
      return `${name} cannot start on this cluster. ${takes}`;
  }
}

const KINDS: Record<FindingKind, string> = {
  'stuck-drain': 'stuck drain',
  'stuck-rollout': 'stuck rollout',
  'stuck-workload': 'stuck workload',
  'cannot-start': 'workload that cannot start',
  outage: 'outage',
};

class TextReport {
  readonly #report: Report;
  readonly #options: TextOptions;
  readonly #paint: Painter;
  readonly #width: number;

  constructor(report: Report, options: TextOptions) {
    this.#report = report;
    this.#options = options;
    this.#paint = new Painter(options.color);
    this.#width = Math.max(40, Math.min(options.width ?? DEFAULT_WIDTH, MOST_WIDTH));
  }

  render(): string {
    const { findings, fixes = [], unfinished, covered } = this.#report;
    const { all } = this.#options;
    const known = findings.filter((finding) => finding.known);
    const fresh = findings.filter((finding) => !finding.known);
    const unlikely = fresh.filter((finding) => finding.unlikely !== null);
    const likely = fresh.filter((finding) => finding.unlikely === null);
    const plain = all ? [] : likely.filter(({ onePod }) => onePod);
    const parts = [
      this.#opening(likely, unlikely, known),
      ...groupByStory(likely.filter((finding) => !plain.includes(finding))).map((group) =>
        this.#finding(group),
      ),
      ...(plain.length > 0 ? [this.#onePods(plain)] : []),
      ...groupByStory(unlikely).map((group, index) => this.#unlikely(group, all || index === 0)),
      ...(all ? groupByStory(known).map((group) => this.#finding(group)) : []),
      ...fixes.map((fix) => this.#fix(fix)),
    ];
    if (unfinished.length > 0) parts.push(this.#unfinished());
    parts.push(this.#dim(covered));
    const notes = renderNotes(this.#report, all);
    if (notes.length > 0) {
      parts.push(notes.map(({ text, indent }) => this.#dim(text, ' '.repeat(indent))).join('\n'));
    }
    return parts.join('\n\n');
  }

  #opening(likely: Finding[], unlikely: Finding[], known: Finding[]): string {
    const { verdict } = this.#report;
    const lines = wrap(describeChecked(this.#report, this.#options.all), this.#width);
    const amounts = countKinds(likely);
    if (unlikely.length > 0) amounts.push(`${unlikely.length} unlikely`);
    if (known.length > 0) amounts.push(`${known.length} known from the baseline`);
    const found = amounts.length > 0 ? `Found ${listOf(amounts)}.` : '';
    if (verdict === 'broken') {
      lines.push(...wrap(this.#paint.bold(found), this.#width));
    } else if (verdict === 'holds') {
      const text = `${this.#paint.good('✓')} ${this.#paint.bold('No unlucky day found.')}`;
      lines.push(...wrap(found ? `${text} ${found}` : text, this.#width));
    } else {
      const text = `${this.#paint.warn('?')} ${this.#paint.bold('Not finished.')} The search found nothing, but it did not get to its end.`;
      lines.push(...wrap(found ? `${text} ${found}` : text, this.#width));
    }
    if (this.#report.findings.some(({ trace }) => trace.steps.some(({ effects }) => effects.length > 0))) {
      lines.push(this.#dim('"2/2 → 1/2" means: ready pods / wanted pods, before and after the step.'));
    }
    return lines.join('\n');
  }

  #dim(text: string, first = ''): string {
    return wrap(text, this.#width, first).map(this.#paint.dim).join('\n');
  }

  /** Several findings with the same story get one story. */
  #finding(group: Finding[], mark = this.#paint.bad('✗')): string {
    return [...this.#titles(group, mark), ...this.#body(group[0]!)].join('\n');
  }

  #titles(group: Finding[], mark: string): string[] {
    return group.flatMap((finding) => [
      ...wrap(headline(finding), this.#width, `${mark} `).map(this.#paint.bold),
      ...(finding.object.source ? [this.#paint.dim(`  ${placeOf(finding)}`)] : []),
    ]);
  }

  #body(finding: Finding): string[] {
    const lines: string[] = [];
    if (finding.trace.steps.length > 0) lines.push('', ...this.#trace(finding.trace));
    if (finding.why.length > 0) {
      lines.push('', `  ${this.#paint.bold('Why')}`);
      for (const text of finding.why) lines.push(...wrap(text, this.#width, '    '));
    }
    if (finding.trace.unlikelyPlacement && finding.unlikely === null) {
      const events = finding.likely?.steps.filter(({ event, step }) => event && step !== 'apply').length ?? 0;
      const more = finding.likely
        ? `With the nodes that it prefers it takes ${count(events, 'event')}:`
        : 'No way was found with only the nodes that it prefers.';
      const text =
        'The scheduler is free to place pods like this, but its default scoring prefers other nodes.';
      lines.push('', ...wrap(`${text} ${more}`, this.#width, '  '));
      if (finding.likely) lines.push('', ...this.#trace(finding.likely));
    }
    if (!finding.trace.confirmed) {
      const text =
        'The search found this on a simplified cluster and ran out of states before it could repeat it on the full one.';
      lines.push('', ...wrap(text, this.#width, '  '));
    }
    return lines;
  }

  #onePods(findings: Finding[]): string {
    const hits = describeHits(this.#report.bounds.events);
    const names = findings.map(({ title }) => nameIn(title));
    const title = `One pod only, so one ${hits} takes it down: ${names.join(', ')}`;
    const lines = wrap(title, this.#width, `${this.#paint.bad('✗')} `).map(this.#paint.bold);
    const [example] = findings;
    lines.push(...wrap(`For example ${nameIn(example!.title)}:`, this.#width, '  '));
    lines.push('', ...this.#trace(example!.trace));
    if (findings.length > 1) lines.push('', this.#dim('--all prints each of them.', '  '));
    return lines.join('\n');
  }

  #unlikely(group: Finding[], withStory: boolean): string {
    const lines = this.#titles(group, this.#paint.warn('~'));
    lines.push(...wrap(`Unlikely: ${group[0]!.unlikely}.`, this.#width, '  '));
    if (withStory) lines.push(...this.#body(group[0]!));
    else lines.push(this.#dim('--all prints its story.', '  '));
    return lines.join('\n');
  }

  #trace(trace: StoryTrace): string[] {
    const space = ' '.repeat(LABEL_WIDTH);
    const line = (label: string, text: string) => wrap(text, this.#width, `    ${label}  `);
    const lines = line('start'.padEnd(LABEL_WIDTH), startText(trace));
    let event = 0;
    let hidden = 0;
    const flush = () => {
      const text = `… ${count(hidden, 'more step')} of the controllers`;
      if (hidden > 0) lines.push(...line(space, text).map(this.#paint.dim));
      hidden = 0;
    };
    for (const step of trace.steps) {
      const isShown =
        this.#options.verbose || step.event || step.effects.length > 0 || TELLING.has(step.step);
      if (!isShown && !step.text.includes('(possible, but')) {
        hidden++;
        continue;
      }
      flush();
      const label = step.event ? this.#paint.bold(String(++event).padEnd(LABEL_WIDTH)) : space;
      lines.push(...line(label, `${step.text}${this.#effects(step)}`));
    }
    flush();
    return lines;
  }

  #effects({ effects }: StoryStep): string {
    if (effects.length === 0) return '';
    const texts = effects.map(({ service, before, wantedBefore, after, wantedAfter }) => {
      const words = [service, `${before}/${wantedBefore}`, '→', `${after}/${wantedAfter}`];
      const text = words.join(NO_BREAK);
      return after < before ? this.#paint.bad(text) : this.#paint.good(text);
    });
    return ` [${texts.join(', ')}]`;
  }

  #fix({
    workloads,
    needs,
    sharedRoom,
    changes,
    patch,
    steps,
    rollouts,
    onlyLikely,
    complete,
    states,
  }: Fix): string {
    const names = listOf(workloads);
    if (changes === null) {
      const text = complete
        ? 'none of the changes that unlucky knows, and no three of them together, prevents this'
        : 'the limit of the command ended the search for one';
      return wrap(`${this.#paint.warn('No fix found')} for ${names}: ${text}.`, this.#width).join('\n');
    }
    const lines = wrap(`${this.#paint.good('A fix')} for ${names}:`, this.#width);
    for (const change of changes) lines.push(...wrap(change, this.#width, '  - '));
    const holds = onlyLikely
      ? 'With it the search finds only ways that need a placement which the scheduler avoids'
      : `With it the same search finds no way (${count(states, 'state')})`;
    const rollout =
      rollouts.length > 0 ? `. It starts a rollout of ${listOf(rollouts)}, which was searched, too` : '';
    const condition =
      needs.length > 0
        ? `, once ${shorten(needs, this.#options.all)} ${needs.length === 1 ? 'is' : 'are'} fixed, too`
        : '';
    lines.push(this.#dim(`${holds}${condition}${rollout}.`, '  '));
    if (sharedRoom.length > 0) {
      const names = shorten(sharedRoom, this.#options.all);
      const text = `Not searched to the end: how the pods of ${names} take each other's room with it.`;
      lines.push(...wrap(text, this.#width, `  ${this.#paint.warn('?')} `));
    }
    if (steps.length > 0) {
      lines.push('', '  By hand, in this order:');
      steps.forEach((step, index) => lines.push(...wrap(step, this.#width, `    ${index + 1}. `)));
    }
    if (patch) {
      lines.push(
        '',
        ...wrap(
          'Change these fields in your manifests, or save each part as FILE and run its command:',
          this.#width,
          '  ',
        ),
        '',
      );
      lines.push(
        ...patch
          .trimEnd()
          .split('\n')
          .map((line) => (line ? `    ${line}` : '')),
      );
    }
    return lines.join('\n');
  }

  #unfinished(): string {
    const lines = [`${this.#paint.warn('?')} ${this.#paint.bold('Not searched to the end:')}`];
    for (const text of renderUnfinished(this.#report, this.#options.all)) {
      lines.push(...wrap(text, this.#width, '  - '));
    }
    const { maxSeconds, maxStates } = this.#report.bounds;
    const limits = `The limits are ${maxSeconds} seconds (--max-seconds) and ${count(maxStates, 'state')} (--max-states); a lower --budget needs less.`;
    lines.push(this.#dim(limits, '  '));
    return lines.join('\n');
  }
}

function groupByStory(findings: Finding[]): Finding[][] {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    const { trace, why, unlikely, likely } = finding;
    const key =
      trace.steps.length === 0
        ? JSON.stringify(finding.object)
        : JSON.stringify([trace, why, unlikely, likely]);
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }
  return [...groups.values()];
}

function describeChecked({ checked, findings }: Report, all: boolean): string {
  const services = checked.filter(({ kind }) => kind === 'Service');
  const others = checked.filter(({ kind }) => kind !== 'Service');
  const parts = [
    ...(services.length > 0 ? [count(services.length, 'service')] : []),
    ...(others.length > 0 ? [`${count(others.length, 'workload')} without a Service`] : []),
  ];
  if (parts.length === 0) {
    return findings.some(({ kind }) => kind === 'cannot-start')
      ? 'Checked no service, because nothing here can start.'
      : 'Checked no service: no Service selects a pod here, and there is no Deployment, StatefulSet or ReplicaSet. So this is only about drains and rollouts that get stuck.';
  }
  const isUnique = new Set(checked.map(({ name }) => name)).size === checked.length;
  const names = checked.map(({ namespace, name }) => (isUnique ? name : `${namespace}/${name}`));
  return `Checked ${listOf(parts)}: ${shorten(names, all)}.`;
}

function countKinds(findings: Finding[]): string[] {
  const amounts = (Object.keys(KINDS) as FindingKind[]).flatMap((kind) => {
    const own = findings.filter((finding) => finding.kind === kind && !finding.onePod).length;
    if (own === 0) return [];
    const plural = KINDS[kind].replace('workload that', own === 1 ? 'workload that' : 'workloads that');
    return [plural === KINDS[kind] && own > 1 ? count(own, KINDS[kind]) : `${own} ${plural}`];
  });
  const onePods = findings.filter(({ onePod }) => onePod).length;
  return onePods > 0 ? [...amounts, `${count(onePods, 'outage')} with one pod only`] : amounts;
}

function describeHits(events: string[]): string {
  const words = {
    'node-failure': 'node failure',
    drain: 'drain',
    'zone-failure': 'zone failure',
    crash: 'crash',
    rollout: 'deploy',
    'bad-rollout': 'deploy',
  };
  const hits = Object.entries(words).flatMap(([event, word]) => (events.includes(event) ? [word] : []));
  return listOf(hits.slice(0, 2), 'or') || 'event';
}

/** A title without its kind. */
function nameIn(title: string): string {
  return title.slice(title.indexOf('/') + 1);
}

function placeOf({ object: { source, line, namespace } }: Finding): string {
  return source === 'cluster' ? `namespace ${namespace}` : `${source}:${line}`;
}

function startText({ start }: StoryTrace): string {
  const byWorkload = new Map<string, string[]>();
  for (const { workload, node, pods } of start) {
    const places = byWorkload.get(workload) ?? [];
    places.push(pods === 1 ? node : `${node} (${pods} pods)`);
    byWorkload.set(workload, places);
  }
  return [...byWorkload].map(([workload, places]) => `${workload} runs on ${listOf(places)}`).join('; ');
}
