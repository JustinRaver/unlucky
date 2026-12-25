import type { Random } from './generate.ts';
import {
  type Json,
  type Made,
  makeContainers,
  makePlacement,
  makeStrategy,
  makeTolerations,
  type Setting,
} from './workload.ts';

const DISK = 'disk';

/**
 * Other manifests for the same objects: templates with other rules and requests, other sizes, strategies and budgets.
 * `null` when nothing changed.
 */
export function changeObjects(
  random: Random,
  setting: Setting,
  workloads: Made[],
  objects: Json[],
  makeBudget: (made: Made) => Json,
): Json[] | null {
  const own = new Map<unknown, Json>();
  const main = random.int(0, workloads.length - 1);
  workloads.forEach((made, index) => {
    if (index !== main && !random.chance(0.25)) return;
    own.set(made.object, changeWorkload(random, setting, made, index));
    const budget = objects.find(
      ({ kind, metadata }) =>
        kind === 'PodDisruptionBudget' &&
        (metadata as Json).name === made.name &&
        (metadata as Json).namespace === made.namespace,
    );
    if (budget && random.chance(0.15)) own.set(budget, makeBudget(made));
  });
  const changed = objects.map((object) => own.get(object) ?? object);
  return JSON.stringify(changed) === JSON.stringify(objects) ? null : changed;
}

function changeWorkload(random: Random, setting: Setting, made: Made, index: number): Json {
  const { kind, object, isPinned } = made;
  if (kind === 'Pod') return object;
  const spec = object.spec as Json;
  const template = spec.template as { metadata: { labels: { app: string; tier: string } }; spec: Json };
  // Which policy a StatefulSet has can never change.
  const { podManagementPolicy: _, ...strategy } = makeStrategy(random, kind);
  const { strategy: _old, updateStrategy: _older, ...rest } = spec;
  const hasOtherStrategy = random.chance(0.2);
  // Only pods that come later would get the new template of a ReplicaSet, which the model does not know.
  const keepsTemplate = kind === 'ReplicaSet' || isPinned || random.chance(0.15);
  return {
    ...object,
    spec: {
      ...(hasOtherStrategy ? { ...rest, ...strategy } : spec),
      ...(kind !== 'DaemonSet' && random.chance(0.5) ? { replicas: random.int(1, 4) } : {}),
      template: keepsTemplate
        ? template
        : { ...template, spec: changePod(random, setting, template.spec, template.metadata.labels, index) },
    },
  };
}

function changePod(
  random: Random,
  setting: Setting,
  pod: Json,
  labels: { app: string; tier: string },
  index: number,
): Json {
  const next = { ...pod };
  if (random.chance(0.55)) {
    delete next.affinity;
    delete next.topologySpreadConstraints;
    Object.assign(next, makePlacement(random, setting, labels, index));
  }
  if (random.chance(0.5)) {
    delete next.initContainers;
    delete next.overhead;
    Object.assign(next, makeContainers(random, setting.isTight));
  }
  if (random.chance(0.3)) {
    const { [DISK]: disk, ...selector } = next.nodeSelector as Json;
    next.nodeSelector = disk ? selector : { ...selector, [DISK]: 'ssd' };
  }
  if (random.chance(0.3)) {
    const tolerations = makeTolerations(random);
    delete next.tolerations;
    if (tolerations.length > 0) next.tolerations = tolerations;
  }
  return next;
}
