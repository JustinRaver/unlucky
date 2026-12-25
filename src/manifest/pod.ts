import {
  asArray,
  asChoice,
  asCount,
  asRecord,
  asString,
  asStringMap,
  type Json,
  type JsonRecord,
} from './access.ts';
import { InputError } from './errors.ts';
import { parseResource } from './quantity.ts';
import { parseLabelSelector, parseNodeRequirements, type Requirement } from './selector.ts';
import type {
  ContainerResources,
  PodAffinityTerm,
  PodTemplate,
  Resources,
  SpreadConstraint,
  Toleration,
} from './types.ts';

/** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/util/pod_resources.go */
const SCORING_DEFAULTS = { cpu: 100, memory: 200 * 1024 * 1024 };

export function parsePodTemplate(metadata: JsonRecord, spec: JsonRecord, where: string): PodTemplate {
  const affinity = asRecord(spec.affinity, `${where}.affinity`);
  const nodeAffinity = asRecord(affinity.nodeAffinity, `${where}.affinity.nodeAffinity`);
  const required = nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution;
  const overhead = parseAmounts(spec.overhead, `${where}.overhead`);
  return {
    labels: asStringMap(metadata.labels, `${where}.labels`),
    ...sizesOf(parseContainers(spec, where), overhead),
    overhead,
    rejection: null,
    nodeName: spec.nodeName ? asString(spec.nodeName, `${where}.nodeName`) : null,
    nodeSelector: asStringMap(spec.nodeSelector, `${where}.nodeSelector`),
    nodeAffinity: required ? nodeTerms(asRecord(required, where).nodeSelectorTerms, where) : null,
    preferredNodes: asArray(nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution, where).map(
      (entry) => {
        const { weight, preference } = asRecord(entry, where);
        return { weight: asCount(weight, 1, where), requirements: nodeTerm(preference, where) };
      },
    ),
    tolerations: asArray(spec.tolerations, `${where}.tolerations`).map((entry) =>
      parseToleration(entry, `${where}.tolerations`),
    ),
    ...parsePodAffinity(affinity, where),
    spread: asArray(spec.topologySpreadConstraints, where).map((entry) =>
      parseSpread(entry, `${where}.topologySpreadConstraints`),
    ),
    priorityClassName: spec.priorityClassName ? String(spec.priorityClassName) : null,
    priority: typeof spec.priority === 'number' ? spec.priority : null,
    preemptionPolicy: spec.preemptionPolicy
      ? asChoice(spec.preemptionPolicy, ['PreemptLowerPriority', 'Never'], 'PreemptLowerPriority', where)
      : null,
  };
}

function parseContainers(spec: JsonRecord, where: string): ContainerResources[] {
  const read = (list: 'containers' | 'initContainers') =>
    asArray(spec[list], `${where}.${list}`).map((entry): ContainerResources => {
      const container = asRecord(entry, where);
      const resources = asRecord(container.resources, `${where}.resources`);
      const limits = parseAmounts(resources.limits, `${where}.resources.limits`);
      const requests = parseAmounts(resources.requests, `${where}.resources.requests`);
      const above = requestAboveLimit(requests, limits);
      if (above) {
        throw new InputError(
          `${where}: a container requests more ${above} than its limit, which Kubernetes rejects`,
        );
      }
      const role = list === 'containers' ? 'main' : container.restartPolicy === 'Always' ? 'sidecar' : 'init';
      return {
        name: String(container.name ?? 'main'),
        role,
        // The API server copies a limit to the request when the request is missing.
        requests: { ...limits, ...requests },
        limits,
      };
    });
  return [...read('containers'), ...read('initContainers')];
}

/** The API server does not accept a pod with such a container. */
export function requestAboveLimit(requests: Resources, limits: Resources): string | undefined {
  return Object.keys(requests).find((name) => requests[name]! > (limits[name] ?? Infinity));
}

export function parseAmounts(input: Json | undefined, where: string): Resources {
  return Object.fromEntries(
    Object.entries(asRecord(input, where)).map(([name, amount]) => [
      name,
      parseResource(name, amount, `${where}.${name}`),
    ]),
  );
}

type Sizes = Pick<PodTemplate, 'containers' | 'requests' | 'scoringRequests'>;

/** What the scheduler counts for a pod with these containers. */
export function sizesOf(containers: ContainerResources[], overhead: Resources): Sizes {
  return {
    containers,
    requests: podTotal(containers, 'requests', overhead, {}),
    scoringRequests: podTotal(containers, 'requests', overhead, SCORING_DEFAULTS),
  };
}

/** https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/#resource-sharing-within-containers */
export function podTotal(
  containers: ContainerResources[],
  field: 'requests' | 'limits',
  overhead: Resources,
  defaults: Resources,
): Resources {
  const total: Record<string, number> = {};
  const add = (target: Record<string, number>, extra: Resources) => {
    for (const [name, amount] of Object.entries(extra)) target[name] = (target[name] ?? 0) + amount;
  };
  const sidecars: Record<string, number> = {};
  const initPeak: Record<string, number> = {};
  for (const container of containers) {
    const own = { ...defaults, ...container[field] };
    if (container.role !== 'init') add(total, own);
    if (container.role === 'sidecar') add(sidecars, own);
    if (container.role !== 'init') continue;
    for (const [name, amount] of Object.entries(own)) {
      initPeak[name] = Math.max(initPeak[name] ?? 0, amount + (sidecars[name] ?? 0));
    }
  }
  for (const [name, amount] of Object.entries(initPeak)) total[name] = Math.max(total[name] ?? 0, amount);
  add(total, overhead);
  return total;
}

function nodeTerms(input: Json | undefined, where: string): Requirement[][] {
  return asArray(input, where)
    .map((term) => nodeTerm(term, where))
    .filter((requirements) => requirements.length > 0);
}

function nodeTerm(input: Json | undefined, where: string): Requirement[] {
  const term = asRecord(input, where);
  return [
    ...parseNodeRequirements(term.matchExpressions, `${where}.matchExpressions`),
    ...parseNodeRequirements(term.matchFields, `${where}.matchFields`),
  ];
}

function parseToleration(input: Json, where: string): Toleration {
  const toleration = asRecord(input, where);
  const seconds = toleration.tolerationSeconds;
  return {
    key: String(toleration.key ?? ''),
    operator: String(toleration.operator || 'Equal'),
    value: String(toleration.value ?? ''),
    effect: String(toleration.effect ?? ''),
    seconds: typeof seconds === 'number' ? Math.max(0, seconds) : null,
  };
}

function parsePodAffinity(affinity: JsonRecord, where: string) {
  const read = (kind: 'podAffinity' | 'podAntiAffinity', list: 'required' | 'preferred') => {
    const at = `${where}.affinity.${kind}`;
    const entries = asRecord(affinity[kind], at)[`${list}DuringSchedulingIgnoredDuringExecution`];
    return asArray(entries, at).map((entry) => {
      if (list === 'required') return parseAffinityTerm(entry, 0, at);
      const weighted = asRecord(entry, at);
      return parseAffinityTerm(weighted.podAffinityTerm, asCount(weighted.weight, 1, at), at);
    });
  };
  return {
    affinity: read('podAffinity', 'required'),
    antiAffinity: read('podAntiAffinity', 'required'),
    preferredAffinity: read('podAffinity', 'preferred'),
    preferredAntiAffinity: read('podAntiAffinity', 'preferred'),
  };
}

function parseAffinityTerm(input: Json | undefined, weight: number, where: string): PodAffinityTerm {
  const term = asRecord(input, where);
  const namespaces = asArray(term.namespaces, where).map(String);
  const namespaceSelector = parseLabelSelector(term.namespaceSelector, `${where}.namespaceSelector`);
  return {
    selector: parseLabelSelector(term.labelSelector, `${where}.labelSelector`),
    topologyKey: asString(term.topologyKey, `${where}.topologyKey`),
    namespaces: namespaces.length > 0 || namespaceSelector ? namespaces : null,
    namespaceSelector,
    matchLabelKeys: asArray(term.matchLabelKeys, where).map(String),
    mismatchLabelKeys: asArray(term.mismatchLabelKeys, where).map(String),
    weight,
  };
}

/** https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/#spread-constraint-definition */
function parseSpread(input: Json, where: string): SpreadConstraint {
  const constraint = asRecord(input, where);
  const maxSkew = asCount(constraint.maxSkew, 0, `${where}.maxSkew`);
  if (maxSkew < 1) throw new InputError(`${where}.maxSkew: must be 1 or more`);
  const policy = (field: string, fallback: 'Honor' | 'Ignore') =>
    asChoice(constraint[field], ['Honor', 'Ignore'], fallback, `${where}.${field}`) === 'Honor';
  return {
    maxSkew,
    topologyKey: asString(constraint.topologyKey, `${where}.topologyKey`),
    hard:
      asChoice(
        constraint.whenUnsatisfiable,
        ['DoNotSchedule', 'ScheduleAnyway'],
        'DoNotSchedule',
        `${where}.whenUnsatisfiable`,
      ) === 'DoNotSchedule',
    selector: parseLabelSelector(constraint.labelSelector, `${where}.labelSelector`),
    minDomains: asCount(constraint.minDomains, 1, `${where}.minDomains`),
    honorAffinity: policy('nodeAffinityPolicy', 'Honor'),
    honorTaints: policy('nodeTaintsPolicy', 'Ignore'),
    matchLabelKeys: asArray(constraint.matchLabelKeys, where).map(String),
  };
}
