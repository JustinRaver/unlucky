import { applyOver } from '../check/change.ts';
import type { Manifests, Workload } from '../manifest/types.ts';

/** The changed manifests, applied in one step to a cluster that runs the old ones. `changed` can be a part of `old`. */
export function applied(old: Manifests, changed: Manifests): Manifests {
  const rollouts = new Set(restarted(old, changed));
  const wanted = new Map(changed.workloads.map((workload) => [idOf(workload), workload]));
  return applyOver(
    {
      ...old,
      workloads: old.workloads.flatMap((workload) => {
        const next = wanted.get(idOf(workload));
        // The steps by hand for these two keep the pods and their number.
        const { parallel, replicasInManifest } = next ?? workload;
        return next ? { ...workload, parallel, replicasInManifest } : [];
      }),
    },
    {
      ...changed,
      workloads: changed.workloads.map((workload) =>
        rollouts.has(workload)
          ? { ...workload, written: { ...workload.written, template: JSON.stringify(workload.template) } }
          : workload,
      ),
    },
  );
}

/** What runs before the change that these manifests bring starts to run with a change of the fix, too. */
export function keepOldTemplates(current: Manifests, changed: Manifests): Manifests {
  if (!current.before) return changed;
  const running = new Map(current.before.workloads.map((workload) => [idOf(workload), workload.template]));
  const rollouts = new Set(restarted(current, changed));
  const workloads = changed.workloads.map((workload) => {
    const oldTemplate = workload.oldTemplate ?? running.get(idOf(workload));
    return oldTemplate && rollouts.has(workload) ? { ...workload, oldTemplate } : workload;
  });
  return { ...changed, workloads };
}

/** The manifests as if they ran already. */
export function atRest({ before: _, ...manifests }: Manifests): Manifests {
  const workloads = manifests.workloads
    .filter(({ deletedKind }) => !deletedKind)
    .map(({ oldTemplate: _, ...workload }) => workload);
  return { ...manifests, workloads };
}

/** Everything of the change except the numbers of pods; `null` when it does not change any or nothing else. */
export function withOldSizes(old: Manifests, changed: Manifests): Manifests | null {
  const known = new Map(old.workloads.map((workload) => [idOf(workload), workload]));
  const workloads = changed.workloads.map((workload) => {
    const { replicas = workload.replicas } = known.get(idOf(workload)) ?? {};
    return workload.replicas === replicas ? workload : { ...workload, replicas };
  });
  const autoscalers = changed.autoscalers.map(
    (own) =>
      old.autoscalers.find((other) => own.namespace === other.namespace && own.name === other.name) ?? own,
  );
  const isResized = [
    ...workloads.map((workload, index) => workload !== changed.workloads[index]),
    ...autoscalers.map(({ minReplicas }, index) => minReplicas !== changed.autoscalers[index]!.minReplicas),
  ].includes(true);
  const hasRollout = changed.before
    ? changed.workloads.some(({ oldTemplate }) => oldTemplate)
    : restarted(old, changed).length > 0;
  return isResized && hasRollout ? { ...changed, workloads, autoscalers } : null;
}

/** For a change that gets stuck in one step, but not when the numbers of pods come after the rollout. */
export function describeTwoSteps(first: Manifests, last: Manifests): string[] {
  const resized = first.workloads.flatMap((workload, index) => {
    const { replicas } = last.workloads[index]!;
    return replicas === workload.replicas
      ? []
      : { workload, field: 'replicas', from: workload.replicas, to: replicas };
  });
  const rescaled = first.autoscalers.flatMap((autoscaler, index) => {
    const { minReplicas } = last.autoscalers[index]!;
    const workload = first.workloads.find(
      ({ kind, namespace, name }) =>
        kind === autoscaler.targetKind &&
        namespace === autoscaler.namespace &&
        name === autoscaler.targetName,
    );
    if (!workload || minReplicas === autoscaler.minReplicas) return [];
    return { workload, field: 'minReplicas', from: autoscaler.minReplicas, to: minReplicas };
  });
  return [...resized, ...rescaled].flatMap(
    ({ workload: { kind, namespace, name, title }, field, from, to }) => {
      const target = `${kind.toLowerCase()}/${name}${namespace === 'default' ? '' : ` -n ${namespace}`}`;
      return [
        `Apply everything with ${field}: ${from} for ${kind}/${title}, as it is now. In one step with the new number ` +
          'the rollout can get stuck, because the old pods may leave no place for the new ones.',
        `Wait until \`kubectl rollout status ${target}\` says that the rollout is complete, then apply ${field}: ${to}.`,
      ];
    },
  );
}

/** Workloads whose pods a change replaces. */
export function restarted(old: Manifests, changed: Manifests): Workload[] {
  const templates = new Map(old.workloads.map((workload) => [idOf(workload), workload.template]));
  return changed.workloads.filter((workload) => workload.template !== templates.get(idOf(workload)));
}

export function idOf({ kind, namespace, name }: Workload): string {
  return `${kind}/${namespace}/${name}`;
}
