import type { Fix } from '../fix/search.ts';
import type { Finding, Report, StoryStep, StoryTrace } from './types.ts';
import { count, listOf } from './words.ts';

export interface TextOptions {
  color: boolean;
  /** Print every step of the controllers, too. */
  verbose: boolean;
}

/** Follow-up steps that a reader needs to understand the story; the others are counted. */
const TELLING = new Set([
  'evict',
  'taint-eviction',
  'preempt',
  'node-back',
  'drain-done',
  'autoscaler-restores',
  'revert',
]);

const LABEL_WIDTH = 5;

class Painter {
  readonly #color: boolean;
  constructor(color: boolean) {
    this.#color = color;
  }
  #wrap(code: string, text: string): string {
    return this.#color ? `\u001b[${code}m${text}\u001b[0m` : text;
  }
  bad = (text: string) => this.#wrap('31;1', text);
  good = (text: string) => this.#wrap('32;1', text);
  warn = (text: string) => this.#wrap('33', text);
  dim = (text: string) => this.#wrap('2', text);
  bold = (text: string) => this.#wrap('1', text);
}

export function renderText(report: Report, options: TextOptions): string {
  const paint = new Painter(options.color);
  const parts = report.findings.map((finding) => renderFinding(finding, options, paint));
  if (report.verdict === 'holds') {
    parts.push(`${paint.good('✓')} ${paint.bold('No unlucky day found.')} ${boundsText(report)}`);
  } else if (report.verdict === 'unfinished') {
    parts.push(
      `${paint.warn('?')} ${paint.bold('Not finished.')} The search found nothing, but it stopped at its limit of ` +
        `${number(report.bounds.maxStates)} states. Raise --max-states or lower --budget.\n  ${boundsText(report)}`,
    );
  } else {
    parts.push(paint.dim(boundsText(report)));
  }
  parts.push(...(report.fixes ?? []).map((fix) => renderFix(fix, paint)));
  const notes = renderNotes(report);
  if (notes) parts.push(paint.dim(notes));
  return `${parts.join('\n\n')}\n`;
}

export function headline(finding: Finding): string {
  const { object, ready, minReady, events, node } = finding;
  const name = `${object.kind}/${object.name}`;
  const takes = events === 0 ? 'It needs no event for this.' : `It takes ${count(events, 'ordinary event')}.`;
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

function renderFinding(finding: Finding, options: TextOptions, paint: Painter): string {
  const lines = [`${paint.bad('✗')} ${paint.bold(headline(finding))}`];
  if (finding.object.source) lines.push(paint.dim(`  ${finding.object.source}:${finding.object.line}`));
  if (finding.trace.steps.length > 0) lines.push('', ...renderTrace(finding.trace, options, paint));
  if (finding.why.length > 0) {
    lines.push('', `  ${paint.bold('Why')}`, ...finding.why.map((text) => `    ${text}`));
  }
  if (finding.trace.unlikelyPlacement) {
    lines.push(
      '',
      '  The scheduler is free to place pods like this, but its default scoring prefers other nodes.',
    );
    lines.push(
      finding.likely
        ? `  With the nodes that it prefers it takes ${count(finding.likely.steps.filter((step) => step.event).length, 'event')}:`
        : '  No way was found with only the nodes that it prefers.',
    );
    if (finding.likely) lines.push('', ...renderTrace(finding.likely, options, paint));
  }
  if (!finding.trace.confirmed) {
    lines.push(
      '',
      '  The search found this on a simplified cluster and ran out of states before it could repeat it on the full one.',
    );
  }
  return lines.join('\n');
}

function renderFix({ workloads, changes, patch, tried, states }: Fix, paint: Painter): string {
  if (changes === null) {
    return `${paint.warn('No fix found')} for ${listOf(workloads)}: ${count(tried, 'combination')} of up to 3 changes did not help.`;
  }
  const lines = [
    `${paint.good('Smallest fix that holds')} for ${listOf(workloads)} ` +
      paint.dim(
        `(${number(states)} states, no way left; ${count(tried, 'cheaper combination')} did not help)`,
      ),
    ...changes.map((change) => `  - ${change}`),
    '',
    ...patch
      .trimEnd()
      .split('\n')
      .map((line) => (line ? `    ${line}` : '')),
  ];
  return lines.join('\n');
}

function renderTrace(trace: StoryTrace, options: TextOptions, paint: Painter): string[] {
  const lines = [`    ${'start'.padEnd(LABEL_WIDTH)}  ${startText(trace)}`];
  let event = 0;
  let hidden = 0;
  const flush = () => {
    if (hidden > 0)
      lines.push(
        paint.dim(`    ${' '.repeat(LABEL_WIDTH)}  … ${count(hidden, 'more step')} of the controllers`),
      );
    hidden = 0;
  };
  for (const step of trace.steps) {
    const isShown = options.verbose || step.event || step.effects.length > 0 || TELLING.has(step.step);
    if (!isShown && !step.text.includes('(possible, but')) {
      hidden++;
      continue;
    }
    flush();
    const label = step.event ? paint.bold(String(++event).padEnd(LABEL_WIDTH)) : ' '.repeat(LABEL_WIDTH);
    lines.push(`    ${label}  ${step.text}${effectText(step, paint)}`);
  }
  flush();
  return lines;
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

function effectText({ effects }: StoryStep, paint: Painter): string {
  if (effects.length === 0) return '';
  const texts = effects.map(({ service, before, wantedBefore, after, wantedAfter }) => {
    const text = `${service} ${before}/${wantedBefore} → ${after}/${wantedAfter}`;
    return after < before ? paint.bad(text) : paint.good(text);
  });
  return `   ${texts.join(', ')}`;
}

/** The bounds of the claim: what "no way" means. */
function boundsText({ bounds }: Report): string {
  const { states, seconds, budget, failureBudget, events, races, nodes, zones, complete } = bounds;
  return (
    `Searched ${number(states)} states in ${seconds.toFixed(1)} s${complete ? '' : ' (incomplete)'}: ` +
    `up to ${count(budget, 'event')} from {${events.join(', ')}}, at most ${count(failureBudget, 'failure')}, ` +
    `${count(nodes, 'node')} in ${count(zones, 'zone')}${races ? ', with races between controllers' : ''}.`
  );
}

function renderNotes({ notes, skippedKinds }: Report): string {
  const lines: string[] = [];
  if (notes.length > 0) {
    lines.push('Not part of the model, so the result does not cover it:');
    const seen = new Map<string, string[]>();
    for (const { object, path, reason } of notes) {
      const key = `${path}: ${reason}`;
      seen.set(key, [...(seen.get(key) ?? []), object]);
    }
    for (const [text, objects] of seen) {
      const names =
        objects.length > 3
          ? `${objects.slice(0, 3).join(', ')} and ${objects.length - 3} more`
          : listOf(objects);
      lines.push(`  ${text} (${names})`);
    }
  }
  if (skippedKinds.length > 0) {
    lines.push(
      `Skipped kinds: ${skippedKinds.map(({ kind, count: amount }) => `${amount} ${kind}`).join(', ')}.`,
    );
  }
  return lines.join('\n');
}

function number(value: number): string {
  return value.toLocaleString('en-US');
}
