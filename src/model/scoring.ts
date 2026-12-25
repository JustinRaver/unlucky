import { HOSTNAME } from '../manifest/cluster.ts';
import type { SchedulingRules } from './scheduling.ts';
import { type Codec, Phase, type State } from './state.ts';
import type { World } from './world.ts';

const MAX = 100;
const WEIGHT = { taints: 3, nodeAffinity: 2, room: 1, spread: 2, podAffinity: 2, balance: 1 };

interface Placed {
  kind: number;
  node: number;
  terminating: boolean;
}

/**
 * The nodes that the default scoring plugins like best. Image locality is the only default plugin that is
 * left out, because the model does not know which images a node has.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/apis/config/v1/default_plugins.go
 */
export function preferredNodes(
  world: World,
  codec: Codec,
  state: State,
  kind: number,
  feasible: number[],
): number[] {
  if (feasible.length < 2) return feasible;
  const rules = world.rules[kind]!;
  const placed: Placed[] = [];
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const phase = codec.phase(pod);
    if (phase === Phase.Unscheduled) continue;
    placed.push({ kind: codec.kind(pod), node: codec.node(pod), terminating: phase === Phase.Terminating });
  }
  const totals = feasible.map(() => 0);
  const add = (weight: number, scores: number[]) =>
    scores.forEach((score, index) => (totals[index]! += weight * score));

  const softTaints = feasible.map((node) => rules.untoleratedSoftTaints[node]!);
  const mostTaints = Math.max(...softTaints);
  add(
    WEIGHT.taints,
    softTaints.map((count) => (mostTaints === 0 ? MAX : MAX - Math.floor((MAX * count) / mostTaints))),
  );
  const affinity = feasible.map((node) => rules.preferredNodeWeights[node]!);
  const mostAffinity = Math.max(...affinity);
  add(
    WEIGHT.nodeAffinity,
    affinity.map((weight) => (mostAffinity === 0 ? 0 : Math.floor((MAX * weight) / mostAffinity))),
  );
  const room = feasible.map((node) => roomScores(world, kind, node, placed));
  add(
    WEIGHT.room,
    room.map(({ least }) => least),
  );
  add(
    WEIGHT.balance,
    room.map(({ balance }) => balance),
  );
  if (rules.softSpread.length > 0) add(WEIGHT.spread, spreadScores(rules, feasible, placed));
  add(WEIGHT.podAffinity, companyScores(world, rules, kind, feasible, placed));

  const best = Math.max(...totals);
  return feasible.filter((_, index) => totals[index] === best);
}

/** noderesources/least_allocated.go and balanced_allocation.go, for cpu and memory */
function roomScores(world: World, kind: number, node: number, placed: Placed[]) {
  const size = world.resourceNames.length;
  const own = world.workloads[world.kinds[kind]!.workload]!;
  const before: number[] = [];
  const after: number[] = [];
  let least = 0;
  let known = 0;
  for (const name of ['cpu', 'memory']) {
    const r = world.resourceNames.indexOf(name);
    const capacity = world.room[node * size + r]!;
    if (capacity === 0) continue;
    let scoring = own.scoringRequests[r]!;
    let exact = 0;
    for (const pod of placed) {
      if (pod.node !== node) continue;
      const other = world.workloads[world.kinds[pod.kind]!.workload]!;
      scoring += other.scoringRequests[r]!;
      exact += other.requests[r]!;
    }
    least += capacity === Infinity ? MAX : Math.max(0, Math.floor(((capacity - scoring) * MAX) / capacity));
    before.push(Math.min(1, exact / capacity));
    after.push(Math.min(1, (exact + own.requests[r]!) / capacity));
    known++;
  }
  const evenness = ([cpu = 0, memory = 0]: number[]) =>
    Math.trunc((1 - (known === 2 ? Math.abs(cpu - memory) / 2 : 0)) * MAX);
  const bestEffort = ['cpu', 'memory'].every((name) => own.requests[world.resourceNames.indexOf(name)] === 0);
  return {
    least: known === 0 ? 0 : Math.floor(least / known),
    balance: bestEffort ? 0 : MAX / 2 + Math.trunc((MAX / 2 + evenness(after) - evenness(before)) / 2),
  };
}

/** podtopologyspread/scoring.go */
function spreadScores(rules: SchedulingRules, feasible: number[], placed: Placed[]): number[] {
  const ignored = feasible.map((node) =>
    rules.softSpread.some(({ domains, isDefault }) => !isDefault && domains[node]! < 0),
  );
  const raw = feasible.map(() => 0);
  for (const { constraint, domains, matches, counted } of rules.softSpread) {
    const perNode = constraint.topologyKey === HOSTNAME;
    const seen = new Set(feasible.filter((_, index) => !ignored[index]).map((node) => domains[node]!));
    const weight = Math.log((perNode ? ignored.filter((skip) => !skip).length : seen.size) + 2);
    feasible.forEach((node, index) => {
      if (ignored[index] || domains[node]! < 0) return;
      const count = placed.filter(
        (pod) =>
          !pod.terminating &&
          matches[pod.kind] === 1 &&
          (perNode ? pod.node === node : counted[pod.node] === 1 && domains[pod.node] === domains[node]),
      ).length;
      raw[index]! += count * weight + constraint.maxSkew - 1;
    });
  }
  const rounded = raw.map(Math.round);
  const valid = rounded.filter((_, index) => !ignored[index]);
  const most = Math.max(0, ...valid);
  const fewest = Math.min(...valid);
  return rounded.map((score, index) => {
    if (ignored[index]) return 0;
    return most === 0 ? MAX : Math.floor((MAX * (most + fewest - score)) / most);
  });
}

/** interpodaffinity/scoring.go; required terms of pods that already run count with weight 1. */
function companyScores(
  world: World,
  rules: SchedulingRules,
  kind: number,
  feasible: number[],
  placed: Placed[],
): number[] {
  const raw = feasible.map((node) => {
    let score = 0;
    const near = (domains: Int16Array, other: number) =>
      domains[node]! >= 0 && domains[other] === domains[node];
    for (const pod of placed) {
      for (const rule of rules.preferredCompany) {
        if (rule.matches[pod.kind] && near(rule.domains, pod.node)) score += rule.weight;
      }
      const theirs = world.rules[pod.kind]!;
      for (const rule of theirs.preferredCompany) {
        if (rule.matches[kind] && near(rule.domains, pod.node)) score += rule.weight;
      }
      for (const rule of theirs.requiredCompany) {
        if (rule.matches[kind] && near(rule.domains, pod.node)) score += 1;
      }
    }
    return score;
  });
  const most = Math.max(...raw);
  const fewest = Math.min(...raw);
  return raw.map((score) => (most === fewest ? 0 : Math.trunc((MAX * (score - fewest)) / (most - fewest))));
}
