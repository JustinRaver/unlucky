import { NodeFlag, Phase, type State } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';

/** A story works only when its next event comes soon enough; this says before what. */
export function openWindow(stepper: Stepper, state: State): string {
  const { world, codec } = stepper;
  const flagsOf = (node: number) => state.head[codec.layout.node + node]!;
  const unnoticed: string[] = [];
  const waiting = new Set<number>();
  world.nodes.forEach(({ name }, node) => {
    const flags = flagsOf(node);
    if (flags & NodeFlag.Down && !(flags & NodeFlag.Detected)) unnoticed.push(name);
  });
  const starting = new Set<string>();
  for (let i = 0; i < state.count; i++) {
    const pod = state.pods[i]!;
    const phase = codec.phase(pod);
    if (phase === Phase.Unscheduled || phase === Phase.Terminating) continue;
    const { spec } = stepper.workloadOf(pod);
    const { unreachableSeconds } = stepper.classOf(pod);
    const flags = flagsOf(codec.node(pod));
    if (flags & NodeFlag.Detected && unreachableSeconds !== null) waiting.add(unreachableSeconds);
    const isOnItsWay = (phase === Phase.Bound || phase === Phase.Unready) && !stepper.isBroken(state, pod);
    if (isOnItsWay && !(flags & NodeFlag.Down)) starting.add(spec.title);
  }
  if (unnoticed.length > 0) {
    return `within about 50 seconds, before Kubernetes notices that ${unnoticed.join(' and ')} ${unnoticed.length === 1 ? 'is' : 'are'} dead`;
  }
  if (waiting.size > 0) {
    return `before Kubernetes replaces the pods of the dead machine, which takes ${durationOf(Math.min(...waiting))}`;
  }
  if (starting.size > 0) return `before the new pods of ${[...starting].join(' and ')} are ready`;
  return '';
}

export function durationOf(seconds: number): string {
  if (seconds < 120) return `${seconds} seconds`;
  return seconds % 60 === 0 ? `${seconds / 60} minutes` : `${Math.round(seconds / 6) / 10} minutes`;
}
