import type { IntList } from './arrays.ts';

export interface Graph {
  size: number;
  expanded: Uint8Array;
  /** Successors of each state, in one list; -1 ends the successors of a state. */
  edges: IntList;
  edgeStart: Float64Array;
  /** `goalCount` entries per state: 0 on its way, 1 the goal holds, 2 nobody asks for it. */
  goals: Uint8Array;
  goalCount: number;
}

/**
 * For each goal the states from which no way leads to it, found by walking backwards from the states where it
 * holds. States that the search did not expand count as good, so an incomplete graph gives no false alarm.
 */
export function findTraps(graph: Graph): number[][] {
  const { size, expanded, edges, edgeStart, goals, goalCount } = graph;
  const firstIncoming = new Float64Array(size + 1);
  const eachEdge = (visit: (from: number, to: number) => void) => {
    for (let from = 0; from < size; from++) {
      if (!expanded[from]) continue;
      for (let at = edgeStart[from]!; edges.at(at) >= 0; at++) visit(from, edges.at(at));
    }
  };
  eachEdge((_, to) => firstIncoming[to + 1]!++);
  for (let id = 0; id < size; id++) firstIncoming[id + 1]! += firstIncoming[id]!;
  const incoming = new Int32Array(firstIncoming[size]!);
  const filled = firstIncoming.slice(0, size);
  eachEdge((from, to) => (incoming[filled[to]!++] = from));

  const traps: number[][] = [];
  const queue = new Int32Array(size);
  for (let goal = 0; goal < goalCount; goal++) {
    const recovers = new Uint8Array(size);
    let end = 0;
    for (let id = 0; id < size; id++) {
      if (expanded[id] && goals[id * goalCount + goal] !== 1) continue;
      recovers[id] = 1;
      queue[end++] = id;
    }
    for (let start = 0; start < end; start++) {
      const id = queue[start]!;
      for (let at = firstIncoming[id]!; at < firstIncoming[id + 1]!; at++) {
        const from = incoming[at]!;
        if (recovers[from]) continue;
        recovers[from] = 1;
        queue[end++] = from;
      }
    }
    const found: number[] = [];
    for (let id = 0; id < size; id++) {
      if (!recovers[id] && goals[id * goalCount + goal] === 0) found.push(id);
    }
    traps.push(found);
  }
  return traps;
}
