import type { NodeSpec } from '../manifest/types.ts';
import { countEach, type World } from './world.ts';

/** Marks a node of a reduced cluster that stands for all nodes of one kind that no event has touched. */
export interface Pool {
  /** Index of the node that holds the pods whose exact node does not matter yet. */
  holder: number;
  /** Nodes that an event can take out of the pool. */
  members: number[];
  /** Size of the largest zone when the pool covers several zones; 0 when it lies in one. */
  largestZone: number;
}

export interface ReducedCluster {
  nodes: NodeSpec[];
  pools: Pool[];
}

/**
 * When no rule tells the nodes of a zone apart, the exact node of a pod matters only once an event hits it,
 * and a budget of B events hits at most B nodes. So one node, the holder, can stand for all others: pods go
 * there, and an event on a fresh node chooses which of these pods were on it all the time.
 *
 * This keeps every behaviour of the full cluster. It adds one: a ReplicaSet may choose its victims without
 * regard to how many of them share a node, because nobody knows that number. So the caller has to confirm a
 * trace on the full cluster. Returns `null` when there is nothing to reduce.
 */
export function reduceCluster(world: World): ReducedCluster | null {
  if (world.contention || world.workloads.some(({ spec }) => spec.kind === 'DaemonSet')) return null;
  const { budget } = world.options;
  const { nodeClass } = world.symmetry;
  // Nodes of several zones form one pool only when a single failure is all that can happen, because the model
  // treats the members of such a pool as one group that comes back together, and only when all nodes of the
  // cluster are equal, because the failure of a zone hits its nodes of every kind. The holder is always open for
  // new pods, so a node has to be left after a zone failure and an event on another node for each other event.
  const oneGroup =
    !world.constrainedPlacement &&
    world.options.failureBudget < 2 &&
    new Set(nodeClass).size === 1 &&
    world.nodes.length - Math.max(...countEach(world.zoneOfNode)) >= budget;
  const blocks = oneGroup ? [world.symmetry.blocks.flat()] : world.symmetry.blocks;
  const nodes: NodeSpec[] = [];
  const pools: Pool[] = [];
  for (const block of blocks) {
    const classes = new Map<number, number[]>();
    for (const node of block) {
      classes.set(nodeClass[node]!, [...(classes.get(nodeClass[node]!) ?? []), node]);
    }
    for (const group of classes.values()) {
      if (group.length <= budget || !interchangeable(world, group)) {
        nodes.push(...group.map((node) => world.nodes[node]!));
        continue;
      }
      const first = nodes.length;
      const fresh = group.slice(0, budget).map((node) => world.nodes[node]!);
      const other = world.nodes[group[budget]!]!;
      nodes.push(...fresh, {
        ...other,
        name: `one of ${group.length - budget} other nodes like ${other.name}`,
      });
      pools.push({
        holder: first + budget,
        members: fresh.map((_, index) => first + index),
        largestZone: largestShare(group.map((node) => world.zoneOfNode[node]!)),
      });
    }
  }
  return pools.length > 0 ? { nodes, pools } : null;
}

/** Whether every rule puts all nodes of the group into the same topology domain. */
function interchangeable(world: World, group: number[]): boolean {
  return world.rules.every((rule) =>
    [...rule.repelledBy, ...rule.attractedTo, ...rule.hardSpread].every(({ domains }) =>
      group.every((node) => domains[node] === domains[group[0]!]),
    ),
  );
}

/** How many nodes the fullest zone has, or 0 when all of them are in the same one. */
function largestShare(zones: number[]): number {
  const sizes = new Map<number, number>();
  for (const zone of zones) sizes.set(zone, (sizes.get(zone) ?? 0) + 1);
  return sizes.size === 1 ? 0 : Math.max(...sizes.values());
}
