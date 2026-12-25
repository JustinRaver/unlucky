import type { SourceFile } from '../src/manifest/parse.ts';
import { changeObjects } from './change.ts';
import { type Json, type Made, makeWorkload } from './workload.ts';

export type ClusterEvent =
  /** Always the first one: somebody applies the changed manifests. */
  | { kind: 'apply' }
  | { kind: 'rollout' | 'bad-rollout' | 'revert'; workload: number }
  | { kind: 'drain' | 'uncordon'; node: number }
  /** The failure and the return of a zone hit all of its nodes. */
  | { kind: 'node-failure' | 'node-back'; nodes: number[] }
  | { kind: 'scale'; workload: number; replicas: number }
  | { kind: 'crash'; workload: number };

export interface Case {
  seed: number;
  namespaces: string[];
  file: SourceFile;
  /** The manifests that the event `apply` brings. */
  changed: SourceFile | null;
  events: ClusterEvent[];
}

const EVENTS = 4;
/** How many cases begin with a change of their manifests. */
const CHANGE_SHARE = 0.35;
const CHANGE_SALT = 0x0c4a9e5d;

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

const HOSTNAME = 'kubernetes.io/hostname';
const ZONE = 'topology.kubernetes.io/zone';

/** A small random cluster with random workloads and events. The same seed gives the same case. */
export function generateCase(seed: number): Case {
  const random = new Random(seed);
  const name = `s${seed}`;
  const own = { 'unlucky.dev/case': name };
  const isTight = random.chance(0.35);
  const nodes = makeNodes(random, name, own, isTight);
  const usesPriority = random.chance(isTight ? 0.7 : 0.1);
  const count = random.chance(0.12) ? 3 : usesPriority || random.chance(0.4) ? 2 : 1;
  const namespaces = count > 1 && random.chance(0.2) ? [name, `${name}-b`] : [name];
  const setting = { own, namespaces, isTight, usesPriority };
  const workloads = Array.from({ length: count }, (_, index) => makeWorkload(random, setting, index));
  const objects: Json[] = [
    ...namespaces.map((namespace) => ({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: namespace, labels: own },
    })),
    ...(usesPriority ? makePriorities(random, name) : []),
    ...namespaces.flatMap((namespace) => makeLimits(random, namespace)),
    ...workloads.flatMap((made) => [
      made.object,
      ...makeBudgets(random, made.namespace, made.name),
      ...(random.chance(0.5) ? [makeService(made.namespace, made.name, { app: made.name })] : []),
    ]),
    ...workloads.flatMap(({ autoscaler }) => (autoscaler ? [autoscaler] : [])),
  ];
  // One Service and one budget over all workloads of a tier.
  const { namespace, tier } = workloads[0]!;
  if (random.chance(0.25)) objects.push(makeService(namespace, 'shared', { tier }));
  if (random.chance(0.1)) objects.push(makeBudget(random, namespace, 'shared', { tier }));
  const events = makeEvents(random, workloads, nodes);
  // With numbers of its own a change leaves the rest of the case as it is.
  const other = new Random(seed ^ CHANGE_SALT);
  const changed = other.chance(CHANGE_SHARE)
    ? changeObjects(other, setting, workloads, objects, (made) =>
        makeBudget(other, made.namespace, made.name, { app: made.name }),
      )
    : null;
  const fileOf = (own: Json[]) => ({
    name: `case-${seed}`,
    text: JSON.stringify({ kind: 'List', items: [...nodes, ...own] }),
  });
  return {
    seed,
    namespaces,
    file: fileOf(objects),
    changed: changed && fileOf(changed),
    events: changed ? [{ kind: 'apply' }, ...events] : events,
  };
}

function makeNodes(random: Random, namespace: string, own: Json, isTight: boolean): MadeNode[] {
  const zones = random.int(1, 3);
  return Array.from({ length: random.int(2, 4) }, (_, index) => {
    const name = `${namespace}-n${index}`;
    const memory = random.chance(0.5) ? '2Gi' : '8Gi';
    const room = isTight
      ? { cpu: String(random.int(1, 3)), memory, pods: '110' }
      : { cpu: '64', memory: '256Gi', pods: '110' };
    const labels = {
      ...own,
      [HOSTNAME]: name,
      ...(random.chance(0.95) ? { [ZONE]: `${namespace}-z${index % zones}` } : {}),
      ...(random.chance(0.5) ? { disk: 'ssd' } : {}),
    };
    const effect = random.pick(['NoSchedule', 'PreferNoSchedule', 'NoExecute']);
    const taints = index > 0 && random.chance(0.12) ? [{ key: 'team', value: 'a', effect }] : [];
    return {
      apiVersion: 'v1',
      kind: 'Node',
      metadata: { name, labels },
      spec: { taints, ...(random.chance(0.05) ? { unschedulable: true } : {}) },
      status: { allocatable: room, capacity: room },
    };
  });
}

interface MadeNode {
  metadata: { labels: Record<string, unknown> };
  spec: { unschedulable?: boolean };
  [field: string]: unknown;
}

function makeService(namespace: string, name: string, selector: Json): Json {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name, namespace },
    spec: { selector, ports: [{ port: 80 }] },
  };
}

/** Quotas always limit the number of pods, too, because this number shows when their status is up to date. */
function makeLimits(random: Random, namespace: string): Json[] {
  const objects: Json[] = [];
  const add = (kind: string, spec: Json) =>
    objects.push({ apiVersion: 'v1', kind, metadata: { name: 'team', namespace }, spec });
  const roll = random.next();
  if (roll < 0.1) add('ResourceQuota', { hard: { pods: String(random.int(2, 6)) } });
  else if (roll < 0.2) {
    const cpu = { [random.pick(['cpu', 'requests.cpu'])]: random.pick(['1', '2', '3']) };
    const memory = random.chance(0.3) ? { 'requests.memory': random.pick(['1Gi', '3Gi']) } : {};
    add('ResourceQuota', { hard: { pods: '20', ...cpu, ...memory } });
  }
  if (random.chance(roll < 0.2 ? 0.6 : 0.06)) {
    const item = random.pick<Json>([
      { defaultRequest: { cpu: '250m', memory: '256Mi' } },
      { default: { cpu: '500m' }, defaultRequest: { cpu: '250m' } },
      { default: { cpu: '500m', memory: '512Mi' } },
      { max: { cpu: '750m' } },
      { min: { cpu: '300m' }, defaultRequest: { cpu: '300m' } },
      { default: { cpu: '1' }, defaultRequest: { cpu: '500m' }, maxLimitRequestRatio: { cpu: '2' } },
    ]);
    add('LimitRange', { limits: [{ type: 'Container', ...item }] });
  }
  return objects;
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
  const names = random.chance(0.06) ? [app, `${app}-second`] : [app];
  return names.map((name) => makeBudget(random, namespace, name, { app }));
}

function makeBudget(random: Random, namespace: string, name: string, matchLabels: Json): Json {
  const amounts = [
    { minAvailable: random.int(0, 3) },
    { minAvailable: random.pick(['50%', '75%', '100%']) },
    { maxUnavailable: random.int(0, 2) },
    { maxUnavailable: random.pick(['25%', '50%']) },
  ];
  return {
    apiVersion: 'policy/v1',
    kind: 'PodDisruptionBudget',
    metadata: { name, namespace },
    spec: {
      ...random.pick(amounts),
      ...(random.chance(0.3) ? { unhealthyPodEvictionPolicy: 'AlwaysAllow' } : {}),
      selector: { matchLabels },
    },
  };
}

function makeEvents(random: Random, workloads: Made[], nodes: MadeNode[]): ClusterEvent[] {
  const events: ClusterEvent[] = [];
  const cordoned = new Set([...nodes.keys()].filter((node) => nodes[node]!.spec.unschedulable));
  const down = new Set<number>();
  const mayFail = (node: number) => node > 0 || !workloads.some(({ isPinned }) => isPinned);
  const broken = new Set<number>();
  const pickWhere = (test: (workload: Made) => boolean) => {
    const matching = workloads.map((_, index) => index).filter((index) => test(workloads[index]!));
    return matching.length > 0 ? random.pick(matching) : null;
  };
  while (events.length < EVENTS) {
    const node = random.int(0, nodes.length - 1);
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
        'zone-failure',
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
        if (down.size > 0 || !mayFail(node)) break;
        down.add(node);
        events.push({ kind: 'node-failure', nodes: [node] });
        break;
      case 'zone-failure': {
        const zoneOf = (index: number) => nodes[index]!.metadata.labels[ZONE] ?? index;
        const zone = [...nodes.keys()].filter((other) => zoneOf(other) === zoneOf(node));
        if (down.size > 0 || !zone.every(mayFail)) break;
        zone.forEach((other) => down.add(other));
        events.push({ kind: 'node-failure', nodes: zone });
        break;
      }
      case 'node-back':
        if (down.size === 0) break;
        events.push({ kind: 'node-back', nodes: [...down] });
        down.clear();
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
