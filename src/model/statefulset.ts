/** What the StatefulSet controller sees of the pod with one ordinal. */
export interface StatefulPod {
  revision: number;
  /** Running and ready for at least `minReadySeconds`. */
  available: boolean;
  terminating: boolean;
}

export interface StatefulSetView {
  replicas: number;
  /** One entry per ordinal; `null` when there is no such pod. */
  pods: (StatefulPod | null)[];
  currentRevision: number;
  updateRevision: number;
}

export interface StatefulSetRules {
  parallel: boolean;
  partition: number;
  onDelete: boolean;
}

export interface StatefulSetActions {
  create: { ordinal: number; revision: number }[];
  remove: number[];
}

/**
 * One pass of the StatefulSet controller.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/statefulset/stateful_set_control.go updateStatefulSet
 */
export function syncStatefulSet(view: StatefulSetView, rules: StatefulSetRules): StatefulSetActions {
  const { replicas, pods, currentRevision, updateRevision } = view;
  const ordered = !rules.parallel;
  const actions: StatefulSetActions = { create: [], remove: [] };
  const healthy = (pod: StatefulPod | null) => pod !== null && pod.available && !pod.terminating;

  for (let ordinal = 0; ordinal < replicas; ordinal++) {
    if (pods[ordinal] === null) {
      // stateful_set_utils.go newVersionedStatefulSetPod
      const keepsRevision = !rules.onDelete && ordinal < rules.partition;
      actions.create.push({ ordinal, revision: keepsRevision ? currentRevision : updateRevision });
    }
    // An unhealthy pod stops an ordered set here, before the controller looks at its revision. That is why a
    // reverted rollout stays stuck: https://github.com/kubernetes/kubernetes/issues/67250
    if (ordered && !healthy(pods[ordinal]!)) return actions;
  }

  const condemned = [];
  for (let ordinal = pods.length - 1; ordinal >= replicas; ordinal--) {
    if (pods[ordinal] !== null) condemned.push(ordinal);
  }
  const firstUnhealthy = [...condemned].reverse().find((ordinal) => !healthy(pods[ordinal]!));
  for (const ordinal of condemned) {
    const pod = pods[ordinal]!;
    if (ordered && (pod.terminating || (!pod.available && ordinal !== firstUnhealthy))) return actions;
    if (pod.terminating) continue;
    actions.remove.push(ordinal);
    if (ordered) return actions;
  }

  if (rules.onDelete) return actions;
  for (let ordinal = replicas - 1; ordinal >= rules.partition; ordinal--) {
    const pod = pods[ordinal] ?? null;
    if (pod !== null && pod.revision !== updateRevision && !pod.terminating) {
      actions.remove.push(ordinal);
      return actions;
    }
    if (!healthy(pod)) return actions;
  }
  return actions;
}

/**
 * Which of the wanted pods a quota with too little room lets in, as indexes. An ordered set creates one after
 * the other; a parallel one in batches of 1, 2, 4 and so on, side by side, and stops after a batch with an error. The
 * batches go over all `ordinals`, also over those that have a pod: stateful_set_control.go runForAll
 */
export function acceptedCreations(
  wanted: number,
  room: number,
  parallel: boolean,
  ordinals: number[] = Array.from({ length: wanted }, (_, index) => index),
): number[][] {
  const first = (count: number) => Array.from({ length: count }, (_, index) => index);
  if (room >= wanted || !parallel) return [first(Math.min(wanted, room))];
  let done = 0;
  for (let start = 0, size = 1; ; start += size, size *= 2) {
    const batch = ordinals.filter((ordinal) => ordinal >= start && ordinal < start + size).length;
    if (done + batch > room) {
      const lucky = subsets(batch, room - done);
      return lucky.map((picked) => [...first(done), ...picked.map((index) => done + index)]);
    }
    done += batch;
  }
}

function subsets(count: number, size: number, from = 0): number[][] {
  if (size === 0) return [[]];
  const found: number[][] = [];
  for (let first = from; first <= count - size; first++) {
    for (const rest of subsets(count, size - 1, first + 1)) found.push([first, ...rest]);
  }
  return found;
}
