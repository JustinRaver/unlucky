import { HOSTNAME, ZONE } from '../manifest/cluster.ts';
import { matches, selectorFromLabels, type Labels } from '../manifest/selector.ts';
import type {
  DisruptionBudget,
  Manifests,
  NodeSpec,
  PodAffinityTerm,
  SpreadConstraint,
  Workload,
} from '../manifest/types.ts';
import type { ApiObject } from './patch.ts';

/** One small change of the manifests. */
export interface Candidate {
  title: string;
  /** Smaller is better: 1 changes a rule, 2 costs room or freedom of placement, 3 needs a new object. */
  cost: number;
  /** Afterwards several pods can be in one zone, so anything that avoids this comes first. */
  givesUpZones?: boolean;
  /** Whether it helps next to the other changes; left out when it always can. */
  isUseful?: (changed: Manifests) => boolean;
  /** Two candidates that touch the same thing exclude each other. */
  touches: string;
  apply: (manifests: Manifests) => Manifests;
  /** Gets the manifests with all changes, because two changes can touch the same list. */
  patch: (changed: Manifests) => ApiObject[];
  /** What to do by hand, where a patch would do harm on the way to a good end. */
  steps?: string[];
}

type Change<T> = (object: T) => T;

const APPS = 'apps/v1';
const POLICY = 'policy/v1';

/** `all` are the manifests that this group of workloads comes from. */
export function listCandidates(manifests: Manifests, all: Manifests, nodes: NodeSpec[] = []): Candidate[] {
  return [
    ...manifests.workloads.flatMap((workload) => forWorkload(manifests, workload, all, nodes)),
    ...manifests.budgets.flatMap((budget) => forBudget(manifests, budget)),
  ];
}

function forWorkload(
  manifests: Manifests,
  workload: Workload,
  all: Manifests,
  nodes: NodeSpec[],
): Candidate[] {
  const { kind, name, title: ownTitle } = workload;
  if (kind === 'Pod' || kind === 'DaemonSet') return [];
  const id = `${kind}/${ownTitle}`;
  const change = (
    title: string,
    cost: number,
    what: string,
    edit: Change<Workload>,
    spec: object | ((changed: Workload) => object),
    steps?: string[],
  ): Candidate => ({
    title: `${id}: ${title}`,
    cost,
    touches: `${id} ${what}`,
    apply: (all) => ({
      ...all,
      workloads: all.workloads.map((other) => (isSame(other, workload) ? edit(other) : other)),
    }),
    patch: (changed) => {
      if (steps) return [];
      const now = changed.workloads.find((other) => isSame(other, workload))!;
      const part = typeof spec === 'function' ? spec(now) : spec;
      return [{ apiVersion: APPS, kind, metadata: metadataOf(workload), spec: part }];
    },
    ...(steps ? { steps } : {}),
  });
  const found: Candidate[] = [];

  if (!manifests.budgets.some((budget) => selects(budget, workload))) found.push(newBudget(workload, all));

  if (kind === 'Deployment') {
    const rollout = (maxSurge: number, maxUnavailable: number) =>
      change(
        `maxSurge: ${maxSurge}, maxUnavailable: ${maxUnavailable}`,
        1,
        'strategy',
        (own) => ({
          ...own,
          strategy: 'RollingUpdate',
          maxSurge: absolute(maxSurge),
          maxUnavailable: absolute(maxUnavailable),
        }),
        { strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge, maxUnavailable } } },
      );
    found.push(rollout(1, 0), rollout(0, 1));
  }
  if (kind === 'StatefulSet' && !workload.parallel) {
    found.push(
      change(
        'podManagementPolicy: Parallel',
        3,
        'podManagementPolicy',
        (own) => ({ ...own, parallel: true }),
        {},
        [
          `Set podManagementPolicy: Parallel in the manifest of ${id}.`,
          `This field cannot change on a living object, so run ${kubectl('delete', workload)} --cascade=orphan, which ` +
            'keeps the pods, and apply the manifest at once.',
        ],
      ),
    );
  }

  const autoscaler = manifests.autoscalers.find(
    (entry) =>
      entry.namespace === workload.namespace && entry.targetKind === kind && entry.targetName === name,
  );
  if (autoscaler && workload.replicasInManifest) {
    found.push(
      change(
        'no replicas field, because the autoscaler owns it',
        1,
        'replicas',
        (own) => ({ ...own, replicasInManifest: false, replicas: autoscaler.minReplicas }),
        {},
        // https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/#migrating-deployments-and-statefulsets-to-horizontal-autoscaling
        [
          `Remove the field replicas from the manifest of ${id}.`,
          `Before the next apply, run ${kubectl('apply edit-last-applied', workload)} and delete replicas there, too. ` +
            'Without this step the apply removes the field, the API server fills in 1, and the workload shrinks to 1 pod at once.',
        ],
      ),
    );
  }
  for (const more of [1, 2]) {
    if (autoscaler) {
      const minReplicas = autoscaler.minReplicas + more;
      if (minReplicas > autoscaler.maxReplicas) continue;
      found.push({
        title: `HorizontalPodAutoscaler/${autoscaler.title}: minReplicas: ${minReplicas}`,
        cost: 1 + more,
        touches: `${id} size`,
        apply: (all) => ({
          ...all,
          autoscalers: all.autoscalers.map((other) =>
            isSame(other, autoscaler) ? { ...other, minReplicas } : other,
          ),
        }),
        patch: () => [
          {
            apiVersion: 'autoscaling/v2',
            kind: 'HorizontalPodAutoscaler',
            metadata: metadataOf(autoscaler),
            spec: { minReplicas },
          },
        ],
      });
    } else {
      const replicas = workload.replicas + more;
      found.push(
        change(`replicas: ${replicas}`, 1 + more, 'size', (own) => ({ ...own, replicas }), { replicas }),
      );
    }
  }
  found.push(...perNode(workload, nodes), ...placement(workload, change));
  return found;
}

const isZonal = ({ topologyKey }: PodAffinityTerm) => topologyKey === ZONE;

/** One pod for each zone cannot hold when more pods are wanted than there are zones; one for each node can. */
function perNode(workload: Workload, nodes: NodeSpec[]): Candidate[] {
  const { kind, title, template } = workload;
  const zones = new Set(nodes.flatMap(({ labels }) => labels[ZONE] ?? [])).size;
  if (kind === 'Pod' || kind === 'DaemonSet' || !template.antiAffinity.some(isZonal) || zones === 0)
    return [];
  const antiAffinity = template.antiAffinity.map((term) =>
    isZonal(term) ? { ...term, topologyKey: HOSTNAME } : term,
  );
  const id = `${kind}/${title}`;
  return [
    {
      title:
        `${id}: required pod anti-affinity over ${HOSTNAME} instead of ${ZONE}. ` +
        'Several pods can then share a zone',
      cost: 2,
      givesUpZones: true,
      touches: `${id} anti-affinity`,
      isUseful: ({ workloads }) => workloads.some((own) => isSame(own, workload) && own.replicas > zones),
      apply: (all) => ({
        ...all,
        workloads: all.workloads.map((own) =>
          isSame(own, workload) ? { ...own, template: { ...own.template, antiAffinity } } : own,
        ),
      }),
      patch: () => [
        {
          apiVersion: APPS,
          kind,
          metadata: metadataOf(workload),
          spec: {
            template: {
              spec: {
                affinity: {
                  podAntiAffinity: {
                    requiredDuringSchedulingIgnoredDuringExecution: antiAffinity.map(termYaml),
                  },
                },
              },
            },
          },
        },
      ],
    },
  ];
}

type MakeChange = (
  title: string,
  cost: number,
  what: string,
  edit: Change<Workload>,
  spec: object | ((changed: Workload) => object),
) => Candidate;

function placement(workload: Workload, change: MakeChange): Candidate[] {
  const { template } = workload;
  const withTemplate = (edit: Partial<Workload['template']>) => (own: Workload) => ({
    ...own,
    template: { ...own.template, ...edit },
  });
  const found: Candidate[] = [];
  const selector = selectorLabels(workload);
  for (const topologyKey of [HOSTNAME, ZONE]) {
    if (template.spread.some((constraint) => constraint.hard && constraint.topologyKey === topologyKey))
      continue;
    const constraint: SpreadConstraint = {
      maxSkew: 1,
      topologyKey,
      hard: true,
      selector: selectorFromLabels(selector),
      minDomains: 1,
      honorAffinity: true,
      honorTaints: true,
      matchLabelKeys: [],
    };
    found.push(
      change(
        `topologySpreadConstraints on ${topologyKey}, DoNotSchedule`,
        2,
        `spread ${topologyKey}`,
        (own) =>
          withTemplate({
            spread: [...own.template.spread.filter((other) => other.topologyKey !== topologyKey), constraint],
          })(own),
        spreadPatch,
      ),
    );
  }
  const strict = template.spread.filter((constraint) => constraint.hard && !constraint.honorTaints);
  if (strict.length > 0) {
    const spread = template.spread.map((constraint) => ({
      ...constraint,
      honorTaints: constraint.honorTaints || constraint.hard,
    }));
    found.push(
      change(
        'nodeTaintsPolicy: Honor, so that cordoned nodes do not count',
        1,
        'taints policy',
        withTemplate({ spread }),
        spreadPatch,
      ),
    );
  }
  if (template.antiAffinity.length > 0) {
    const preferred = [
      ...template.preferredAntiAffinity,
      ...template.antiAffinity.map((term) => ({ ...term, weight: 100 })),
    ];
    found.push({
      ...change(
        'required pod anti-affinity becomes preferred',
        2,
        'anti-affinity',
        withTemplate({ antiAffinity: [], preferredAntiAffinity: preferred }),
        {
          template: {
            spec: {
              affinity: {
                podAntiAffinity: {
                  requiredDuringSchedulingIgnoredDuringExecution: null,
                  preferredDuringSchedulingIgnoredDuringExecution: preferred.map(({ weight, ...term }) => ({
                    weight,
                    podAffinityTerm: termYaml(term),
                  })),
                },
              },
            },
          },
        },
      ),
      ...(template.antiAffinity.some(isZonal) ? { givesUpZones: true } : {}),
    });
  }
  return found;
}

/** Without `$patch: replace` the fields of an old constraint for the same topology key would survive. */
function spreadPatch({ template: { spread } }: Workload): object {
  return {
    template: { spec: { topologySpreadConstraints: [{ $patch: 'replace' }, ...spread.map(toYaml)] } },
  };
}

function newBudget(workload: Workload, { budgets }: Manifests): Candidate {
  const { namespace, source, line, title } = workload;
  // A patch with the name of a budget for other pods would take the budget away from them.
  let name = workload.name;
  while (budgets.some((other) => other.namespace === namespace && other.name === name)) name += '-pods';
  const labels = selectorLabels(workload);
  const budget: DisruptionBudget = {
    namespace,
    name,
    title: title === workload.name ? name : `${namespace}/${name}`,
    source,
    line,
    selector: selectorFromLabels(labels),
    minAvailable: null,
    maxUnavailable: absolute(1),
    alwaysAllowUnhealthy: true,
  };
  return {
    title: `a new PodDisruptionBudget for ${title} with maxUnavailable: 1`,
    cost: 1,
    touches: `budget of ${workload.kind}/${title}`,
    apply: (all) => ({ ...all, budgets: [...all.budgets, budget] }),
    patch: () => [
      {
        apiVersion: POLICY,
        kind: 'PodDisruptionBudget',
        metadata: metadataOf(budget),
        spec: {
          maxUnavailable: 1,
          unhealthyPodEvictionPolicy: 'AlwaysAllow',
          selector: { matchLabels: labels },
        },
      },
    ],
  };
}

function forBudget(manifests: Manifests, budget: DisruptionBudget): Candidate[] {
  const id = `PodDisruptionBudget/${budget.title}`;
  const change = (title: string, what: string, edit: Change<DisruptionBudget>, spec: object): Candidate => ({
    title: `${id}: ${title}`,
    cost: 1,
    touches: `${id} ${what}`,
    apply: (all) => ({
      ...all,
      budgets: all.budgets.map((other) => (isSame(other, budget) ? edit(other) : other)),
    }),
    patch: () => [{ apiVersion: POLICY, kind: 'PodDisruptionBudget', metadata: metadataOf(budget), spec }],
  });
  const found: Candidate[] = [];
  if (budget.maxUnavailable?.percent !== false || budget.maxUnavailable.value !== 1) {
    found.push(
      change(
        'maxUnavailable: 1',
        'amount',
        (own) => ({ ...own, minAvailable: null, maxUnavailable: absolute(1) }),
        {
          ...(budget.minAvailable ? { minAvailable: null } : {}),
          maxUnavailable: 1,
        },
      ),
    );
  }
  if (!budget.alwaysAllowUnhealthy) {
    found.push(
      change(
        'unhealthyPodEvictionPolicy: AlwaysAllow',
        'policy',
        (own) => ({ ...own, alwaysAllowUnhealthy: true }),
        {
          unhealthyPodEvictionPolicy: 'AlwaysAllow',
        },
      ),
    );
  }
  const overlaps = manifests.workloads.some(
    (workload) =>
      selects(budget, workload) &&
      manifests.budgets.some((other) => other !== budget && selects(other, workload)),
  );
  if (overlaps) {
    found.push({
      title: `delete ${id}, because another one selects the same pods`,
      cost: 1,
      touches: id,
      apply: (all) => ({ ...all, budgets: all.budgets.filter((other) => !isSame(other, budget)) }),
      patch: () => [],
      steps: [
        `Remove ${id} from the manifests and run ${kubectl('delete', { ...budget, kind: 'PodDisruptionBudget' })}.`,
      ],
    });
  }
  return found;
}

const absolute = (value: number) => ({ value, percent: false });

function isSame(a: { namespace: string; name: string }, b: { namespace: string; name: string }): boolean {
  const sameKind = 'kind' in a && 'kind' in b ? a.kind === b.kind : true;
  return sameKind && a.namespace === b.namespace && a.name === b.name;
}

function selects(budget: DisruptionBudget, workload: Workload): boolean {
  return budget.namespace === workload.namespace && matches(budget.selector, workload.template.labels);
}

function kubectl(verb: string, object: { kind: string; namespace: string; name: string }): string {
  const { kind, namespace, name } = object;
  return `\`kubectl ${verb} ${kind.toLowerCase()}/${name}${namespace === 'default' ? '' : ` -n ${namespace}`}\``;
}

function metadataOf({ namespace, name }: { namespace: string; name: string }) {
  return namespace === 'default' ? { name } : { name, namespace };
}

/** An unusual selector without `matchLabels` leaves only the labels of the pods. */
function selectorLabels({ selectorLabels: own, template }: Workload): Labels {
  return Object.keys(own).length > 0 ? own : template.labels;
}

function termYaml(term: Omit<PodAffinityTerm, 'weight'>): object {
  const { topologyKey, selector, namespaces, namespaceSelector, matchLabelKeys, mismatchLabelKeys } = term;
  return {
    topologyKey,
    ...(selector ? { labelSelector: selectorYaml(selector) } : {}),
    ...(namespaces?.length ? { namespaces } : {}),
    ...(namespaceSelector ? { namespaceSelector: selectorYaml(namespaceSelector) } : {}),
    ...(matchLabelKeys.length > 0 ? { matchLabelKeys } : {}),
    ...(mismatchLabelKeys.length > 0 ? { mismatchLabelKeys } : {}),
  };
}

function selectorYaml(selector: SpreadConstraint['selector']): object {
  if (
    selector?.length &&
    selector.every(({ operator, values }) => operator === 'In' && values.length === 1)
  ) {
    return { matchLabels: Object.fromEntries(selector.map(({ key, values }) => [key, values[0]])) };
  }
  return {
    matchExpressions: (selector ?? []).map(({ key, operator, values }) => ({
      key,
      operator,
      ...(values.length > 0 ? { values } : {}),
    })),
  };
}

function toYaml(constraint: SpreadConstraint): object {
  const { maxSkew, topologyKey, hard, selector, minDomains, honorAffinity, honorTaints, matchLabelKeys } =
    constraint;
  return {
    maxSkew,
    topologyKey,
    whenUnsatisfiable: hard ? 'DoNotSchedule' : 'ScheduleAnyway',
    ...(minDomains > 1 ? { minDomains } : {}),
    ...(honorAffinity ? {} : { nodeAffinityPolicy: 'Ignore' }),
    ...(honorTaints ? { nodeTaintsPolicy: 'Honor' } : {}),
    ...(matchLabelKeys.length > 0 ? { matchLabelKeys } : {}),
    labelSelector: selectorYaml(selector),
  };
}
