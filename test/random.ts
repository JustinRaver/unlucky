import { Random } from '../conformance/generate.ts';
import { Allowance } from '../src/check/allowance.ts';
import { GroupSearch } from '../src/check/ways.ts';
import { parseClusterFile, ZONE, HOSTNAME } from '../src/manifest/cluster.ts';
import type { Manifests, NodeSpec } from '../src/manifest/types.ts';
import { initialStates } from '../src/model/initial.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS, type EventKind, type ModelOptions } from '../src/model/options.ts';
import { reduceCluster } from '../src/model/reduce.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';
import { Search, type Property } from '../src/search/search.ts';
import { budget, type Json, manifests, service, workload } from './build.ts';

export interface RandomCase {
  objects: Json[];
  cluster: Json;
  manifests: Manifests;
  nodes: NodeSpec[];
  options: ModelOptions;
}

export interface CaseShape {
  /** Kinds of nodes that rules can tell apart. */
  classes: number;
  /** CPU of each node in cores; `null` for unlimited. */
  cpu: () => number | null;
  nodes: [number, number];
  workloads: [number, number];
}

/** Small manifests on a small cluster, with rules that tell apart nodes, zones and pods. */
export function randomCase(random: Random, shape: CaseShape): RandomCase {
  const zones = random.int(1, 3);
  const cpu = shape.cpu();
  const cluster = {
    nodes: Array.from({ length: random.int(...shape.nodes) }, (_, index) => ({
      zone: `z${random.chance(0.8) ? index % zones : random.int(0, zones - 1)}`,
      labels: { pool: `p${index % shape.classes}` },
      ...(cpu === null ? {} : { cpu }),
    })),
  };
  const names = Array.from({ length: random.int(...shape.workloads) }, (_, index) => `w${index}`);
  const objects = names.flatMap((name) => randomWorkload(random, name, shape.classes, cpu !== null));
  if (names.length > 1 && random.chance(0.7)) {
    objects.push({ kind: 'Service', metadata: { name: 'all' }, spec: { selector: { team: 'a' } } });
  }
  const events = new Set(EVENT_KINDS.filter(() => random.chance(0.6)));
  if (events.size === 0) events.add('zone-failure');
  const options: ModelOptions = {
    ...DEFAULT_OPTIONS,
    events: events as ReadonlySet<EventKind>,
    budget: random.pick([1, 1, 2]),
    failureBudget: random.int(1, 2),
    parallelDrains: random.int(1, 2),
    nodesReturn: random.chance(0.8),
    drainedNodes: random.pick(['return', 'return', 'stay', 'leave']),
    defaultMinReady: random.chance(0.8) ? 1 : 2,
  };
  return {
    objects,
    cluster,
    manifests: manifests(...objects),
    nodes: parseClusterFile(JSON.stringify(cluster), 'random'),
    options,
  };
}

function randomWorkload(random: Random, name: string, classes: number, isSized: boolean): Json[] {
  const kind = random.pick(['Deployment', 'Deployment', 'Deployment', 'StatefulSet', 'ReplicaSet']);
  const labelSelector = { matchLabels: { app: name } };
  const topologyKey = random.pick([HOSTNAME, ZONE]);
  const roll = random.next();
  const pod: Json = {
    ...(random.chance(classes > 1 ? 0.75 : 0)
      ? { nodeSelector: { pool: `p${random.int(0, classes - 1)}` } }
      : {}),
    ...(random.chance(0.1) ? { tolerations: [{ operator: 'Exists' }] } : {}),
    ...(roll < 0.2
      ? {
          topologySpreadConstraints: [
            { maxSkew: random.int(1, 2), topologyKey, whenUnsatisfiable: 'DoNotSchedule', labelSelector },
          ],
        }
      : roll < 0.35
        ? {
            affinity: {
              podAntiAffinity: {
                requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey, labelSelector }],
              },
            },
          }
        : {}),
  };
  const cpu = random.pick(['250m', '500m', '1', '1500m']);
  if (isSized && random.chance(0.85)) {
    pod.containers = [{ name: 'main', image: 'app', resources: { requests: { cpu } } }];
  }
  const spec: Json = {
    replicas: random.int(1, 3),
    ...(kind === 'StatefulSet' && random.chance(0.4) ? { podManagementPolicy: 'Parallel' } : {}),
    ...(kind === 'Deployment' && random.chance(0.5)
      ? { strategy: { rollingUpdate: { maxSurge: random.int(0, 1), maxUnavailable: 1 } } }
      : {}),
  };
  const object = workload(name, spec, pod, kind);
  const { metadata } = (object.spec as { template: { metadata: { labels: Json } } }).template;
  metadata.labels.team = 'a';
  return [
    object,
    ...(random.chance(0.8) ? [service(name)] : []),
    ...(random.chance(0.6)
      ? [budget(name, random.pick([{ maxUnavailable: 1 }, { minAvailable: 1 }, { minAvailable: '60%' }]))]
      : []),
  ];
}

/** Fewest events for each property that can break, as sorted lines; `null` when there are too many states. */
export function fullAnswer({ manifests, nodes, options }: RandomCase, maxStates: number): string[] | null {
  const stepper = new Stepper(compileWorld(manifests, nodes, options));
  stepper.filter = { events: true, controllersFirst: true, preferredNodes: false };
  const start = initialStates(stepper, (states) => states < maxStates);
  if (!start.complete) return null;
  const limits = { maxStates, maxEvents: options.budget, traps: true, stopAtFirst: false };
  const { violations, complete } = new Search(stepper, limits).run(start.states);
  return complete ? linesOf(violations) : null;
}

/** The same from the search that `check` uses; `null` when the case is not one that it makes smaller. */
export function reducedAnswer({ manifests, nodes, options }: RandomCase, maxStates: number): string[] | null {
  if (!reduceCluster(compileWorld(manifests, nodes, options))) return null;
  const allowance = new Allowance(maxStates, 1, () => 0);
  const { ways } = new GroupSearch(manifests, nodes, { model: options, likelyOnly: false, allowance }).run();
  return linesOf(ways);
}

export function linesOf(found: { property: Property; events: number }[]): string[] {
  return found.map(({ property, events }) => `${JSON.stringify(property)} after ${events}`).sort();
}
