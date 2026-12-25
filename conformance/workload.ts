import type { Random } from './generate.ts';

export type Json = Record<string, unknown>;
const HOSTNAME = 'kubernetes.io/hostname';
const ZONE = 'topology.kubernetes.io/zone';

export interface Setting {
  /** The same on all nodes of the case, so that its pods stay on them. */
  own: Json;
  /** The namespaces of the case; the first one has its name. */
  namespaces: string[];
  /** The nodes have little room, so most pods say how much they need. */
  isTight: boolean;
  usesPriority: boolean;
}

export interface Made {
  name: string;
  namespace: string;
  kind: string;
  tier: string;
  object: Json;
  autoscaler: Json | null;
  /** Its pods name the first node, which then never fails: the model lets such pods wait instead. */
  isPinned: boolean;
  /** Limits for the sizes that an event may set. */
  sizes: [number, number];
}

export function makeWorkload(random: Random, setting: Setting, index: number): Made {
  const { own, namespaces, usesPriority } = setting;
  const name = `w${index}`;
  const namespace = random.pick(namespaces);
  const kind = random.pick([
    'Deployment',
    'Deployment',
    'Deployment',
    'StatefulSet',
    'StatefulSet',
    'DaemonSet',
    'ReplicaSet',
    'Pod',
  ]);
  const metadata = { name, namespace };
  const labels = { app: name, tier: random.pick(['a', 'b']) };
  const tolerations = makeTolerations(random);
  const placement = makePlacement(random, setting, labels, index);
  const { nodeAffinity } = (placement.affinity ?? {}) as Json;
  // Only a real kubelet refuses a pod that does not fit its node.
  const isPinned = kind !== 'DaemonSet' && !setting.isTight && !nodeAffinity && random.chance(0.05);
  const spec = {
    nodeSelector: { ...own, ...(!isPinned && random.chance(0.1) ? { disk: 'ssd' } : {}) },
    ...(isPinned ? { nodeName: `${namespaces[0]}-n0` } : {}),
    ...(tolerations.length > 0 ? { tolerations } : {}),
    ...(usesPriority ? { priorityClassName: `${namespaces[0]}-${random.pick(['low', 'high'])}` } : {}),
    ...placement,
    ...makeContainers(random, setting.isTight),
  };
  const shared = { name, namespace, kind, tier: labels.tier, isPinned };
  if (kind === 'Pod') {
    const object = { apiVersion: 'v1', kind, metadata: { ...metadata, labels }, spec };
    return { ...shared, object, autoscaler: null, sizes: [1, 1] };
  }
  const replicas = random.int(1, 4);
  const hasAutoscaler = kind !== 'DaemonSet' && kind !== 'ReplicaSet' && random.chance(0.25);
  const least = random.int(1, 3);
  const most = least + random.int(1, 2);
  const object = {
    apiVersion: 'apps/v1',
    kind,
    metadata,
    spec: {
      ...(kind === 'DaemonSet' ? {} : { replicas }),
      ...(kind !== 'ReplicaSet' && random.chance(0.1) ? { minReadySeconds: 1 } : {}),
      ...(kind === 'Deployment' && random.chance(0.05) ? { paused: true } : {}),
      ...makeStrategy(random, kind),
      selector: { matchLabels: { app: name } },
      template: { metadata: { labels }, spec },
    },
  };
  return {
    ...shared,
    object,
    autoscaler: hasAutoscaler ? makeAutoscaler(random, kind, metadata, least, most) : null,
    // The autoscaler has to correct a size outside of its limits.
    sizes: hasAutoscaler ? [Math.max(1, least - 1), most + 1] : [0, kind === 'StatefulSet' ? replicas : 5],
  };
}

export function makeTolerations(random: Random): Json[] {
  const tolerations: Json[] = [];
  if (random.chance(0.15)) tolerations.push({ key: 'team', operator: 'Exists' });
  if (random.chance(0.08)) {
    tolerations.push({ key: 'node.kubernetes.io/unschedulable', operator: 'Exists', effect: 'NoSchedule' });
  }
  if (random.chance(0.12)) {
    const seconds = random.pick([0, 1, null]);
    tolerations.push({
      key: 'node.kubernetes.io/unreachable',
      operator: 'Exists',
      effect: 'NoExecute',
      ...(seconds === null ? {} : { tolerationSeconds: seconds }),
    });
  }
  if (random.chance(0.03)) tolerations.push({ operator: 'Exists' });
  return tolerations;
}

export function makeContainers(random: Random, isTight: boolean): Json {
  const container = (name: string, more: Json = {}): Json => {
    const amounts = {
      ...(isTight || random.chance(0.2) ? { cpu: random.pick(['250m', '500m', '1']) } : {}),
      ...(random.chance(isTight ? 0.3 : 0.05) ? { memory: random.pick(['512Mi', '1Gi']) } : {}),
    };
    const hasAmounts = Object.keys(amounts).length > 0;
    const resources = random.chance(0.15) ? { limits: amounts } : { requests: amounts };
    return { name, image: 'registry.example/app', ...(hasAmounts ? { resources } : {}), ...more };
  };
  const containers = [container('main'), ...(random.chance(0.15) ? [container('second')] : [])];
  const initContainers = [
    ...(random.chance(0.1) ? [container('prepare')] : []),
    ...(random.chance(0.08) ? [container('sidecar', { restartPolicy: 'Always' })] : []),
  ];
  return {
    containers,
    ...(initContainers.length > 0 ? { initContainers } : {}),
    ...(random.chance(0.06) ? { overhead: { cpu: '100m' } } : {}),
  };
}

function makeAutoscaler(random: Random, kind: string, metadata: Json, least: number, most: number): Json {
  const direction = random.pick(['scaleUp', 'scaleDown']);
  return {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata,
    spec: {
      scaleTargetRef: { apiVersion: 'apps/v1', kind, name: metadata.name },
      minReplicas: least,
      maxReplicas: most,
      ...(random.chance(0.2) ? { behavior: { [direction]: { selectPolicy: 'Disabled' } } } : {}),
      metrics: [
        {
          type: 'Resource',
          resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 50 } },
        },
      ],
    },
  };
}

export function makeStrategy(random: Random, kind: string): Json {
  if (kind === 'Deployment') {
    if (random.chance(0.15)) return { strategy: { type: 'Recreate' } };
    if (random.chance(0.3)) return {};
    const maxSurge = random.pick([0, 1, 2, '25%', '50%', '100%']);
    const choices = maxSurge === 0 ? [1, 2, '25%', '50%'] : [0, 1, 2, '25%', '34%', '50%'];
    return {
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge, maxUnavailable: random.pick(choices) } },
    };
  }
  const onDelete = random.chance(0.15) ? { updateStrategy: { type: 'OnDelete' } } : null;
  if (kind === 'StatefulSet') {
    return {
      serviceName: 'none',
      ...(random.chance(0.4) ? { podManagementPolicy: 'Parallel' } : {}),
      ...(onDelete ??
        (random.chance(0.15)
          ? { updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: random.int(1, 2) } } }
          : {})),
    };
  }
  if (kind !== 'DaemonSet') return {};
  if (onDelete) return onDelete;
  if (random.chance(0.6)) return {};
  const rollingUpdate = { maxUnavailable: random.pick([1, 2, '50%']) };
  return { updateStrategy: { type: 'RollingUpdate', rollingUpdate } };
}

export function makePlacement(
  random: Random,
  { own, namespaces }: Setting,
  labels: { app: string; tier: string },
  index: number,
): Json {
  const mine = { matchLabels: { app: labels.app } };
  const key = random.pick([HOSTNAME, HOSTNAME, ZONE]);
  const roll = random.next();
  const required = (kind: 'podAffinity' | 'podAntiAffinity', term: Json): Json => ({
    affinity: { [kind]: { requiredDuringSchedulingIgnoredDuringExecution: [term] } },
  });
  // A term without namespaces means the one of the pod itself.
  const where = (): Json => {
    if (namespaces.length === 1 && random.chance(0.8)) return {};
    return random.pick<Json>([{ namespaces }, { namespaceSelector: { matchLabels: own } }, {}]);
  };
  if (roll < 0.18) {
    const labelSelector = random.chance(0.7) ? mine : { matchLabels: { tier: labels.tier } };
    return required('podAntiAffinity', { topologyKey: key, labelSelector, ...where() });
  }
  if (roll < 0.23) return required('podAffinity', { topologyKey: ZONE, labelSelector: mine });
  if (roll < 0.31 && index > 0) {
    const labelSelector = { matchLabels: { app: `w${index - 1}` } };
    const kind = random.pick(['podAffinity', 'podAntiAffinity'] as const);
    return required(kind, { topologyKey: key, labelSelector, ...where() });
  }
  if (roll < 0.55) {
    const constraint = (topologyKey: string): Json => {
      const isHard = random.chance(0.85);
      return {
        maxSkew: random.int(1, 2),
        topologyKey,
        whenUnsatisfiable: isHard ? 'DoNotSchedule' : 'ScheduleAnyway',
        labelSelector: mine,
        ...(isHard && random.chance(0.2) ? { minDomains: random.int(1, 3) } : {}),
        ...(random.chance(0.3) ? { nodeTaintsPolicy: 'Honor' } : {}),
        ...(random.chance(0.2) ? { matchLabelKeys: ['pod-template-hash'] } : {}),
      };
    };
    const keys = random.chance(0.25) ? [HOSTNAME, ZONE] : [key];
    return { topologySpreadConstraints: keys.map(constraint) };
  }
  if (roll < 0.62) {
    const requirement = { key: 'disk', operator: random.pick(['Exists', 'DoesNotExist']) };
    const nodeSelectorTerms = [{ matchExpressions: [requirement] }];
    return {
      affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms } } },
    };
  }
  return {};
}
