import { HOSTNAME, ZONE } from '../manifest/cluster.ts';
import { matches, selectorFromLabels, type Labels } from '../manifest/selector.ts';
import type { DisruptionBudget, Manifests, SpreadConstraint, Workload } from '../manifest/types.ts';
import type { ApiObject } from './patch.ts';

/** One small change of the manifests. */
export interface Candidate {
  title: string;
  /** Smaller is better: 1 changes a rule, 2 costs room or freedom of placement, 3 needs a new object. */
  cost: number;
  /** Two candidates that touch the same thing exclude each other. */
  touches: string;
  apply: (manifests: Manifests) => Manifests;
  patch: ApiObject[];
  /** Replaces a patch that would do harm on the way to a good end. */
  steps?: string[];
}

type Change<T> = (object: T) => T;

const APPS = 'apps/v1';
const POLICY = 'policy/v1';

export function listCandidates(manifests: Manifests): Candidate[] {
  return [
    ...manifests.workloads.flatMap((workload) => forWorkload(manifests, workload)),
    ...manifests.budgets.flatMap((budget) => forBudget(manifests, budget)),
  ];
}

function forWorkload(manifests: Manifests, workload: Workload): Candidate[] {
  const { kind, name } = workload;
  if (kind === 'Pod' || kind === 'DaemonSet') return [];
  const id = `${kind}/${name}`;
  const change = (
    title: string,
    cost: number,
    what: string,
    edit: Change<Workload>,
    spec: object,
  ): Candidate => ({
    title: `${id}: ${title}`,
    cost,
    touches: `${id} ${what}`,
    apply: (all) => ({
      ...all,
      workloads: all.workloads.map((other) => (isSame(other, workload) ? edit(other) : other)),
    }),
    patch: [{ apiVersion: APPS, kind, metadata: metadataOf(workload), spec }],
  });
  const found: Candidate[] = [];

  if (!manifests.budgets.some((budget) => selects(budget, workload))) found.push(newBudget(workload));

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
    // The field cannot change on a living object, so the StatefulSet has to be created again.
    found.push(
      change(
        'podManagementPolicy: Parallel (needs a new StatefulSet)',
        3,
        'podManagementPolicy',
        (own) => ({ ...own, parallel: true }),
        {
          podManagementPolicy: 'Parallel',
        },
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
        {
          replicas: null,
        },
      ),
    );
  }
  for (const more of [1, 2]) {
    if (autoscaler) {
      const minReplicas = autoscaler.minReplicas + more;
      if (minReplicas > autoscaler.maxReplicas) continue;
      found.push({
        title: `HorizontalPodAutoscaler/${autoscaler.name}: minReplicas: ${minReplicas}`,
        cost: 1 + more,
        touches: `${id} size`,
        apply: (all) => ({
          ...all,
          autoscalers: all.autoscalers.map((other) =>
            isSame(other, autoscaler) ? { ...other, minReplicas } : other,
          ),
        }),
        patch: [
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
  found.push(...placement(workload, change));
  return found;
}

type MakeChange = (
  title: string,
  cost: number,
  what: string,
  edit: Change<Workload>,
  spec: object,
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
    const spread = [...template.spread.filter((other) => other.topologyKey !== topologyKey), constraint];
    found.push(
      change(
        `topologySpreadConstraints on ${topologyKey}, DoNotSchedule`,
        2,
        `spread ${topologyKey}`,
        (own) =>
          withTemplate({
            spread: [...own.template.spread.filter((other) => other.topologyKey !== topologyKey), constraint],
          })(own),
        {
          template: { spec: { topologySpreadConstraints: spread.map(toYaml) } },
        },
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
        {
          template: { spec: { topologySpreadConstraints: spread.map(toYaml) } },
        },
      ),
    );
  }
  if (template.antiAffinity.length > 0) {
    const preferred = [
      ...template.preferredAntiAffinity,
      ...template.antiAffinity.map((term) => ({ ...term, weight: 100 })),
    ];
    found.push(
      change(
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
                  preferredDuringSchedulingIgnoredDuringExecution: preferred.map(
                    ({ weight, topologyKey, selector: own }) => ({
                      weight,
                      podAffinityTerm: { topologyKey, labelSelector: selectorYaml(own) },
                    }),
                  ),
                },
              },
            },
          },
        },
      ),
    );
  }
  return found;
}

function newBudget(workload: Workload): Candidate {
  const { namespace, name, source, line } = workload;
  const labels = selectorLabels(workload);
  const budget: DisruptionBudget = {
    namespace,
    name,
    source,
    line,
    selector: selectorFromLabels(labels),
    minAvailable: null,
    maxUnavailable: absolute(1),
    alwaysAllowUnhealthy: true,
  };
  return {
    title: `a new PodDisruptionBudget for ${name} with maxUnavailable: 1`,
    cost: 1,
    touches: `budget of ${workload.kind}/${name}`,
    apply: (all) => ({ ...all, budgets: [...all.budgets, budget] }),
    patch: [
      {
        apiVersion: POLICY,
        kind: 'PodDisruptionBudget',
        metadata: metadataOf(workload),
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
  const { name } = budget;
  const id = `PodDisruptionBudget/${name}`;
  const change = (title: string, what: string, edit: Change<DisruptionBudget>, spec: object): Candidate => ({
    title: `${id}: ${title}`,
    cost: 1,
    touches: `${id} ${what}`,
    apply: (all) => ({
      ...all,
      budgets: all.budgets.map((other) => (isSame(other, budget) ? edit(other) : other)),
    }),
    patch: [{ apiVersion: POLICY, kind: 'PodDisruptionBudget', metadata: metadataOf(budget), spec }],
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
      patch: [
        { $patch: 'delete', apiVersion: POLICY, kind: 'PodDisruptionBudget', metadata: metadataOf(budget) },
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

function metadataOf({ namespace, name }: { namespace: string; name: string }) {
  return namespace === 'default' ? { name } : { name, namespace };
}

/** An unusual selector without `matchLabels` leaves only the labels of the pods. */
function selectorLabels({ selectorLabels: own, template }: Workload): Labels {
  return Object.keys(own).length > 0 ? own : template.labels;
}

function selectorYaml(selector: SpreadConstraint['selector']): object {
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
  const equal = selector?.every(({ operator, values }) => operator === 'In' && values.length === 1);
  return {
    maxSkew,
    topologyKey,
    whenUnsatisfiable: hard ? 'DoNotSchedule' : 'ScheduleAnyway',
    ...(minDomains > 1 ? { minDomains } : {}),
    ...(honorAffinity ? {} : { nodeAffinityPolicy: 'Ignore' }),
    ...(honorTaints ? { nodeTaintsPolicy: 'Honor' } : {}),
    ...(matchLabelKeys.length > 0 ? { matchLabelKeys } : {}),
    labelSelector: equal
      ? { matchLabels: Object.fromEntries(selector!.map(({ key, values }) => [key, values[0]])) }
      : selectorYaml(selector),
  };
}
