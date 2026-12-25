import { HOSTNAME, ZONE } from '../manifest/cluster.ts';
import { nodeFields, unmetNodeRule } from '../manifest/invented.ts';
import { matches, selectorFromLabels, type Labels, type Selector } from '../manifest/selector.ts';
import type {
  NodeSpec,
  PodAffinityTerm,
  PodTemplate,
  SpreadConstraint,
  Taint,
  Toleration,
} from '../manifest/types.ts';

/** A pod as the scheduler sees it: one per workload, revision and ordinal. */
export interface PodIdentity {
  namespace: string;
  labels: Labels;
  template: PodTemplate;
  /** Pods with the same group spread by default; `null` for a pod without a controller. */
  group: string | null;
}

/** For every node the index of its topology domain, or -1 when the node has no such label. */
export type Domains = Int16Array;

export interface AffinityRule {
  domains: Domains;
  /** 1 for each pod kind that counts. */
  matches: Uint8Array;
  topologyKey: string;
  weight: number;
}

export interface SpreadRule {
  constraint: SpreadConstraint;
  domains: Domains;
  domainCount: number;
  matches: Uint8Array;
  selfMatch: boolean;
  /** 1 for each node that takes part in the count, apart from taints that come and go. */
  counted: Uint8Array;
  /** One of the constraints that the scheduler adds itself; it accepts nodes without the label. */
  isDefault: boolean;
}

export interface SchedulingRules {
  /** 1 for each node that node selector, node affinity and permanent taints allow. */
  allowedNodes: Uint8Array;
  /** 1 for each node on which a DaemonSet lets its pods go on: a taint with NoSchedule keeps only new ones away. */
  keepsPods: Uint8Array;
  toleratesUnschedulable: boolean;
  toleratesUnreachable: boolean;
  /** Pods that may not be in the same domain as this one, from the terms of either side. */
  repelledBy: AffinityRule[];
  attractedTo: AffinityRule[];
  /** The first pod of a group that asks for its own company may go anywhere. */
  attractedToItself: boolean;
  hardSpread: SpreadRule[];
  softSpread: SpreadRule[];
  preferredNodeWeights: Float64Array;
  untoleratedSoftTaints: Uint8Array;
  preferredCompany: AffinityRule[];
  /** The required affinity terms one by one; scoring looks at them from the side of the other pod. */
  requiredCompany: AffinityRule[];
}

/** https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/scheduler/framework/plugins/podtopologyspread/plugin.go */
const DEFAULT_SPREAD = [
  { topologyKey: HOSTNAME, maxSkew: 3 },
  { topologyKey: ZONE, maxSkew: 5 },
];

const SOFT_CONSTRAINT: SpreadConstraint = {
  maxSkew: 1,
  topologyKey: '',
  hard: false,
  selector: [],
  minDomains: 1,
  honorAffinity: true,
  honorTaints: false,
  matchLabelKeys: [],
};

export function tolerates(tolerations: Toleration[], taint: Taint): boolean {
  return tolerations.some((toleration) => matchesTaint(toleration, taint));
}

/** https://github.com/kubernetes/api/blob/master/core/v1/toleration.go ToleratesTaint */
export function matchesTaint(toleration: Toleration, taint: Taint): boolean {
  if (toleration.effect !== '' && toleration.effect !== taint.effect) return false;
  if (toleration.key !== '' && toleration.key !== taint.key) return false;
  return toleration.operator === 'Exists' || toleration.value === taint.value;
}

const lifecycleTaint = (name: string): Taint => ({
  key: `node.kubernetes.io/${name}`,
  value: '',
  effect: 'NoSchedule',
});

export function compileScheduling(
  pods: PodIdentity[],
  nodes: NodeSpec[],
  namespaces: ReadonlyMap<string, Labels>,
): SchedulingRules[] {
  const domainsByKey = new Map<string, Domains>();
  const domainsOf = (key: string): Domains => {
    let domains = domainsByKey.get(key);
    if (!domains) {
      const values = new Map<string, number>();
      domains = Int16Array.from(nodes, ({ labels }) => {
        const value = labels[key];
        if (value === undefined) return -1;
        if (!values.has(value)) values.set(value, values.size);
        return values.get(value)!;
      });
      domainsByKey.set(key, domains);
    }
    return domains;
  };
  const termRule = (term: PodAffinityTerm, owner: PodIdentity): AffinityRule => ({
    domains: domainsOf(term.topologyKey),
    matches: Uint8Array.from(pods, (pod) => Number(termMatches(term, owner, pod, namespaces))),
    topologyKey: term.topologyKey,
    weight: term.weight,
  });

  const ownRepulsion = pods.map((pod) => pod.template.antiAffinity.map((term) => termRule(term, pod)));
  return pods.map((pod, index) => {
    const { template } = pod;
    const attraction = template.affinity.map((term) => termRule(term, pod));
    const matchesAll = Uint8Array.from(pods, (_, other) =>
      Number(attraction.every((rule) => rule.matches[other] === 1)),
    );
    const nodeAllowed = nodes.map((node) => unmetNodeRule(template, node) === null);
    const isPinned = template.nodeName !== null;
    const defaultSpread = (): SpreadRule[] =>
      DEFAULT_SPREAD.map(({ maxSkew, topologyKey }) => ({
        constraint: { ...SOFT_CONSTRAINT, maxSkew, topologyKey },
        domains: domainsOf(topologyKey),
        domainCount: Math.max(...domainsOf(topologyKey)) + 1,
        matches: Uint8Array.from(pods, (other) => Number(other.group === pod.group)),
        selfMatch: true,
        counted: Uint8Array.from(nodeAllowed, Number),
        isDefault: true,
      }));
    const spreadRules = (hard: boolean) => {
      const constraints = template.spread.filter((constraint) => constraint.hard === hard);
      return constraints.map((constraint): SpreadRule => {
        const selector = withMatchLabelKeys(constraint.selector, constraint.matchLabelKeys, pod.labels);
        const domains = domainsOf(constraint.topologyKey);
        const matching = Uint8Array.from(pods, (other) =>
          Number(
            other.namespace === pod.namespace && selector?.length !== 0 && matches(selector, other.labels),
          ),
        );
        return {
          constraint,
          domains,
          domainCount: Math.max(...domains) + 1,
          matches: matching,
          selfMatch: matches(selector, pod.labels),
          counted: Uint8Array.from(nodes, (node, n) =>
            Number(
              constraints.every(({ topologyKey }) => topologyKey in node.labels) &&
                (!constraint.honorAffinity || nodeAllowed[n]!) &&
                (!constraint.honorTaints || toleratesTaints(template, node, HARD_EFFECTS)),
            ),
          ),
          isDefault: false,
        };
      });
    };
    return {
      allowedNodes: Uint8Array.from(nodes, (node, n) =>
        Number(
          nodeAllowed[n]! &&
            (isPinned
              ? node.name === template.nodeName && toleratesTaints(template, node, ['NoExecute'])
              : toleratesTaints(template, node, HARD_EFFECTS)),
        ),
      ),
      keepsPods: Uint8Array.from(nodes, (node, n) =>
        Number(
          nodeAllowed[n]! &&
            (!isPinned || node.name === template.nodeName) &&
            toleratesTaints(template, node, ['NoExecute']),
        ),
      ),
      // A pod with a fixed node name never passes through the scheduler. The kubelet of the node checks the room, the
      // node affinity and the taints with NoExecute: pkg/kubelet/lifecycle/predicate.go
      toleratesUnschedulable: isPinned || tolerates(template.tolerations, lifecycleTaint('unschedulable')),
      toleratesUnreachable: tolerates(template.tolerations, lifecycleTaint('unreachable')),
      repelledBy: isPinned
        ? []
        : mergeByTopology([
            ...ownRepulsion[index]!,
            ...ownRepulsion.flatMap((rules, other) =>
              rules
                .filter((rule) => rule.matches[index] === 1)
                .map((rule) => ({ ...rule, matches: onlyKind(pods.length, other) })),
            ),
          ]),
      attractedTo: isPinned ? [] : attraction.map((rule) => ({ ...rule, matches: matchesAll })),
      requiredCompany: attraction,
      attractedToItself: matchesAll[index] === 1,
      hardSpread: isPinned ? [] : spreadRules(true),
      softSpread: template.spread.length > 0 || pod.group === null ? spreadRules(false) : defaultSpread(),
      preferredNodeWeights: Float64Array.from(nodes, (node) =>
        template.preferredNodes.reduce(
          (total, { weight, requirements }) =>
            total + (requirements.length > 0 && matches(requirements, nodeFields(node)) ? weight : 0),
          0,
        ),
      ),
      untoleratedSoftTaints: Uint8Array.from(
        nodes,
        (node) =>
          node.taints.filter(
            (taint) => taint.effect === 'PreferNoSchedule' && !tolerates(template.tolerations, taint),
          ).length,
      ),
      preferredCompany: [
        ...template.preferredAffinity.map((term) => termRule(term, pod)),
        ...template.preferredAntiAffinity.map((term) => {
          const rule = termRule(term, pod);
          return { ...rule, weight: -rule.weight };
        }),
      ],
    };
  });
}

function onlyKind(count: number, kind: number): Uint8Array {
  const mask = new Uint8Array(count);
  mask[kind] = 1;
  return mask;
}

function mergeByTopology(rules: AffinityRule[]): AffinityRule[] {
  const merged = new Map<string, AffinityRule>();
  for (const rule of rules) {
    const known = merged.get(rule.topologyKey);
    if (known) rule.matches.forEach((value, kind) => (known.matches[kind]! |= value));
    else merged.set(rule.topologyKey, { ...rule, matches: rule.matches.slice() });
  }
  return [...merged.values()];
}

/** The effects that keep the scheduler away from a node. */
const HARD_EFFECTS = ['NoSchedule', 'NoExecute'];

function toleratesTaints(template: PodTemplate, node: NodeSpec, effects: string[]): boolean {
  return node.taints.every(
    (taint) => !effects.includes(taint.effect) || tolerates(template.tolerations, taint),
  );
}

/** https://kubernetes.io/docs/concepts/scheduling-eviction/assign-pod-node/#matchlabelkeys */
function termMatches(
  term: PodAffinityTerm,
  owner: PodIdentity,
  other: PodIdentity,
  namespaces: ReadonlyMap<string, Labels>,
): boolean {
  const sameNamespace =
    term.namespaces === null
      ? other.namespace === owner.namespace
      : term.namespaces.includes(other.namespace) ||
        matches(
          term.namespaceSelector,
          namespaces.get(other.namespace) ?? { 'kubernetes.io/metadata.name': other.namespace },
        );
  if (!sameNamespace) return false;
  const selector = withMatchLabelKeys(term.selector, term.matchLabelKeys, owner.labels);
  const differs = term.mismatchLabelKeys.every(
    (key) => !(key in owner.labels) || other.labels[key] !== owner.labels[key],
  );
  return differs && matches(selector, other.labels);
}

function withMatchLabelKeys(selector: Selector, keys: string[], labels: Labels): Selector {
  if (selector === null) return null;
  const own = Object.fromEntries(keys.filter((key) => key in labels).map((key) => [key, labels[key]!]));
  return [...selector, ...selectorFromLabels(own)];
}
