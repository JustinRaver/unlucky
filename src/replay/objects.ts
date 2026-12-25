import { asArray, asRecord, type Json, type JsonRecord } from '../manifest/access.ts';
import { readObjects, type SourceFile } from '../manifest/parse.ts';
import type { Requirement } from '../manifest/selector.ts';
import type { NodeSpec, PodTemplate } from '../manifest/types.ts';
import type { ModelWorkload } from '../model/world.ts';
import type { KubeObject } from './api.ts';
import { GATE, HOLD_SECONDS, MARK } from './stages.ts';

/** In the order in which a cluster needs them. */
const APPLIED_KINDS = [
  'Namespace',
  'PriorityClass',
  'LimitRange',
  'ResourceQuota',
  'Service',
  'PodDisruptionBudget',
  'HorizontalPodAutoscaler',
  'Deployment',
  'StatefulSet',
  'DaemonSet',
  'ReplicaSet',
  'Pod',
];
const WITH_TEMPLATE = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet']);

/** Only what the scheduler and the controllers look at; volumes, accounts and probes need a real machine. */
const POD_FIELDS = [
  'overhead',
  'nodeName',
  'nodeSelector',
  'affinity',
  'tolerations',
  'topologySpreadConstraints',
  'priorityClassName',
  'preemptionPolicy',
];

/** The objects of the manifests that matter to the model, ready for the API server of a kwok cluster. */
export function clusterObjects(files: SourceFile[], { gated } = { gated: false }, version = 0): KubeObject[] {
  const objects = files.flatMap(readObjects).map(({ json }) => json);
  const prepared = APPLIED_KINDS.flatMap((kind) =>
    objects.filter((object) => object.kind === kind).map((object) => prepare(object, gated)),
  );
  return [...prepared.flatMap((object) => runtimeClass(object, version)), ...prepared];
}

/** What an apply writes over a workload that exists; a new template is the version 1 of this workload. */
export function changedSpec(
  { spec, metadata }: KubeObject,
  old: KubeObject,
  { spec: workload }: ModelWorkload,
  { files, replicas }: { files: SourceFile[]; replicas: number },
): object {
  const template = (workload.oldTemplate ? spec : old.spec)!.template as KubeObject;
  const marks = workload.oldTemplate ? { [MARK.revision]: '1' } : null;
  const isPaused = pausedDeployments(files).some(
    (one) => one.metadata.name === metadata.name && one.metadata.namespace === metadata.namespace,
  );
  return {
    ...spec,
    ...(workload.kind === 'DaemonSet' ? {} : { replicas }),
    ...(isPaused ? { paused: true } : {}),
    template: marks ? { ...template, metadata: { ...template.metadata, annotations: marks } } : template,
  };
}

/**
 * A Deployment that is paused from its birth on never gets a pod. The model means one that ran before somebody
 * paused it, so `clusterObjects` leaves the pause out and these get it when their pods exist.
 */
export function pausedDeployments(files: SourceFile[]): KubeObject[] {
  return files
    .flatMap(readObjects)
    .map(({ json }) => json as unknown as KubeObject)
    .filter(({ kind, spec }) => kind === 'Deployment' && spec?.paused === true);
}

/** The API server takes an overhead only together with a RuntimeClass that has the same one. */
function runtimeClass({ kind, metadata, spec }: KubeObject, version: number): KubeObject[] {
  const template =
    kind === 'Pod' ? { spec } : (spec?.template as { spec?: Record<string, unknown> } | undefined);
  if (!template?.spec?.overhead) return [];
  const parts = [metadata.namespace ?? 'default', kind!.toLowerCase(), metadata.name, `v${version}`];
  const name = `overhead-${parts.join('-')}`;
  const { overhead } = template.spec;
  template.spec.runtimeClassName = name;
  return [
    {
      apiVersion: 'node.k8s.io/v1',
      kind: 'RuntimeClass',
      metadata: { name },
      handler: 'none',
      overhead: { podFixed: overhead },
    } as KubeObject,
  ];
}

/**
 * Takes the rules out of a pod that the model counts as fulfilled, because the nodes are invented: see
 * `relaxNodeRules`. `template` is what the model kept.
 */
export function relaxPod(spec: Record<string, unknown>, template: PodTemplate, nodes: NodeSpec[]): void {
  if (!nodes.every(({ invented }) => invented)) return;
  spec.nodeSelector = template.nodeSelector;
  if (template.nodeName === null) delete spec.nodeName;
  const affinity = asRecord(spec.affinity as Json | undefined, 'affinity');
  const nodeAffinity = asRecord(affinity.nodeAffinity, 'nodeAffinity');
  delete nodeAffinity[REQUIRED];
  if (template.nodeAffinity) {
    nodeAffinity[REQUIRED] = { nodeSelectorTerms: template.nodeAffinity.map(nodeTerm) };
  }
  const isKnown = (entry: Json) => {
    const { topologyKey } = asRecord(entry, 'term');
    return nodes.some(({ labels }) => String(topologyKey) in labels);
  };
  for (const kind of ['podAffinity', 'podAntiAffinity']) {
    const rules = asRecord(affinity[kind], kind);
    if (rules[REQUIRED]) rules[REQUIRED] = asArray(rules[REQUIRED], kind).filter(isKnown);
  }
  if (spec.affinity) spec.affinity = { ...affinity, nodeAffinity };
  spec.topologySpreadConstraints = asArray(
    spec.topologySpreadConstraints as Json | undefined,
    'topologySpreadConstraints',
  ).filter((entry) => isKnown(entry) || asRecord(entry, 'constraint').whenUnsatisfiable === 'ScheduleAnyway');
  for (const list of [spec.containers, spec.initContainers] as (Json | undefined)[]) {
    for (const container of asArray(list, 'containers')) {
      const resources = asRecord(asRecord(container, 'container').resources, 'resources');
      for (const amounts of [resources.requests, resources.limits]) {
        const record = asRecord(amounts, 'amounts');
        for (const name of Object.keys(record)) if (!(name in template.requests)) delete record[name];
      }
    }
  }
}

const REQUIRED = 'requiredDuringSchedulingIgnoredDuringExecution';

function nodeTerm(requirements: Requirement[]): JsonRecord {
  const isField = ({ key }: Requirement) => key === 'metadata.name';
  const render = (own: Requirement[]): Json =>
    own.map(({ key, operator, values }) => ({ key, operator, ...(values.length > 0 ? { values } : {}) }));
  return {
    matchExpressions: render(requirements.filter((one) => !isField(one))),
    matchFields: render(requirements.filter(isField)),
  };
}

/** A node without limits has all of the `resources` that some pod asks for. */
export function clusterNode(
  { name, labels, taints, allocatable, unschedulable }: NodeSpec,
  wanted: string[] = [],
): KubeObject {
  const room = allocatable ?? {};
  const amount = (key: string, unit: string, unlimited: string) =>
    room[key] === undefined || room[key] === Infinity ? unlimited : `${room[key]}${unit}`;
  const isCore = (key: string) => ['cpu', 'memory', 'pods', 'ephemeral-storage'].includes(key);
  const extra = allocatable
    ? Object.entries(room).map(([key, value]) => [key, String(value)])
    : wanted.map((key) => [key, '10k']);
  const resources = {
    ...Object.fromEntries(extra.filter(([key]) => !isCore(key!))),
    cpu: amount('cpu', 'm', '10k'),
    memory: amount('memory', '', '1Pi'),
    pods: amount('pods', '', '10k'),
    'ephemeral-storage': amount('ephemeral-storage', '', '1Pi'),
  };
  return {
    apiVersion: 'v1',
    kind: 'Node',
    metadata: { name, labels: { ...labels } },
    spec: { taints, unschedulable },
    status: { allocatable: resources, capacity: resources },
  };
}

/** The mark on the pod template that makes a new version, and that says whether it ever becomes ready. */
export function versionMarks(revision: number, broken: boolean): Record<string, string | null> {
  return { [MARK.revision]: String(revision), [MARK.broken]: broken ? 'true' : null };
}

function prepare(object: JsonRecord, gated: boolean): KubeObject {
  const { name, namespace, labels, annotations } = asRecord(object.metadata, 'metadata');
  const kind = String(object.kind);
  const metadata: JsonRecord = {
    name: name!,
    ...(namespace ? { namespace } : {}),
    ...(labels ? { labels } : {}),
  };
  const { status: _, ...rest } = object;
  if (WITH_TEMPLATE.has(kind)) {
    const { paused: _, ...spec } = asRecord(object.spec, 'spec');
    return {
      ...rest,
      metadata,
      spec: {
        ...spec,
        ...(gated ? holdAvailability(spec) : {}),
        template: prepareTemplate(asRecord(spec.template, 'template'), gated),
      },
    } as unknown as KubeObject;
  }
  if (kind === 'Pod') {
    const template = prepareTemplate(
      {
        metadata: { ...metadata, ...(annotations ? { annotations } : {}) },
        spec: object.spec!,
      },
      gated,
    );
    return {
      ...rest,
      ...template,
      metadata: { ...metadata, ...asRecord(template.metadata, 'metadata') },
    } as unknown as KubeObject;
  }
  return { ...rest, metadata } as unknown as KubeObject;
}

/** Longer than any replay: only the replay says when a pod has been ready for long enough; see `Driver.age`. */
function holdAvailability(spec: JsonRecord): JsonRecord {
  if (!spec.minReadySeconds) return {};
  return { minReadySeconds: HOLD_SECONDS, progressDeadlineSeconds: 2 * HOLD_SECONDS };
}

function prepareTemplate(template: JsonRecord, gated: boolean): JsonRecord {
  const metadata = asRecord(template.metadata, 'template.metadata');
  const spec = asRecord(template.spec, 'template.spec');
  return {
    metadata: { labels: metadata.labels ?? {}, annotations: { [MARK.revision]: '0' } },
    spec: {
      ...Object.fromEntries(
        POD_FIELDS.filter((field) => field in spec).map((field) => [field, spec[field]!]),
      ),
      ...(gated && !spec.nodeName ? { schedulingGates: [{ name: GATE }] } : {}),
      // The real default of 30 seconds would only make a deletion on a dead machine look slow. With gates the replay
      // says when a pod has stopped, and its grace period must not end before.
      terminationGracePeriodSeconds: gated ? HOLD_SECONDS : 1,
      containers: asArray(spec.containers, 'containers').map(prepareContainer),
      ...(spec.initContainers
        ? { initContainers: asArray(spec.initContainers, 'initContainers').map(prepareContainer) }
        : {}),
    },
  };
}

function prepareContainer(input: Json): JsonRecord {
  const { name, image, resources, restartPolicy } = asRecord(input, 'container');
  return {
    name: name ?? 'main',
    image: image ?? 'registry.example/none',
    ...(resources ? { resources } : {}),
    ...(restartPolicy ? { restartPolicy } : {}),
  };
}
