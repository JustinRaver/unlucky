import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import type { NodeSpec } from '../src/manifest/types.ts';
import { planPreemption } from '../src/model/preemption.ts';
import { Scheduler } from '../src/model/scheduler.ts';
import { NodeFlag, Phase } from '../src/model/state.ts';
import { budget, type Json, requests, stateWith, stepperFor, workload } from './build.ts';

const ZONE = 'topology.kubernetes.io/zone';
const HOST = 'kubernetes.io/hostname';
const cores = (cpu: number) => ({ cpu: cpu * 1000 });

/** The nodes that take one more pod of the first workload. */
function feasible(
  objects: Json[],
  nodes: NodeSpec[],
  pods: [number, number, number?][],
  cordoned: number[] = [],
) {
  const stepper = stepperFor(objects, nodes);
  const state = stateWith(stepper, pods);
  for (const node of cordoned) state.head[stepper.codec.layout.node + node] = NodeFlag.Cordoned;
  return new Scheduler(stepper.world, stepper.codec).feasibleNodes(state, 0);
}

const spread = (rule: Json): Json => ({
  topologySpreadConstraints: [
    {
      maxSkew: 1,
      topologyKey: ZONE,
      whenUnsatisfiable: 'DoNotSchedule',
      labelSelector: { matchLabels: { app: 'web' } },
      ...rule,
    },
  ],
});

test('requests count until a terminating pod is gone', () => {
  const nodes = defaultNodes(2, 2, cores(2));
  const web = workload('web', {}, requests('1500m'));
  assert.deepEqual(feasible([web], nodes, [[0, 0]]), [1]);
  assert.deepEqual(feasible([web], nodes, [[0, 0, Phase.Terminating]]), [1]);
});

test('taints, tolerations, node selectors and cordons', () => {
  const nodes = defaultNodes(3, 3);
  nodes[1]!.taints.push({ key: 'team', value: 'a', effect: 'NoSchedule' });
  nodes[2]!.labels = { ...nodes[2]!.labels, disk: 'ssd' };
  assert.deepEqual(feasible([workload('web')], nodes, []), [0, 2]);
  assert.deepEqual(feasible([workload('web')], nodes, [], [0]), [2]);
  assert.deepEqual(feasible([workload('web', {}, { nodeSelector: { disk: 'ssd' } })], nodes, []), [2]);
  const tolerant = workload('web', {}, { tolerations: [{ key: 'team', operator: 'Exists' }] });
  assert.deepEqual(feasible([tolerant], nodes, []), [0, 1, 2]);
});

test('maxSkew compares with the emptiest domain', () => {
  // https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/#example-one-topologyspreadconstraint
  const nodes = defaultNodes(3, 3);
  assert.deepEqual(
    feasible([workload('web', {}, spread({}))], nodes, [
      [0, 0],
      [0, 1],
    ]),
    [2],
  );
  assert.deepEqual(
    feasible([workload('web', {}, spread({ maxSkew: 2 }))], nodes, [
      [0, 0],
      [0, 1],
    ]),
    [0, 1, 2],
  );
});

test('a cordoned node keeps its domain unless nodeTaintsPolicy is Honor', () => {
  // https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/#topologyspreadconstraints-field
  const nodes = defaultNodes(3, 3);
  const pods: [number, number][] = [
    [0, 0],
    [0, 1],
  ];
  assert.deepEqual(feasible([workload('web', {}, spread({}))], nodes, pods, [2]), []);
  assert.deepEqual(
    feasible([workload('web', {}, spread({ nodeTaintsPolicy: 'Honor' }))], nodes, pods, [2]),
    [0, 1],
  );
});

test('nodeAffinityPolicy decides whether nodes that the pod cannot use are domains', () => {
  const nodes = defaultNodes(3, 3);
  for (const node of nodes.slice(0, 2)) node.labels = { ...node.labels, disk: 'ssd' };
  const pod = (rule: Json) => ({ nodeSelector: { disk: 'ssd' }, ...spread(rule) });
  const pods: [number, number][] = [
    [0, 0],
    [0, 1],
  ];
  assert.deepEqual(feasible([workload('web', {}, pod({}))], nodes, pods), [0, 1]);
  assert.deepEqual(feasible([workload('web', {}, pod({ nodeAffinityPolicy: 'Ignore' }))], nodes, pods), []);
});

test('with fewer domains than minDomains the emptiest one counts as empty', () => {
  // https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/#spread-constraint-definition
  const nodes = defaultNodes(2, 2);
  const pods: [number, number][] = [
    [0, 0],
    [0, 1],
  ];
  assert.deepEqual(feasible([workload('web', {}, spread({}))], nodes, pods), [0, 1]);
  assert.deepEqual(feasible([workload('web', {}, spread({ minDomains: 3 }))], nodes, pods), []);
});

const podRule = (kind: string, app: string): Json => ({
  affinity: {
    [kind]: {
      requiredDuringSchedulingIgnoredDuringExecution: [
        { topologyKey: HOST, labelSelector: { matchLabels: { app } } },
      ],
    },
  },
});

test('anti-affinity also holds against a pod that does not have the rule itself', () => {
  const nodes = defaultNodes(3, 3);
  const alone = workload('db', {}, podRule('podAntiAffinity', 'web'));
  assert.deepEqual(
    feasible([workload('web', {}, podRule('podAntiAffinity', 'web'))], nodes, [[0, 1]]),
    [0, 2],
  );
  assert.deepEqual(feasible([workload('web'), alone], nodes, [[1, 1]]), [0, 2]);
});

test('affinity to the own label lets the first pod in anywhere', () => {
  const nodes = defaultNodes(3, 3);
  const web = workload('web', {}, podRule('podAffinity', 'web'));
  assert.deepEqual(feasible([web], nodes, []), [0, 1, 2]);
  assert.deepEqual(feasible([web], nodes, [[0, 1]]), [1]);
  assert.deepEqual(feasible([workload('web', {}, podRule('podAffinity', 'db'))], nodes, []), []);
});

function victims(objects: Json[], nodes: NodeSpec[], pods: [number, number][], allowed: number) {
  const stepper = stepperFor(objects, nodes);
  const { world, codec } = stepper;
  const state = stateWith(stepper, [[0, -1, Phase.Unscheduled], ...pods]);
  const scheduler = new Scheduler(world, codec);
  return planPreemption(world, codec, scheduler, state, state.pods[0]!, () => allowed).map(
    ({ node, victims: indexes, violations }) => ({ node, victims: indexes.length, violations }),
  );
}

test('preemption takes as few pods as possible and prefers a node without a broken budget', () => {
  // https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/#poddisruptionbudget-is-supported-but-not-guaranteed
  const nodes = defaultNodes(2, 2, cores(2));
  const urgent = workload('urgent', {}, { priorityClassName: 'high', ...requests('1') });
  const classes = { kind: 'PriorityClass', metadata: { name: 'high' }, value: 100 };
  const objects = [
    classes,
    urgent,
    workload('covered', {}, requests('1')),
    workload('free', {}, requests('1')),
    budget('covered', { minAvailable: 2 }),
  ];
  assert.deepEqual(
    victims(
      objects,
      nodes,
      [
        [1, 0],
        [1, 0],
        [2, 1],
        [2, 1],
      ],
      0,
    ),
    [{ node: 1, victims: 1, violations: 0 }],
  );
  assert.deepEqual(
    victims(
      objects,
      nodes.slice(0, 1),
      [
        [1, 0],
        [1, 0],
      ],
      0,
    ),
    [{ node: 0, victims: 1, violations: 1 }],
  );
});

test('preemptionPolicy Never waits', () => {
  const nodes = defaultNodes(1, 1, cores(1));
  const classes = {
    kind: 'PriorityClass',
    metadata: { name: 'high' },
    value: 100,
    preemptionPolicy: 'Never',
  };
  const urgent = workload('urgent', {}, { priorityClassName: 'high', ...requests('1') });
  assert.deepEqual(victims([classes, urgent, workload('free', {}, requests('1'))], nodes, [[1, 0]], 0), []);
});

test('a DaemonSet pod counts only its own node for the spread, unless nodeAffinityPolicy is Ignore', () => {
  const daemon = (rule: Json) => workload('web', {}, spread({ minDomains: 3, ...rule }), 'DaemonSet');
  const nodes = defaultNodes(3, 2);
  const pods: [number, number][] = [
    [0, 0],
    [0, 1],
  ];
  assert.ok(feasible([daemon({})], nodes, pods).includes(2));
  assert.deepEqual(feasible([daemon({ nodeAffinityPolicy: 'Ignore' })], nodes, pods), []);
});
