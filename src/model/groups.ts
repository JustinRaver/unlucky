import type { Manifests, NodeSpec, Workload } from '../manifest/types.ts';
import type { ModelOptions } from './options.ts';
import { compileWorld, type World } from './world.ts';

/**
 * Splits the workloads into groups that cannot influence each other, so that each group gets a search of its
 * own. Workloads belong together when they share a service, a budget or a quota, when a scheduling rule of
 * one looks at the pods of the other, or when their pods can compete for room. `ignoreRoom` leaves out the last
 * reason, for a search that is too large otherwise.
 */
export function splitGroups(
  manifests: Manifests,
  nodes: NodeSpec[],
  options: ModelOptions,
  ignoreRoom = false,
): Manifests[] {
  const world = compileWorld(manifests, nodes, options);
  const parent = manifests.workloads.map((_, index) => index);
  const find = (index: number): number => (parent[index] === index ? index : find(parent[index]!));
  const joinAll = (members: number[]) => {
    for (const member of members) parent[find(member)] = find(members[0]!);
  };
  const owners = (mask: Uint8Array) => [
    ...new Set(world.kinds.filter((_, kind) => mask[kind] === 1).map((kind) => kind.workload)),
  ];
  for (const { kinds } of [...world.services, ...world.budgets, ...world.quotas]) joinAll(owners(kinds));
  if (world.starvation && !ignoreRoom) joinAll(parent.map((_, index) => index));
  world.rules.forEach((rule, kind) => {
    for (const { matches } of [...rule.repelledBy, ...rule.attractedTo, ...rule.hardSpread]) {
      joinAll([world.kinds[kind]!.workload, ...owners(matches)]);
    }
  });

  const groups = new Map<number, Set<Workload>>();
  manifests.workloads.forEach((workload, index) => {
    const root = find(index);
    groups.set(root, (groups.get(root) ?? new Set()).add(workload));
  });
  return [...groups.values()].map((members) => restrict(manifests, world, members));
}

/** Some of the workloads with the services, budgets and quotas that select their pods. */
export function restrict(manifests: Manifests, world: World, members: ReadonlySet<Workload>): Manifests {
  const touches = (mask: Uint8Array) =>
    world.kinds.some(({ workload }, kind) => mask[kind] === 1 && members.has(manifests.workloads[workload]!));
  return {
    ...manifests,
    workloads: manifests.workloads.filter((workload) => members.has(workload)),
    services: manifests.services.filter((_, index) => touches(world.services[index]!.kinds)),
    budgets: manifests.budgets.filter((_, index) => touches(world.budgets[index]!.kinds)),
    quotas: manifests.quotas.filter((_, index) => touches(world.quotas[index]!.kinds)),
  };
}
