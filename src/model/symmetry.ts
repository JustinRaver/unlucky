import { HOSTNAME, LEGACY_ZONE, ZONE } from '../manifest/cluster.ts';
import type { NodeSpec } from '../manifest/types.ts';
import type { SchedulingRules } from './scheduling.ts';

/**
 * Nodes that no rule can tell apart may change places, and so may whole zones. The search visits only one
 * state of each such family, which is sound because every exchange maps steps to steps.
 */
export interface Symmetry {
  /** Nodes with the same class inside one block are interchangeable. */
  nodeClass: Int16Array;
  /** Nodes per block; a block is a zone. */
  blocks: number[][];
  /** Blocks with the same class are interchangeable. */
  blockClass: Int16Array;
}

export function findSymmetry(
  nodes: NodeSpec[],
  rules: SchedulingRules[],
  room: Float64Array,
  resources: number,
  holders: ReadonlySet<number>,
): Symmetry {
  const hostnames = nodes.map((node) => node.labels[HOSTNAME]);
  const uniqueHostnames = new Set(hostnames).size === nodes.length;
  const signatures = nodes.map((node, n) => {
    const { [HOSTNAME]: hostname, [ZONE]: zone, [LEGACY_ZONE]: legacyZone, ...labels } = node.labels;
    return JSON.stringify([
      uniqueHostnames ? null : hostname,
      legacyZone === zone ? null : legacyZone,
      Object.entries(labels).sort(),
      node.taints,
      node.unschedulable,
      holders.has(n),
      Array.from(room.subarray(n * resources, (n + 1) * resources), String),
      rules.map((rule) => [
        rule.allowedNodes[n],
        rule.keepsPods[n],
        rule.preferredNodeWeights[n],
        [...rule.hardSpread, ...rule.softSpread].map((spread) => spread.counted[n]),
      ]),
    ]);
  });
  const nodeClass = classify(signatures);
  const zones = new Map<string, number[]>();
  nodes.forEach((node, n) => {
    const zone = node.labels[ZONE] ?? '';
    zones.set(zone, [...(zones.get(zone) ?? []), n]);
  });
  const blocks = [...zones.values()].map((members) => members.sort((a, b) => nodeClass[a]! - nodeClass[b]!));
  return {
    nodeClass,
    blocks,
    blockClass: classify(
      [...zones.keys()].map((zone, block) =>
        JSON.stringify([zone === '', blocks[block]!.map((n) => nodeClass[n])]),
      ),
    ),
  };
}

function classify(signatures: string[]): Int16Array {
  const seen = new Map<string, number>();
  return Int16Array.from(signatures, (signature) => {
    if (!seen.has(signature)) seen.set(signature, seen.size);
    return seen.get(signature)!;
  });
}
