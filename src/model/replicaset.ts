/** A group of pods of one ReplicaSet that look the same to the controller. */
export interface VictimGroup {
  count: number;
  scheduled: boolean;
  running: boolean;
  ready: boolean;
  /** Active pods of the whole Deployment on the same node. */
  colocated: number;
}

/**
 * The order in which a ReplicaSet deletes pods. Negative: `a` goes first. Zero: the controller decides by the
 * age of the pods on a logarithmic scale and then by UID, which the model treats as a free choice.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/controller_utils.go ActivePodsWithRanks
 */
export function compareVictims(a: VictimGroup, b: VictimGroup): number {
  return (
    Number(a.scheduled) - Number(b.scheduled) ||
    Number(a.running) - Number(b.running) ||
    Number(a.ready) - Number(b.ready) ||
    b.colocated - a.colocated
  );
}

/** Every way to delete `total` pods, as the number of pods that each group loses. */
export function chooseVictims(groups: VictimGroup[], total: number): number[][] {
  const order = groups.map((_, index) => index).sort((a, b) => compareVictims(groups[a]!, groups[b]!));
  const taken = groups.map(() => 0);
  let remaining = total;
  for (let start = 0; start < order.length && remaining > 0;) {
    let end = start;
    let available = 0;
    while (end < order.length && compareVictims(groups[order[start]!]!, groups[order[end]!]!) === 0) {
      available += groups[order[end]!]!.count;
      end++;
    }
    const tied = order.slice(start, end);
    if (available > remaining) return splitAmong(groups, tied, remaining, taken);
    for (const index of tied) taken[index] = groups[index]!.count;
    remaining -= available;
    start = end;
  }
  return [taken];
}

function splitAmong(groups: VictimGroup[], tied: number[], total: number, taken: number[]): number[][] {
  const results: number[][] = [];
  const current = [...taken];
  const place = (position: number, remaining: number) => {
    if (remaining === 0) {
      results.push([...current]);
      return;
    }
    if (position === tied.length) return;
    const index = tied[position]!;
    for (let count = Math.min(remaining, groups[index]!.count); count >= 0; count--) {
      current[index] = count;
      place(position + 1, remaining - count);
    }
    current[index] = 0;
  };
  place(0, total);
  return results;
}
