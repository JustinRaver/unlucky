import { asArray, asRecord, type Json, type JsonRecord } from '../manifest/access.ts';
import { readObjects, type SourceFile } from '../manifest/parse.ts';
import type { NodeSpec } from '../manifest/types.ts';
import type { KubeObject } from './api.ts';
import { GATE, MARK } from './stages.ts';

/** In the order in which a cluster needs them. */
const APPLIED_KINDS = [
  'Namespace',
  'PriorityClass',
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
  'nodeName',
  'nodeSelector',
  'affinity',
  'tolerations',
  'topologySpreadConstraints',
  'priorityClassName',
  'preemptionPolicy',
];

/** The objects of the manifests that matter to the model, ready for the API server of a kwok cluster. */
export function clusterObjects(files: SourceFile[], { gated } = { gated: false }): KubeObject[] {
  const objects = files.flatMap(readObjects).map(({ json }) => json);
  return APPLIED_KINDS.flatMap((kind) =>
    objects.filter((object) => object.kind === kind).map((object) => prepare(object, gated)),
  );
}

export function clusterNode({ name, labels, taints, allocatable, unschedulable }: NodeSpec): KubeObject {
  const room = allocatable ?? {};
  const amount = (key: string, unit: string, unlimited: string) =>
    room[key] === undefined || room[key] === Infinity ? unlimited : `${room[key]}${unit}`;
  const extra = Object.entries(room).filter(([key]) => !['cpu', 'memory', 'pods'].includes(key));
  const resources = {
    cpu: amount('cpu', 'm', '10k'),
    memory: amount('memory', '', '1Pi'),
    pods: amount('pods', '', '10k'),
    ...Object.fromEntries(extra.map(([key, value]) => [key, String(value)])),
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
    const spec = asRecord(object.spec, 'spec');
    return {
      ...rest,
      metadata,
      spec: { ...spec, template: prepareTemplate(asRecord(spec.template, 'template'), gated) },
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
      // The real default of 30 seconds would only make a deletion on a dead machine look slow.
      terminationGracePeriodSeconds: 1,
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
