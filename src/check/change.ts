import { InputError } from '../manifest/errors.ts';
import type { FieldNote, Manifests, Workload } from '../manifest/types.ts';

/**
 * The new manifests, with everything that the model needs to start from a cluster that runs the old ones. Objects that
 * only the old ones have go away at the same moment.
 */
export function applyOver(old: Manifests, manifests: Manifests): Manifests {
  const notes: FieldNote[] = [];
  requireSamePriorities(old, manifests);
  const known = new Map(old.workloads.map((workload) => [idOf(workload), workload]));
  const workloads = manifests.workloads.flatMap((workload) => {
    const running = known.get(idOf(workload));
    if (running) return replace(running, workload, notes);
    if (!workload.paused) return workload;
    notes.push(noteOn(workload, 'spec.paused', 'is new and paused, so it does not get any pod'));
    return [];
  });
  const wanted = new Set(manifests.workloads.map(idOf));
  const deleted = old.workloads.filter((workload) => !wanted.has(idOf(workload)));
  notes.push(
    ...deleted.map((workload) => noteOn(workload, '', reasonOf(workload, manifests.workloads, known))),
  );
  notes.push(...deletedObjects(old, manifests));
  return {
    ...manifests,
    workloads: [...workloads, ...deleted.map(leftOver)],
    notes: [...manifests.notes, ...notes],
    before: old,
  };
}

/** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/apis/scheduling/validation/validation.go ValidatePriorityClassUpdate */
function requireSamePriorities(old: Manifests, manifests: Manifests): void {
  for (const { name, value, preemptionPolicy } of manifests.priorityClasses) {
    const running = old.priorityClasses.find((other) => other.name === name);
    if (!running || (running.value === value && running.preemptionPolicy === preemptionPolicy)) continue;
    throw new InputError(
      `PriorityClass/${name}: the API server refuses to change value and preemptionPolicy; give the new one another name`,
    );
  }
}

function replace(running: Workload, workload: Workload, notes: FieldNote[]): Workload {
  const { kind, title, written, template, strategy, maxSurge } = workload;
  const id = `${kind}/${title}`;
  const fixed = Object.keys(written.fixed).filter(
    (field) => written.fixed[field] !== running.written.fixed[field],
  );
  if (kind === 'StatefulSet' && workload.parallel !== running.parallel) fixed.push('podManagementPolicy');
  if (fixed.length > 0) {
    throw new InputError(
      `${id}: the API server refuses to change spec.${fixed.join(' and spec.')} of an object that exists; ` +
        'delete it and create it again, or give the new one another name',
    );
  }
  const isSameText = written.template === running.written.template;
  const isSameTemplate = JSON.stringify(template) === JSON.stringify(running.template);
  if (kind === 'Pod') {
    if (isSameTemplate) return workload;
    throw new InputError(`${id}: a Pod cannot change; delete it and create it again`);
  }
  if (isSameText) {
    if (!isSameTemplate) {
      const reason =
        'the defaults of a LimitRange changed; here the pods that run already have the new ones, too';
      notes.push(noteOn(workload, 'spec.template', reason));
    }
    return workload;
  }
  const isSurgingDaemon = kind === 'DaemonSet' && strategy === 'RollingUpdate' && maxSurge.value > 0;
  if (kind === 'ReplicaSet' || isSurgingDaemon) {
    const reason =
      kind === 'ReplicaSet'
        ? 'only pods that come later get a new template; here all of them have the old one'
        : 'a rollout of a DaemonSet with maxSurge is not modelled; here all pods keep the old template';
    notes.push(noteOn(workload, 'spec.template', reason));
    return { ...workload, template: running.template };
  }
  return { ...workload, oldTemplate: running.template };
}

/** Only the pods are left of a workload that the new manifests do not have. */
function leftOver(workload: Workload): Workload {
  return { ...workload, kind: 'Pod', deletedKind: workload.kind, replicas: 0 };
}

const DELETED =
  'is only in the old manifests, so here it goes away with the change; a plain `kubectl apply` keeps it';

function reasonOf(deleted: Workload, workloads: Workload[], known: ReadonlyMap<string, Workload>): string {
  const heir = workloads.find(
    (workload) =>
      !known.has(idOf(workload)) &&
      workload.kind === deleted.kind &&
      workload.namespace === deleted.namespace &&
      workload.written.fixed.selector === deleted.written.fixed.selector,
  );
  return heir
    ? `${DELETED}. ${heir.kind}/${heir.title} has the same selector, but a new name means a new object, not a rollout`
    : DELETED;
}

function deletedObjects(old: Manifests, manifests: Manifests): FieldNote[] {
  const lists = [
    ['services', 'Service'],
    ['budgets', 'PodDisruptionBudget'],
    ['autoscalers', 'HorizontalPodAutoscaler'],
    ['quotas', 'ResourceQuota'],
  ] as const;
  return lists.flatMap(([list, kind]) => {
    const isLeft = ({ namespace, name }: { namespace: string; name: string }) =>
      manifests[list].some((other) => other.namespace === namespace && other.name === name);
    return old[list]
      .filter((object) => !isLeft(object))
      .map((object) => noteOn({ ...object, kind }, '', DELETED));
  });
}

function noteOn(
  { kind, name, namespace, source }: Pick<Workload, 'name' | 'namespace' | 'source'> & { kind: string },
  path: string,
  reason: string,
): FieldNote {
  return { object: `${kind}/${name}`, namespace, path, reason, source };
}

function idOf({ kind, namespace, name }: Workload): string {
  return `${kind}/${namespace}/${name}`;
}
