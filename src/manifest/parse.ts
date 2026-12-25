import {
  isMap,
  isSeq,
  LineCounter,
  parseAllDocuments,
  visit,
  type Document,
  type Node as YamlNode,
} from 'yaml';
import { rejectOldVersion } from './versions.ts';
import { asArray, asChoice, asCount, asRecord, asStringMap, type Json, type JsonRecord } from './access.ts';
import { InputError } from './errors.ts';
import { findUnknownFields, KINDS_NOT_MODELLED, KNOWN_FIELDS } from './fields.ts';
import { parseNode } from './cluster.ts';
import { applyLimitRanges, parseLimitRange, type LimitRule } from './limits.ts';
import { parsePodTemplate } from './pod.ts';
import { formatIntOrPercent, parseIntOrPercent, parseResource } from './quantity.ts';
import { matches, parseLabelSelector } from './selector.ts';
import type { Manifests, Workload, WorkloadKind } from './types.ts';

export interface SourceFile {
  name: string;
  text: string;
  /** Nobody named this file, so one without a Kubernetes object is skipped and not refused. */
  found?: boolean;
}

export interface SourceObject {
  json: JsonRecord;
  source: string;
  line: number;
}

const WORKLOAD_KINDS: readonly string[] = ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Pod'];

/** Without one there is nothing that could go down. */
export function requireWorkload({ workloads }: Manifests): void {
  if (workloads.length > 0) return;
  throw new InputError('the manifests contain no Deployment, StatefulSet, DaemonSet, ReplicaSet or Pod');
}

export function parseManifests(files: SourceFile[]): Manifests {
  const manifests: Manifests = {
    workloads: [],
    services: [],
    budgets: [],
    autoscalers: [],
    quotas: [],
    priorityClasses: [],
    namespaces: new Map(),
    nodes: [],
    notes: [],
    skippedKinds: new Map(),
    skippedFiles: [],
  };
  const limits: LimitRule[] = [];
  for (const file of files) {
    if (file.found && !HAS_KIND.test(file.text)) manifests.skippedFiles.push(file.name);
    else for (const object of readObjects(file)) addObject(manifests, limits, object);
  }
  applyLimitRanges(manifests, limits);
  rejectDuplicates(manifests);
  nameNamespaces(manifests);
  return manifests;
}

/** Writes the namespace into the title of every object whose name exists in several namespaces. */
function nameNamespaces({ workloads, services, budgets, autoscalers, quotas }: Manifests): void {
  const objects = [...workloads, ...services, ...budgets, ...autoscalers, ...quotas];
  const namespaces = new Map<string, Set<string>>();
  for (const { name, namespace } of objects) {
    namespaces.set(name, (namespaces.get(name) ?? new Set()).add(namespace));
  }
  for (const object of objects) {
    if (namespaces.get(object.name)!.size > 1) object.title = `${object.namespace}/${object.name}`;
  }
}

/** In YAML at the start of a line, in JSON anywhere. */
const HAS_KIND = /^kind\s*:|"kind"\s*:/m;

export function readObjects(file: SourceFile): SourceObject[] {
  if (file.found && !HAS_KIND.test(file.text)) return [];
  const lines = new LineCounter();
  const objects: SourceObject[] = [];
  for (const document of parseAllDocuments(file.text, { lineCounter: lines, merge: true })) {
    const problem = document.errors?.[0];
    if (file.text.includes('{{') && (problem || hasTemplate(document))) throw helmTemplate(file.name);
    if (problem) throw new InputError(`${file.name}: ${problem.message}`);
    const lineOf = (node: YamlNode | null) => lines.linePos(node?.range?.[0] ?? 0).line;
    const json = document.toJS() as Json;
    if (json === null) continue;
    if (typeof json !== 'object') throw new InputError(`${file.name}: a document is not a Kubernetes object`);
    if (Array.isArray(json) || !json.kind) {
      throw new InputError(
        `${file.name}:${lineOf(document.contents)}: a document has no "kind"; is it a manifest?`,
      );
    }
    if (!String(json.kind).endsWith('List') || !Array.isArray(json.items)) {
      objects.push({ json, source: file.name, line: lineOf(document.contents) });
      continue;
    }
    const items = isMap(document.contents) ? document.contents.get('items', true) : null;
    json.items.forEach((item, index) => {
      const node = isSeq(items) ? (items.items[index] as YamlNode) : null;
      objects.push({ json: asRecord(item, file.name), source: file.name, line: lineOf(node) });
    });
  }
  return objects;
}

/** Unquoted, `{{ .Values.x }}` is a map whose key is a map; no Kubernetes object has such a key. */
function hasTemplate(document: Document): boolean {
  let found = false;
  visit(document, {
    Pair(_, { key }) {
      if (!isMap(key) && !isSeq(key)) return undefined;
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}

function helmTemplate(name: string): InputError {
  return new InputError(`${name} is a Helm template; render it first: helm template <chart> | unlucky -`);
}

function addObject(manifests: Manifests, limits: LimitRule[], { json, source, line }: SourceObject): void {
  const kind = String(json.kind ?? '');
  const metadata = asRecord(json.metadata, `${source}: metadata`);
  const name = String(metadata.name ?? metadata.generateName ?? '');
  const namespace = String(metadata.namespace ?? 'default');
  const label = `${kind}/${name}`;
  if (name.includes('{{')) throw helmTemplate(source);
  // Helm creates these around an installation and deletes them again.
  if (asRecord(metadata.annotations, `${label} annotations`)['helm.sh/hook'] !== undefined) {
    const hook = `${kind} (Helm hook)`;
    manifests.skippedKinds.set(hook, (manifests.skippedKinds.get(hook) ?? 0) + 1);
    return;
  }
  if (!KNOWN_FIELDS[kind]) {
    manifests.skippedKinds.set(kind, (manifests.skippedKinds.get(kind) ?? 0) + 1);
    const reason = KINDS_NOT_MODELLED[kind];
    if (reason) manifests.notes.push({ object: label, namespace, path: '', reason, source });
    return;
  }
  if (!name) throw new InputError(`${source}:${line}: ${kind} without metadata.name`);
  rejectOldVersion(kind, String(json.apiVersion ?? ''), `${source}:${line}: ${label}`);
  for (const note of findUnknownFields(kind, json)) {
    manifests.notes.push({ object: label, namespace, source, ...note });
  }

  const spec = asRecord(json.spec, `${label} spec`);
  const base = { namespace, name, title: name, source, line };
  const at = `${label} spec`;
  switch (kind) {
    case 'Service': {
      const selector = asStringMap(spec.selector, `${at}.selector`);
      // Without a selector somebody else manages the endpoints.
      if (Object.keys(selector).length > 0) manifests.services.push({ ...base, selector, standsFor: null });
      return;
    }
    case 'PodDisruptionBudget':
      if ((spec.minAvailable ?? null) !== null && (spec.maxUnavailable ?? null) !== null) {
        throw new InputError(
          `${source}:${line}: ${label} has both minAvailable and maxUnavailable, which the API server rejects`,
        );
      }
      manifests.budgets.push({
        ...base,
        selector: parseLabelSelector(spec.selector, `${at}.selector`),
        minAvailable: optional(spec.minAvailable, (value) => parseIntOrPercent(value, `${at}.minAvailable`)),
        maxUnavailable: optional(spec.maxUnavailable, (value) =>
          parseIntOrPercent(value, `${at}.maxUnavailable`),
        ),
        alwaysAllowUnhealthy:
          asChoice(
            spec.unhealthyPodEvictionPolicy,
            ['IfHealthyBudget', 'AlwaysAllow'],
            'IfHealthyBudget',
            `${at}.unhealthyPodEvictionPolicy`,
          ) === 'AlwaysAllow',
      });
      return;
    case 'HorizontalPodAutoscaler': {
      const target = asRecord(spec.scaleTargetRef, `${at}.scaleTargetRef`);
      const minReplicas = asCount(spec.minReplicas, 1, `${at}.minReplicas`);
      const maxReplicas = asCount(spec.maxReplicas, 0, `${at}.maxReplicas`);
      if (maxReplicas < minReplicas) throw new InputError(`${at}: maxReplicas is less than minReplicas`);
      manifests.autoscalers.push({
        ...base,
        targetKind: String(target.kind ?? ''),
        targetName: String(target.name ?? ''),
        minReplicas,
        maxReplicas,
        mayScaleDown: !isDisabled(spec, 'scaleDown', at),
        mayScaleUp: !isDisabled(spec, 'scaleUp', at),
      });
      return;
    }
    case 'LimitRange':
      limits.push(...parseLimitRange(spec, namespace, name, at));
      return;
    case 'ResourceQuota':
      manifests.quotas.push({
        ...base,
        hard: parseQuota(asRecord(spec.hard, `${at}.hard`), manifests, base),
      });
      return;
    case 'PriorityClass':
      manifests.priorityClasses.push({
        name,
        value: Number(json.value ?? 0),
        globalDefault: json.globalDefault === true,
        preemptionPolicy: asChoice(
          json.preemptionPolicy,
          ['PreemptLowerPriority', 'Never'],
          'PreemptLowerPriority',
          label,
        ),
      });
      return;
    case 'Namespace':
      manifests.namespaces.set(name, {
        'kubernetes.io/metadata.name': name,
        ...asStringMap(metadata.labels, label),
      });
      return;
    case 'Node':
      manifests.nodes.push(parseNode(json));
      return;
  }
  if (WORKLOAD_KINDS.includes(kind)) {
    manifests.workloads.push(parseWorkload(kind as WorkloadKind, base, metadata, spec, at));
  }
}

/** The other settings of `behavior` only make the autoscaler slower: horizontal.go calculateScaleUpLimitWithScalingRules */
function isDisabled(spec: JsonRecord, direction: 'scaleUp' | 'scaleDown', at: string): boolean {
  const behavior = asRecord(spec.behavior, `${at}.behavior`);
  return asRecord(behavior[direction], `${at}.behavior.${direction}`).selectPolicy === 'Disabled';
}

function parseQuota(
  hard: JsonRecord,
  manifests: Manifests,
  { namespace, name, source }: { namespace: string; name: string; source: string },
): Record<string, number> {
  const known: Record<string, number> = {};
  for (const [key, amount] of Object.entries(hard)) {
    const resource = key === 'count/pods' ? 'pods' : key.replace(/^requests\./, '');
    if (resource === 'pods' || resource === 'cpu' || resource === 'memory') {
      const parsed = parseResource(resource, amount, `ResourceQuota/${name} ${key}`);
      known[resource] = Math.min(known[resource] ?? Infinity, parsed);
    } else {
      manifests.notes.push({
        object: `ResourceQuota/${name}`,
        namespace,
        path: `spec.hard.${key}`,
        reason: 'the model knows quotas only for pods and for requests of cpu and memory',
        source,
      });
    }
  }
  return known;
}

function parseWorkload(
  kind: WorkloadKind,
  base: { namespace: string; name: string; title: string; source: string; line: number },
  metadata: JsonRecord,
  spec: JsonRecord,
  at: string,
): Workload {
  const bare = kind === 'Pod';
  const template = bare ? { metadata, spec } : asRecord(spec.template, `${at}.template`);
  const templateSpec = asRecord(template.spec as Json, `${at}.template.spec`);
  if (asArray(templateSpec.containers, `${at}.containers`).length === 0) {
    throw new InputError(`${base.source}:${base.line}: ${at.replace(' spec', '')} has no containers`);
  }
  const pod = parsePodTemplate(
    asRecord(template.metadata as Json, `${at}.template.metadata`),
    templateSpec,
    at,
  );
  if (!bare) {
    const selector = parseLabelSelector(spec.selector, `${at}.selector`);
    if (!matches(selector, pod.labels) || selector!.length === 0) {
      throw new InputError(
        `${base.source}:${base.line}: ${at}.selector does not match the labels of the pod template`,
      );
    }
  }
  const strategy = asRecord(spec[kind === 'Deployment' ? 'strategy' : 'updateStrategy'], `${at}.strategy`);
  const rolling = asRecord(strategy.rollingUpdate, `${at}.rollingUpdate`);
  // https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/apis/apps/v1/defaults.go
  const [surge, unavailable] = kind === 'Deployment' ? ['25%', '25%'] : [0, 1];
  const maxSurge = parseIntOrPercent(rolling.maxSurge ?? surge, `${at}.maxSurge`);
  const maxUnavailable = parseIntOrPercent(rolling.maxUnavailable ?? unavailable, `${at}.maxUnavailable`);
  // https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/apis/apps/validation/validation.go
  const isRolling = strategy.type === undefined || strategy.type === 'RollingUpdate';
  if (isRolling && (kind === 'Deployment' || kind === 'DaemonSet')) {
    const both = maxSurge.value > 0 && maxUnavailable.value > 0;
    if (maxSurge.value + maxUnavailable.value === 0 || (kind === 'DaemonSet' && both)) {
      throw new InputError(
        `${base.source}:${base.line}: ${at.replace(' spec', '')} has maxSurge ${formatIntOrPercent(maxSurge)} and ` +
          `maxUnavailable ${formatIntOrPercent(maxUnavailable)}, which the API server rejects: ` +
          (both ? 'only one of them may be above 0 for a DaemonSet' : 'one of them must be above 0'),
      );
    }
  }
  return {
    ...base,
    kind,
    replicas: bare ? 1 : asCount(spec.replicas, 1, `${at}.replicas`),
    replicasInManifest: spec.replicas !== undefined && spec.replicas !== null,
    template: pod,
    written: {
      template: sortedText(bare ? spec : (spec.template ?? null)),
      fixed: Object.fromEntries(
        (FIXED_FIELDS[kind] ?? []).map((field) => [field, sortedText(spec[field] ?? null)]),
      ),
    },
    selectorLabels: asStringMap(asRecord(spec.selector, `${at}.selector`).matchLabels, `${at}.matchLabels`),
    minReadySeconds: asCount(spec.minReadySeconds, 0, `${at}.minReadySeconds`),
    strategy:
      kind === 'Deployment'
        ? asChoice(strategy.type, ['RollingUpdate', 'Recreate'], 'RollingUpdate', `${at}.strategy.type`)
        : kind === 'StatefulSet' || kind === 'DaemonSet'
          ? asChoice(
              strategy.type,
              ['RollingUpdate', 'OnDelete'],
              'RollingUpdate',
              `${at}.updateStrategy.type`,
            )
          : 'None',
    maxSurge,
    maxUnavailable,
    paused: spec.paused === true,
    parallel:
      asChoice(
        spec.podManagementPolicy,
        ['OrderedReady', 'Parallel'],
        'OrderedReady',
        `${at}.podManagementPolicy`,
      ) === 'Parallel',
    partition: asCount(rolling.partition, 0, `${at}.partition`),
  };
}

function optional<T>(value: Json | undefined, parse: (value: Json) => T): T | null {
  return value === undefined || value === null ? null : parse(value);
}

function rejectDuplicates(manifests: Manifests): void {
  const seen = new Map<string, string>();
  const named = [
    ...manifests.workloads,
    ...manifests.services.map((service) => ({ ...service, kind: 'Service' })),
    ...manifests.budgets.map((budget) => ({ ...budget, kind: 'PodDisruptionBudget' })),
    ...manifests.autoscalers.map((autoscaler) => ({ ...autoscaler, kind: 'HorizontalPodAutoscaler' })),
  ];
  for (const { kind, namespace, name, source, line } of named) {
    const key = `${kind} ${namespace}/${name}`;
    const place = `${source}:${line}`;
    if (seen.has(key)) throw new InputError(`${key} exists two times: ${seen.get(key)} and ${place}`);
    seen.set(key, place);
  }
}

/** The API server refuses to change these; `podManagementPolicy` has a default, so its value is compared. */
const FIXED_FIELDS: Partial<Record<WorkloadKind, string[]>> = {
  Deployment: ['selector'],
  ReplicaSet: ['selector'],
  DaemonSet: ['selector'],
  StatefulSet: ['selector', 'serviceName', 'volumeClaimTemplates'],
};

function sortedText(value: Json): string {
  return JSON.stringify(value, (_, part: Json) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );
}
