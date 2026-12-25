import { type State } from '../model/state.ts';
import type { Stepper } from '../model/stepper.ts';
import { Step } from '../model/steps.ts';
import type { TraceStep } from '../search/trace.ts';
import { sameSnapshot } from './snapshot.ts';

/**
 * `rollingUpdate` goes through a map of Go, whose order is random:
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/daemon/update.go
 */
export function isOtherDaemonPod(
  { onlyInCluster, onlyInModel }: { onlyInCluster: string[]; onlyInModel: string[] },
  steps: TraceStep[],
): boolean {
  const isRollout = steps.some(({ step, victims }) => step === Step.SyncDaemonSet && victims.length > 0);
  const anyNode = (lines: string[]) => lines.map((line) => line.replace(/ on \S+ /, ' ')).sort();
  return (
    isRollout &&
    onlyInCluster.every((line) => line.startsWith('pod DaemonSet/')) &&
    sameSnapshot(anyNode(onlyInCluster), anyNode(onlyInModel))
  );
}

export function without(lines: string[], others: string[]): string[] {
  const rest = [...others];
  return lines.filter((line) => {
    const index = rest.indexOf(line);
    if (index >= 0) rest.splice(index, 1);
    return index < 0;
  });
}

/** Whether in one of the states several owners of pods want the last room of a quota at the same time. */
export function hasQuotaRace(stepper: Stepper, states: State[]): boolean {
  return states.some((state) => {
    const waiting = stepper.world.workloads.filter(
      (workload) => workload.quotas.length > 0 && stepper.missingPods(state, workload) > 0,
    );
    const owners = waiting.reduce((sum, workload) => sum + stepper.missingOf(state, workload).length, 0);
    return (
      owners > 1 &&
      waiting.some((workload) => {
        const room = stepper.quotaRoom(state, workload);
        return room > 0 && stepper.isQuotaContested(state, room);
      })
    );
  });
}
