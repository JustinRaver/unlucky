import { ZONE } from '../manifest/cluster.ts';
import { InputError } from '../manifest/errors.ts';
import { matches, selectorFromLabels, type Labels } from '../manifest/selector.ts';
import type {
  Autoscaler,
  ContainerResources,
  DisruptionBudget,
  Manifests,
  NodeSpec,
  PodTemplate,
  PriorityClass,
  Quota,
  Resources,
  Service,
  Toleration,
  Workload,
  WorkloadKind,
} from '../manifest/types.ts';
import { canFillNode, canStarve, type Cluster } from './capacity.ts';
import type { ModelOptions } from './options.ts';
import type { Pool } from './reduce.ts';
import { compileScheduling, matchesTaint, type SchedulingRules } from './scheduling.ts';
import { findSymmetry, type Symmetry } from './symmetry.ts';

/** Pods that no rule can tell apart: same workload, same revision, same ordinal. */
export interface PodKind {
  workload: number;
  revision: number;
  /** Zero for everything except StatefulSets. */
  ordinal: number;
  pod: PodClass;
}

/** What a pod template means for the cluster. */
export interface PodClass {
  template: PodTemplate;
  priority: number;
  preempts: boolean;
  requests: Float64Array;
  scoringRequests: Float64Array;
  /** Seconds that the pods stay on an unreachable node; `null` for ever. */
  unreachableSeconds: number | null;
  /** Why the API server rejects every such pod. */
  rejection: string | null;
}

export interface ModelWorkload {
  spec: Workload;
  index: number;
  /** Index of the first pod kind; kinds are ordered by revision, then by ordinal. */
  firstKind: number;
  ordinals: number;
  autoscaler: Autoscaler | null;
  replicaChoices: number[];
  mostReplicas: number;
  /** Terminating pods of the other workloads leave the state at once, because nothing can observe them. */
  keepsTerminating: boolean;
  quotas: ModelQuota[];
  /** The API server accepts each of its pods, so it does not matter when a controller creates them. */
  createsFreely: boolean;
}

export interface ModelService {
  spec: Service;
  minReady: number;
  kinds: Uint8Array;
}

export interface ModelBudget {
  spec: DisruptionBudget;
  kinds: Uint8Array;
}

export interface ModelQuota {
  spec: Quota;
  kinds: Uint8Array;
}

export interface World {
  options: ModelOptions;
  nodes: NodeSpec[];
  zoneOfNode: Int16Array;
  workloads: ModelWorkload[];
  kinds: PodKind[];
  rules: SchedulingRules[];
  services: ModelService[];
  budgets: ModelBudget[];
  quotas: ModelQuota[];
  budgetsOfKind: number[][];
  resourceNames: string[];
  /** Per node and resource; only used when {@link contention} is set. */
  room: Float64Array;
  /** Whether the pods can ever fill a node. */
  contention: boolean;
  /** Whether other pods can ever take the room on all nodes where a pod may go. */
  starvation: boolean;
  /** Whether a placement can ever be refused for another reason than a taint or a label. */
  constrainedPlacement: boolean;
  revisions: number;
  symmetry: Symmetry;
  /** Empty for a full cluster; see `reduceCluster`. */
  pools: Pool[];
  /** For each node the pool that it belongs to, or `null`. */
  poolOfNode: (Pool | null)[];
  before: WorldBefore | null;
}

/** The cluster that runs when a change is applied. */
export interface WorldBefore {
  /** Has the same nodes, and only workloads that the new world has, too. */
  world: World;
  /** For each workload of it the index in the new world. */
  workloads: number[];
  /** For each service of the new world the index of the old one, or -1. */
  services: number[];
  /** For each budget of the new world the index of an old one with the same rules, or -1. */
  budgets: number[];
}

export function compileWorld(
  manifests: Manifests,
  nodes: NodeSpec[],
  options: ModelOptions,
  pools: Pool[] = [],
): World {
  const before = manifests.before ? compileBefore(manifests, manifests.before, nodes, options, pools) : null;
  const revisions = countRevisions(manifests, options);
  const resourceNames = collectResources(manifests.workloads);

  const kinds: PodKind[] = [];
  const workloads = manifests.workloads.map((spec, index): ModelWorkload => {
    const autoscaler =
      manifests.autoscalers.find(
        (entry) =>
          entry.namespace === spec.namespace &&
          entry.targetKind === spec.kind &&
          entry.targetName === spec.name,
      ) ?? null;
    const replicaChoices = initialReplicas(spec, autoscaler);
    const old = before?.world.workloads[before.workloads.indexOf(index)];
    const mostReplicas = Math.max(
      ...replicaChoices,
      spec.replicas,
      spec.scaledTo ?? 0,
      old?.mostReplicas ?? 0,
    );
    const ordinals = spec.kind === 'StatefulSet' ? Math.max(1, mostReplicas) : 1;
    const firstKind = kinds.length;
    const newest = classOf(spec, spec.template, manifests, resourceNames);
    const oldest = spec.oldTemplate
      ? classOf(spec, spec.oldTemplate, manifests.before ?? manifests, resourceNames)
      : newest;
    for (let revision = 0; revision < revisions; revision++) {
      const pod = revision === 0 ? oldest : newest;
      for (let ordinal = 0; ordinal < ordinals; ordinal++) {
        kinds.push({ workload: index, revision, ordinal, pod });
      }
    }
    return {
      spec,
      index,
      firstKind,
      ordinals,
      autoscaler,
      replicaChoices,
      mostReplicas,
      keepsTerminating: false,
      quotas: [],
      createsFreely: true,
    };
  });

  const labels = kinds.map((kind) => podLabels(workloads[kind.workload]!.spec, kind));
  const namespaceOf = (kind: number) => workloads[kinds[kind]!.workload]!.spec.namespace;
  const select = (namespace: string, matching: (labels: Labels) => boolean) =>
    Uint8Array.from(kinds, (_, kind) => Number(namespaceOf(kind) === namespace && matching(labels[kind]!)));

  const rules = compileScheduling(
    kinds.map((kind, index) => ({
      namespace: namespaceOf(index),
      labels: labels[index]!,
      template: schedulingTemplate(workloads[kind.workload]!.spec, kind.pod.template),
      group: spreadGroup(workloads[kind.workload]!, kind),
    })),
    nodes,
    manifests.namespaces,
  );
  const quotas = manifests.quotas.map((spec) => ({ spec, kinds: select(spec.namespace, () => true) }));
  const budgets = manifests.budgets.map((spec) => ({
    spec,
    // https://kubernetes.io/docs/tasks/run-application/configure-pdb/: an empty selector matches every pod.
    kinds: select(spec.namespace, (own) => matches(spec.selector, own)),
  }));
  const room = Float64Array.from(
    nodes.flatMap(({ allocatable }) =>
      resourceNames.map((name) =>
        allocatable === null ? Infinity : (allocatable[name] ?? (isCore(name) ? Infinity : 0)),
      ),
    ),
  );
  const zoneOfNode = zoneIndexes(nodes, pools);
  const cluster: Cluster = {
    workloads,
    templates: workloads.flatMap((workload) => {
      const first = workload.firstKind;
      const own = workload.spec.oldTemplate ? [first, first + workload.ordinals] : [first];
      return own.map((kind) => ({ workload, rules: rules[kind]!, pod: kinds[kind]!.pod }));
    }),
    nodes: nodes.length,
    largestZone: Math.max(...countEach(zoneOfNode)),
    room,
    resources: resourceNames.length,
    options,
  };
  const contention = canFillNode(cluster);
  for (const workload of workloads) {
    workload.quotas = quotas.filter((quota) => quota.spec.namespace === workload.spec.namespace);
    const own = kinds.map((_, kind) => kind).filter((kind) => kinds[kind]!.workload === workload.index);
    const classes = own.map((kind) => kinds[kind]!.pod);
    for (const pod of classes) pod.rejection ??= missingRequest(workload.quotas, pod.template);
    workload.createsFreely =
      workload.quotas.length === 0 && classes.every(({ rejection }) => rejection === null);
    workload.keepsTerminating =
      contention ||
      workload.quotas.length > 0 ||
      workload.spec.kind === 'StatefulSet' ||
      workload.spec.kind === 'DaemonSet' ||
      workload.spec.strategy === 'Recreate' ||
      // As long as such a pod exists the controller of its budget finds no owner; see `budgetStatus`.
      (workload.spec.deletedKind !== undefined &&
        budgets.some((budget) => own.some((kind) => budget.kinds[kind] === 1))) ||
      rules.some((rule) =>
        [...rule.repelledBy, ...rule.attractedTo].some(({ matches: counted }) =>
          own.some((kind) => counted[kind] === 1),
        ),
      );
  }

  const symmetry = findSymmetry(
    nodes,
    rules,
    room,
    resourceNames.length,
    new Set(pools.map((pool) => pool.holder)),
  );
  // Nodes that the new rules tell apart are not the same before the change either.
  if (before) before.world.symmetry = symmetry;
  return {
    options,
    nodes,
    zoneOfNode,
    workloads,
    kinds,
    rules,
    services: manifests.services.map((spec) => ({
      spec,
      minReady: minimumOf(spec, options),
      kinds: spec.standsFor
        ? Uint8Array.from(kinds, ({ workload }) => Number(isSameWorkload(workloads[workload]!.spec, spec)))
        : select(spec.namespace, (own) => matches(selectorFromLabels(spec.selector), own)),
    })),
    budgets,
    quotas,
    budgetsOfKind: kinds.map((_, kind) =>
      budgets.map((_, index) => index).filter((index) => budgets[index]!.kinds[kind] === 1),
    ),
    resourceNames,
    room,
    contention,
    starvation: contention && canStarve(cluster),
    constrainedPlacement:
      contention ||
      rules.some((rule) => rule.repelledBy.length + rule.attractedTo.length + rule.hardSpread.length > 0),
    revisions,
    symmetry,
    pools,
    poolOfNode: nodes.map(
      (_, node) => pools.find((pool) => pool.holder === node || pool.members.includes(node)) ?? null,
    ),
    before,
  };
}

/** With a change the first revision stays the old one for ever, so the new manifests get one of their own. */
function countRevisions({ workloads }: Manifests, { events, budget }: ModelOptions): number {
  const rollouts = events.has('rollout') || events.has('bad-rollout') ? budget : 0;
  return 1 + rollouts + Number(workloads.some(({ oldTemplate }) => oldTemplate));
}

function compileBefore(
  { workloads, services, budgets }: Manifests,
  old: Manifests,
  nodes: NodeSpec[],
  options: ModelOptions,
  pools: Pool[],
): WorldBefore {
  const indexOf = ({ kind, namespace, name }: Workload) =>
    workloads.findIndex((own) => realKind(own) === kind && own.namespace === namespace && own.name === name);
  const known = old.workloads.filter((workload) => indexOf(workload) >= 0);
  const oldServices = services.map(
    (own) =>
      old.services.find((other) => other.standsFor === own.standsFor && isSameName(own, other)) ??
      (own.standsFor ? own : null),
  );
  const existing = oldServices.filter((service) => service !== null);
  return {
    world: compileWorld(
      { ...old, workloads: known, services: existing },
      nodes,
      { ...options, events: new Set() },
      pools,
    ),
    workloads: known.map(indexOf),
    services: oldServices.map((service) => (service ? existing.indexOf(service) : -1)),
    budgets: budgets.map((own) =>
      old.budgets.findIndex((other) => isSameName(own, other) && sameRules(own) === sameRules(other)),
    ),
  };
}

function isSameName(a: { namespace: string; name: string }, b: { namespace: string; name: string }): boolean {
  return a.namespace === b.namespace && a.name === b.name;
}

function sameRules({
  selector,
  minAvailable,
  maxUnavailable,
  alwaysAllowUnhealthy,
}: DisruptionBudget): string {
  return JSON.stringify([selector, minAvailable, maxUnavailable, alwaysAllowUnhealthy]);
}

function classOf(
  { kind, title }: Workload,
  template: PodTemplate,
  { priorityClasses }: Manifests,
  resourceNames: string[],
): PodClass {
  return {
    template,
    ...resolvePriority(`${kind}/${title}`, template, priorityClasses),
    requests: toVector(template.requests, resourceNames),
    scoringRequests: toVector(template.scoringRequests, resourceNames),
    unreachableSeconds: unreachableSeconds(kind, template),
    rejection: template.rejection,
  };
}

export function minimumOf({ namespace, name }: Service, { minReady, defaultMinReady }: ModelOptions): number {
  return minReady.get(`${namespace}/${name}`) ?? minReady.get(name) ?? defaultMinReady;
}

function isSameWorkload({ kind, namespace, name }: Workload, service: Service): boolean {
  return kind === service.standsFor && namespace === service.namespace && name === service.name;
}

export function countEach(values: Int16Array): number[] {
  const amounts: number[] = [];
  for (const value of values) amounts[value] = (amounts[value] ?? 0) + 1;
  return amounts;
}

/** The kind of the object that owns or owned the pods. */
export function realKind({ kind, deletedKind }: Workload): Workload['kind'] {
  return deletedKind ?? kind;
}

export function kindOf(workload: ModelWorkload, revision: number, ordinal = 0): number {
  return workload.firstKind + revision * workload.ordinals + ordinal;
}

/** pkg/controller/daemon/util/daemonset_util.go AddOrUpdateDaemonPodTolerations */
const DAEMON_TOLERATIONS: Toleration[] = [
  ...['not-ready', 'unreachable'].map((name) => ({ name, effect: 'NoExecute' })),
  ...['disk-pressure', 'memory-pressure', 'pid-pressure', 'unschedulable'].map((name) => ({
    name,
    effect: 'NoSchedule',
  })),
].map(({ name, effect }) => ({
  key: `node.kubernetes.io/${name}`,
  operator: 'Exists',
  value: '',
  effect,
  seconds: null,
}));

function schedulingTemplate({ kind }: Workload, template: PodTemplate): PodTemplate {
  if (kind !== 'DaemonSet') return template;
  return { ...template, tolerations: [...template.tolerations, ...DAEMON_TOLERATIONS] };
}

/** helper.DefaultSelector takes the selector of the owner, which holds the revision only for a ReplicaSet. */
function spreadGroup({ spec, index }: ModelWorkload, { revision }: PodKind): string | null {
  if (spec.kind === 'Pod' || spec.kind === 'DaemonSet') return null;
  return spec.kind === 'Deployment' ? `${index}/${revision}` : String(index);
}

function podLabels(spec: Workload, { revision, ordinal, pod }: PodKind): Labels {
  const { labels } = pod.template;
  switch (spec.kind) {
    case 'Deployment':
      return { ...labels, 'pod-template-hash': `revision-${revision}` };
    case 'StatefulSet':
      return {
        ...labels,
        'controller-revision-hash': `revision-${revision}`,
        'apps.kubernetes.io/pod-index': String(ordinal),
        'statefulset.kubernetes.io/pod-name': `${spec.name}-${ordinal}`,
      };
    case 'DaemonSet':
      return { ...labels, 'controller-revision-hash': `revision-${revision}` };
    default:
      return labels;
  }
}

function initialReplicas(spec: Workload, autoscaler: Autoscaler | null): number[] {
  if (!autoscaler || spec.kind === 'DaemonSet' || spec.kind === 'Pod') return [spec.replicas];
  const { minReplicas, maxReplicas } = autoscaler;
  return Array.from({ length: maxReplicas - minReplicas + 1 }, (_, index) => minReplicas + index);
}

function resolvePriority(
  owner: string,
  { priorityClassName, priority, preemptionPolicy }: PodTemplate,
  classes: PriorityClass[],
): { priority: number; preempts: boolean } {
  const system = { 'system-cluster-critical': 2_000_000_000, 'system-node-critical': 2_000_001_000 };
  let found: { value: number; preemptionPolicy: string } | undefined = classes.find(
    ({ globalDefault }) => globalDefault,
  );
  if (priorityClassName !== null) {
    const builtIn = (system as Record<string, number>)[priorityClassName];
    found =
      builtIn === undefined
        ? classes.findLast(({ name }) => name === priorityClassName)
        : { value: builtIn, preemptionPolicy: 'PreemptLowerPriority' };
    if (!found && priority === null) {
      throw new InputError(
        `${owner}: there is no PriorityClass "${priorityClassName}"; add it to the manifests`,
      );
    }
  }
  return {
    priority: priority ?? found?.value ?? 0,
    preempts: (preemptionPolicy ?? found?.preemptionPolicy ?? 'PreemptLowerPriority') !== 'Never',
  };
}

/**
 * https://kubernetes.io/docs/concepts/scheduling-eviction/taint-and-toleration/#taint-based-evictions
 * The first toleration that matches counts, not the shortest:
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/apis/core/v1/helper/helpers.go GetMatchingTolerations
 */
function unreachableSeconds(kind: WorkloadKind, template: PodTemplate): number | null {
  if (kind === 'DaemonSet') return null;
  const taint = { key: 'node.kubernetes.io/unreachable', value: '', effect: 'NoExecute' };
  const first = template.tolerations.find((toleration) => matchesTaint(toleration, taint));
  return first ? first.seconds : 300;
}

function collectResources(workloads: Workload[]): string[] {
  const templates = workloads.flatMap(({ template, oldTemplate }) => [template, oldTemplate ?? template]);
  return [
    ...new Set(['pods', 'cpu', 'memory', ...templates.flatMap(({ requests }) => Object.keys(requests))]),
  ];
}

function toVector(requests: Resources, names: string[]): Float64Array {
  return Float64Array.from(names, (name) => (name === 'pods' ? 1 : (requests[name] ?? 0)));
}

/** A node that does not list one of these has no limit in the model; any other resource it does not have. */
function isCore(name: string): boolean {
  return CORE.has(name);
}

const CORE = new Set(['pods', 'cpu', 'memory', 'ephemeral-storage']);

/**
 * Each container has to name the resources that a quota limits, init containers too, and zero is an answer:
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/quota/v1/evaluator/core/pods.go Constraints
 */
function missingRequest(quotas: ModelQuota[], { containers }: PodTemplate): string | null {
  const misses = ({ requests }: ContainerResources, name: string) => !(name in requests);
  for (const quota of quotas) {
    for (const name of ['cpu', 'memory']) {
      const container = containers.find((own) => misses(own, name));
      if (!(name in quota.spec.hard) || !container) continue;
      return `ResourceQuota/${quota.spec.title} limits ${name}, but the container ${container.name} does not request any`;
    }
  }
  return null;
}

function zoneIndexes(nodes: NodeSpec[], pools: Pool[]): Int16Array {
  const zones = new Map<string, number>();
  return Int16Array.from(nodes, ({ name, labels }, node) => {
    const zone = labels[ZONE];
    // In a pool that covers several zones the event picks the nodes, so the members fail as one group.
    const loose = pools.findIndex((pool) => pool.largestZone > 1 && pool.members.includes(node));
    // A node without a zone fails alone.
    const key = loose >= 0 ? `pool ${loose}` : zone === undefined ? `node ${name}` : `zone ${zone}`;
    if (!zones.has(key)) zones.set(key, zones.size);
    return zones.get(key)!;
  });
}

/**
 * Without any metric the autoscaler still keeps the size between its limits, but it leaves a workload with 0
 * replicas alone: pkg/controller/podautoscaler/horizontal.go reconcileAutoscaler.
 */
export function allowedSize({ autoscaler }: ModelWorkload, replicas: number): number {
  if (!autoscaler || replicas === 0) return replicas;
  return Math.min(autoscaler.maxReplicas, Math.max(autoscaler.minReplicas, replicas));
}
