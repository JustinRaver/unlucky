import type { SearchOptions } from '../check/options.ts';
import { ZONE } from '../manifest/cluster.ts';
import type { NodeSpec, Resources } from '../manifest/types.ts';
import type { Bounds, Report } from './types.ts';
import { count } from './words.ts';

type Measured = 'states' | 'transitions' | 'seconds' | 'complete' | 'groups' | 'startsWithChange';

/** Everything that limits the claim of a report and that is known before the search. */
export function boundsOf(nodes: NodeSpec[], options: SearchOptions): Omit<Bounds, Measured> {
  const { model, maxStates, maxSeconds, placement } = options;
  const { events, budget, failureBudget, parallelDrains, races, nodesReturn, drainedNodes } = model;
  return {
    maxStates,
    maxSeconds,
    budget,
    failureBudget,
    events: [...events],
    parallelDrains,
    races,
    nodesReturn,
    drainedNodes,
    placement,
    nodes: nodes.length,
    zones: new Set(nodes.map(({ labels, name }) => labels[ZONE] ?? name)).size,
    nodeSize: sizeOf(nodes),
    inventedNodes: nodes.every(({ invented }) => invented),
  };
}

function sizeOf(nodes: NodeSpec[]): string | null {
  const sizes = new Set(nodes.map(({ allocatable }) => allocatable && describeRoom(allocatable)));
  return sizes.size > 1 ? 'mixed' : ([...sizes][0] ?? null);
}

function describeRoom({ cpu = Infinity, memory = Infinity }: Resources): string {
  const parts: string[] = [];
  if (cpu !== Infinity) parts.push(`cpu ${cpu / 1000}`);
  if (memory !== Infinity) parts.push(`memory ${Math.round((memory / 2 ** 30) * 10) / 10}Gi`);
  return parts.join(', ') || 'a limited number of pods';
}

/** What "no way" means: every option that has an influence is in here. */
export function describeBounds({ bounds, checked }: Pick<Report, 'bounds' | 'checked'>): string {
  const { states, seconds, complete, nodes, zones, nodeSize } = bounds;
  const size =
    nodeSize === null
      ? 'with unlimited room'
      : nodeSize === 'mixed'
        ? 'of several sizes'
        : `with ${nodeSize} each`;
  const parts = [
    ...(bounds.startsWithChange ? ['starting with the change of the manifests'] : []),
    `up to ${count(bounds.budget, 'event')} from {${bounds.events.join(', ')}}`,
    `at most ${count(bounds.failureBudget, 'failure')}`,
    `at most ${count(bounds.parallelDrains, 'drain')} at the same time`,
    `${count(nodes, bounds.inventedNodes ? 'invented node' : 'node')} in ${count(zones, 'zone')} ${size}`,
  ];
  if (!bounds.nodesReturn) parts.push('failed nodes stay down');
  if (bounds.drainedNodes === 'stay') parts.push('drained nodes stay cordoned');
  if (bounds.drainedNodes === 'leave') parts.push('drained nodes leave the cluster');
  if (bounds.races) parts.push('with races between controllers');
  if (bounds.placement === 'likely') parts.push('only placements that the scheduler prefers');
  if (bounds.placement === 'any') parts.push('every possible placement counts');
  parts.push(...describeMinimums(checked));
  return (
    `Searched ${count(states, 'state')} in ${seconds < 0.05 ? 'less than 0.1' : seconds.toFixed(1)} s${complete ? '' : ' (not finished)'}: ` +
    `${parts.join('; ')}.`
  );
}

function describeMinimums(checked: Report['checked']): string[] {
  const minimums = new Set(checked.map(({ minReady }) => minReady));
  if (minimums.size === 1) {
    const [only] = minimums;
    return only! > 1 ? [`up means at least ${only} ready pods`] : [];
  }
  const special = checked.filter(({ minReady }) => minReady > 1);
  if (special.length === 0) return [];
  const names = special.map(({ name, minReady }) => `${name} ≥ ${minReady}`);
  return [`up means ready pods ${names.join(', ')}, all others ≥ 1`];
}
