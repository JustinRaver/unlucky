import type { SourceFile } from '../src/manifest/parse.ts';

export type ClusterEvent =
  | { kind: 'rollout' | 'bad-rollout' | 'revert'; workload: number }
  | { kind: 'drain' | 'uncordon' | 'node-failure' | 'node-back'; node: number }
  | { kind: 'scale'; workload: number; replicas: number }
  | { kind: 'crash'; workload: number };

export interface Case {
  seed: number;
  namespace: string;
  file: SourceFile;
  events: ClusterEvent[];
}

const EVENTS = 4;

/** Mulberry32: small, fast and the same on every machine. */
export class Random {
  #state: number;

  constructor(seed: number) {
    this.#state = seed;
  }

  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  /** From `least` to `most`, both included. */
  int(least: number, most: number): number {
    return least + Math.floor(this.next() * (most - least + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
}

type Json = Record<string, unknown>;
const HOSTNAME = 'kubernetes.io/hostname';
const ZONE = 'topology.kubernetes.io/zone';

/** A small random cluster with random workloads and events. The same seed gives the same case. */
export function generateCase(seed: number): Case {
  const random = new Random(seed);
  const namespace = `s${seed}`;
  const own = { 'unlucky.dev/case': namespace };
  const isTight = random.chance(0.35);
  const zones = random.int(1, 3);
  const nodes = Array.from({ length: random.int(2, 4) }, (_, index): Json => {
    const name = `${namespace}-n${index}`;
    const room = isTight
      ? { cpu: String(random.int(1, 3)), memory: '8Gi', pods: '110' }
      : { cpu: '64', memory: '256Gi', pods: '110' };
    const labels = {
      ...own,
      [HOSTNAME]: name,
      ...(random.chance(0.95) ? { [ZONE]: `${namespace}-z${index % zones}` } : {}),
      ...(random.chance(0.5) ? { disk: 'ssd' } : {}),
    };
    const taints = random.chance(0.12)
      ? [{ key: 'team', value: 'a', effect: random.pick(['NoSchedule', 'PreferNoSchedule']) }]
      : [];
    return {
      apiVersion: 'v1',
      kind: 'Node',
      metadata: { name, labels },
      spec: { taints },
      status: { allocatable: room, capacity: room },
    };
  });

  const usesPriority = random.chance(isTight ? 0.7 : 0.1);
  const count = usesPriority || random.chance(0.4) ? 2 : 1;
  const workloads = Array.from({ length: count }, (_, index) =>
    makeWorkload(random, namespace, own, index, isTight, usesPriority),
  );
  const objects: Json[] = [
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } },
    ...(usesPriority ? makePriorities(random, namespace) : []),
    ...workloads.flatMap(({ object, name }) => [object, ...makeBudgets(random, namespace, name)]),
    ...workloads.flatMap(({ autoscaler }) => (autoscaler ? [autoscaler] : [])),
  ];
  if (random.chance(0.12)) {
    const hard = { pods: String(random.int(2, 6)) };
    objects.push({
      apiVersion: 'v1',
      kind: 'ResourceQuota',
      metadata: { name: 'team', namespace },
      spec: { hard },
    });
  }
  return {
    seed,
    namespace,
    file: { name: `case-${seed}`, text: JSON.stringify({ kind: 'List', items: [...nodes, ...objects] }) },
    events: makeEvents(random, workloads, nodes.length),
  };
}

interface Made {
  name: string;
  kind: string;
  object: Json;
  autoscaler: Json | null;
  sizes: [number, number];
}

function makeWorkload(
  random: Random,
  namespace: string,
  own: Json,
  index: number,
  isTight: boolean,
  usesPriority: boolean,
): Made {
  const name = `w${index}`;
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
  const spec = {
    nodeSelector: { ...own, ...(random.chance(0.1) ? { disk: 'ssd' } : {}) },
    ...(random.chance(0.15) ? { tolerations: [{ key: 'team', operator: 'Exists' }] } : {}),
    ...(usesPriority ? { priorityClassName: `${namespace}-${random.pick(['low', 'high'])}` } : {}),
    ...makePlacement(random, labels),
    containers: [
      {
        name: 'main',
        image: 'registry.example/app',
        ...(isTight || random.chance(0.2)
          ? { resources: { requests: { cpu: random.pick(['500m', '1']) } } }
          : {}),
      },
    ],
  };
  if (kind === 'Pod') {
    return {
      name,
      kind,
      object: { apiVersion: 'v1', kind, metadata: { ...metadata, labels }, spec },
      autoscaler: null,
      sizes: [1, 1],
    };
  }
  const replicas = random.int(1, 4);
  const hasAutoscaler = kind !== 'DaemonSet' && kind !== 'ReplicaSet' && random.chance(0.25);
  const least = random.int(1, 3);
  const most = least + random.int(1, 2);
  const minReadySeconds = kind !== 'ReplicaSet' && random.chance(0.1) ? { minReadySeconds: 1 } : {};
  const object = {
    apiVersion: 'apps/v1',
    kind,
    metadata,
    spec: {
      ...(kind === 'DaemonSet' ? {} : { replicas }),
      ...minReadySeconds,
      ...makeStrategy(random, kind),
      selector: { matchLabels: { app: name } },
      template: { metadata: { labels }, spec },
    },
  };
  const autoscaler = hasAutoscaler
    ? {
        apiVersion: 'autoscaling/v2',
        kind: 'HorizontalPodAutoscaler',
        metadata,
        spec: {
          scaleTargetRef: { apiVersion: 'apps/v1', kind, name },
          minReplicas: least,
          maxReplicas: most,
          metrics: [
            {
              type: 'Resource',
              resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 50 } },
            },
          ],
        },
      }
    : null;
  return {
    name,
    kind,
    object,
    autoscaler,
    sizes: hasAutoscaler ? [least, most] : [0, kind === 'StatefulSet' ? replicas : 5],
  };
}

function makeStrategy(random: Random, kind: string): Json {
  if (kind === 'Deployment') {
    if (random.chance(0.15)) return { strategy: { type: 'Recreate' } };
    if (random.chance(0.3)) return {};
    const maxSurge = random.pick([0, 1, 2, '25%', '50%', '100%']);
    const choices = maxSurge === 0 ? [1, 2, '25%', '50%'] : [0, 1, 2, '25%', '34%', '50%'];
    return {
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge, maxUnavailable: random.pick(choices) } },
    };
  }
  if (kind === 'StatefulSet') {
    return {
      serviceName: 'none',
      ...(random.chance(0.4) ? { podManagementPolicy: 'Parallel' } : {}),
      ...(random.chance(0.15)
        ? { updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: random.int(1, 2) } } }
        : {}),
    };
  }
  if (kind === 'DaemonSet' && random.chance(0.4)) {
    return {
      updateStrategy: {
        type: 'RollingUpdate',
        rollingUpdate: { maxUnavailable: random.pick([1, 2, '50%']) },
      },
    };
  }
  return {};
}

function makePlacement(random: Random, labels: { app: string; tier: string }): Json {
  const mine = { matchLabels: { app: labels.app } };
  const key = random.pick([HOSTNAME, HOSTNAME, ZONE]);
  const roll = random.next();
  if (roll < 0.18) {
    const labelSelector = random.chance(0.7) ? mine : { matchLabels: { tier: labels.tier } };
    return {
      affinity: {
        podAntiAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: key, labelSelector }],
        },
      },
    };
  }
  if (roll < 0.25) {
    return {
      affinity: {
        podAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: ZONE, labelSelector: mine }],
        },
      },
    };
  }
  if (roll < 0.5) {
    const constraint = {
      maxSkew: random.int(1, 2),
      topologyKey: key,
      whenUnsatisfiable: random.chance(0.85) ? 'DoNotSchedule' : 'ScheduleAnyway',
      labelSelector: mine,
    };
    return {
      topologySpreadConstraints: [
        {
          ...constraint,
          ...(constraint.whenUnsatisfiable === 'DoNotSchedule' && random.chance(0.2)
            ? { minDomains: random.int(1, 3) }
            : {}),
          ...(random.chance(0.3) ? { nodeTaintsPolicy: 'Honor' } : {}),
          ...(random.chance(0.15) ? { nodeAffinityPolicy: 'Ignore' } : {}),
          ...(random.chance(0.2) ? { matchLabelKeys: ['pod-template-hash'] } : {}),
        },
      ],
    };
  }
  if (roll < 0.58) {
    const requirement = { key: 'disk', operator: random.pick(['Exists', 'DoesNotExist']) };
    return {
      affinity: {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: [{ matchExpressions: [requirement] }],
          },
        },
      },
    };
  }
  return {};
}

function makePriorities(random: Random, namespace: string): Json[] {
  const policy = random.chance(0.2) ? { preemptionPolicy: 'Never' } : {};
  return [
    {
      apiVersion: 'scheduling.k8s.io/v1',
      kind: 'PriorityClass',
      metadata: { name: `${namespace}-low` },
      value: 10,
    },
    {
      apiVersion: 'scheduling.k8s.io/v1',
      kind: 'PriorityClass',
      metadata: { name: `${namespace}-high` },
      value: 1000,
      ...policy,
    },
  ];
}

function makeBudgets(random: Random, namespace: string, app: string): Json[] {
  if (random.chance(0.4)) return [];
  const amounts = [
    { minAvailable: random.int(0, 3) },
    { minAvailable: random.pick(['50%', '75%', '100%']) },
    { maxUnavailable: random.int(0, 2) },
    { maxUnavailable: random.pick(['25%', '50%']) },
  ];
  const budget = (name: string): Json => ({
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name, namespace },
    spec: {
      ...random.pick(amounts),
      ...(random.chance(0.3) ? { unhealthyPodEvictionPolicy: 'AlwaysAllow' } : {}),
      selector: { matchLabels: { app } },
    },
  });
  return random.chance(0.06) ? [budget(app), budget(`${app}-second`)] : [budget(app)];
}

function makeEvents(random: Random, workloads: Made[], nodes: number): ClusterEvent[] {
  const events: ClusterEvent[] = [];
  const cordoned = new Set<number>();
  const down = new Set<number>();
  const broken = new Set<number>();
  const pickWhere = (test: (workload: Made) => boolean) => {
    const matching = workloads.map((_, index) => index).filter((index) => test(workloads[index]!));
    return matching.length > 0 ? random.pick(matching) : null;
  };
  while (events.length < EVENTS) {
    const node = random.int(0, nodes - 1);
    switch (
      random.pick([
        'rollout',
        'rollout',
        'bad-rollout',
        'revert',
        'drain',
        'drain',
        'uncordon',
        'node-failure',
        'node-back',
        'scale',
        'scale',
        'crash',
      ] as const)
    ) {
      case 'rollout':
      case 'bad-rollout': {
        const workload = pickWhere(({ kind }) => kind !== 'Pod' && kind !== 'ReplicaSet');
        if (workload === null) break;
        const kind = random.chance(0.25) ? 'bad-rollout' : 'rollout';
        if (kind === 'bad-rollout') broken.add(workload);
        else broken.delete(workload);
        events.push({ kind, workload });
        break;
      }
      case 'revert': {
        const [workload] = broken;
        if (workload === undefined) break;
        broken.delete(workload);
        events.push({ kind: 'revert', workload });
        break;
      }
      case 'drain':
        if (cordoned.has(node) || down.has(node)) break;
        cordoned.add(node);
        events.push({ kind: 'drain', node });
        break;
      case 'uncordon':
        if (!cordoned.delete(node)) break;
        events.push({ kind: 'uncordon', node });
        break;
      case 'node-failure':
        if (down.size > 0) break;
        down.add(node);
        events.push({ kind: 'node-failure', node });
        break;
      case 'node-back':
        if (!down.delete(node)) break;
        events.push({ kind: 'node-back', node });
        break;
      case 'scale': {
        const workload = pickWhere(({ kind }) => kind !== 'Pod' && kind !== 'DaemonSet');
        if (workload === null) break;
        events.push({ kind: 'scale', workload, replicas: random.int(...workloads[workload]!.sizes) });
        break;
      }
      case 'crash':
        events.push({ kind: 'crash', workload: random.int(0, workloads.length - 1) });
        break;
    }
  }
  return events;
}
