import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ClusterEvent, generateCase } from '../conformance/generate.ts';
import { explainDifference, type Known } from '../conformance/known.ts';
import { Reference } from '../conformance/reference.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS } from '../src/model/options.ts';
import type { State } from '../src/model/state.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';
import { hasQuotaRace } from '../src/replay/replay.ts';
import type { KubeObject } from '../src/replay/api.ts';
import { type Everything, unfinishedWork } from '../src/replay/unfinished.ts';

function start(seed: number, budget: number): { reference: Reference; events: ClusterEvent[] } {
  const { file, events } = generateCase(seed);
  const manifests = parseManifests([file]);
  for (const event of events) {
    if (event.kind === 'scale') manifests.workloads[event.workload]!.scaledTo = event.replicas;
  }
  const options = {
    ...DEFAULT_OPTIONS,
    events: new Set(EVENT_KINDS),
    races: true,
    budget,
    failureBudget: 99,
    drainedNodes: 'stay' as const,
  };
  // Another node of the shared cluster stays alive.
  const outsider = { ...manifests.nodes[0]!, name: 'outsider', labels: {} };
  const world = compileWorld(manifests, [...manifests.nodes, outsider], options);
  const reference = new Reference(new Stepper(world), 300_000, true);
  assert.ok(reference.settle());
  return { reference, events };
}

/** Keeps the settled states that have all these lines. */
function keep(reference: Reference, lines: string[]): State[] {
  reference.possible = reference.possible.filter((state) => {
    const own = reference.snapshot(state);
    return lines.every((line) => own.includes(line));
  });
  assert.ok(reference.possible.length > 0);
  return reference.possible;
}

const hasOneWith = (states: string[][], lines: string[]) =>
  states.some((state) => lines.every((line) => state.includes(line)));

/** Case 200000122: a quota of 2 pods for a parallel StatefulSet w0 with 4 replicas. */
test('a parallel StatefulSet creates another ordinal while it still sees the stopped pod', () => {
  const { reference, events } = start(200000122, 0);
  const pod = (ordinal: number, where: string) => `pod StatefulSet/w0-${ordinal} version 0 ${where}`;
  const node = (index: number) => `on s200000122-n${index} ready`;
  keep(reference, [pod(0, node(0)), pod(2, node(1))]);
  for (const event of events.slice(0, 2)) {
    reference.apply(event);
    reference.settle();
  }
  const before = keep(reference, [pod(0, node(0)), pod(1, 'waiting')]);
  const drain = events[2]!;
  const seen = [pod(1, 'waiting'), pod(2, 'waiting')];
  assert.ok(hasOneWith(reference.settleWithEarlyQuota(before, drain)!, seen));
  reference.apply(drain);
  assert.ok(
    !hasOneWith(
      reference.settle()!.map((state) => reference.snapshot(state)),
      seen,
    ),
  );
});

/** Case 201000082: a Deployment with a quota for 2 of its 3 pods; the controller shrinks the wrong old ReplicaSet. */
test('a rollout shrinks another ReplicaSet while the first one still reports a lost pod as available', () => {
  const { reference, events } = start(201000082, 3);
  const pod = (revision: number, where: string) =>
    `pod Deployment/w0 version ${revision} on s201000082-${where}`;
  keep(reference, [pod(0, 'n0 ready'), pod(0, 'n1 ready')]);
  reference.apply(events[0]!);
  reference.settle();
  keep(reference, [pod(0, 'n0 ready'), pod(0, 'n1 ready')]);
  reference.apply(events[1]!);
  reference.settle();
  const before = keep(reference, [pod(0, 'n0 ready'), pod(0, 'n3 ready')]);
  const rollout = events[2]!;
  const seen = [
    pod(0, 'n0 ready'),
    pod(1, 'n2 unready'),
    'Deployment/w0 version 0 wants 2',
    'Deployment/w0 version 1 wants 1',
    'Deployment/w0 version 2 wants 1',
    'Service/w0 has 1 ready endpoints',
  ];
  assert.ok(hasOneWith(reference.settleWithOldAvailability(before, rollout)!, seen));
  reference.apply(rollout);
  assert.ok(
    !hasOneWith(
      reference.settle()!.map((state) => reference.snapshot(state)),
      seen,
    ),
  );
});

test('each repeated race excuses only its own states, under its own name', () => {
  const seen = ['pod a waiting'];
  const none = { oldBudgets: new Set<string>(), exceedsQuota: false, replacedTwice: new Set<string>() };
  const reasonOf = (facts: object): Known | null =>
    explainDifference(seen, [['pod b waiting']], { ...none, ...facts });
  assert.equal(reasonOf({ withEarlyQuota: () => [seen] }), 'early-quota');
  assert.equal(reasonOf({ withOldAvailability: () => [seen] }), 'old-availability');
  assert.equal(reasonOf({ withEarlyQuota: () => [['pod c waiting']], withOldAvailability: () => [] }), null);
});

/** Replay 209000013: a quota of 4 pods, 3 in use, and a rollout in which both versions want one more. */
test('two ReplicaSets of one Deployment race for the last room of a quota', () => {
  const { reference, events } = start(209000013, 1);
  const { stepper } = reference;
  const { codec, world } = stepper;
  const deployment = world.workloads.find(({ spec }) => spec.kind === 'Deployment')!;
  const rollout = events.find(({ kind }) => kind === 'bad-rollout')!;
  const state = stepper.newState();
  state.copyFrom(reference.possible[0]!);
  const pods = [...state.pods.subarray(0, state.count)].filter(
    (pod) => stepper.workloadOf(pod) === deployment,
  );
  state.removeAt(state.indexOf(pods[0]!));
  assert.equal(hasQuotaRace(stepper, [state]), false);
  reference.possible = [state];
  reference.apply(rollout);
  const both = reference.possible[0]!;
  const sizes = codec.offset(deployment) + 4;
  both.head[sizes + both.head[codec.offset(deployment)]!] = 1;
  assert.equal(hasQuotaRace(stepper, [both]), true);
});

test('a cluster is not at rest while a quota has no limits in its status', () => {
  const quota = (status: object): KubeObject => ({
    kind: 'ResourceQuota',
    metadata: { name: 'team', namespace: 'a' },
    spec: { hard: { 'requests.memory': '1Gi' } },
    status: { ...status },
  });
  const everything = (status: object): Everything => ({
    pods: [],
    nodes: [],
    deployments: [],
    statefulSets: [],
    daemonSets: [],
    replicaSets: [],
    budgets: [],
    quotas: [quota(status)],
    autoscalers: [],
    services: [],
    endpointSlices: [],
  });
  const workOf = (status: object) =>
    unfinishedWork(everything(status), { silentNodes: new Set(), gated: false });
  assert.match(workOf({})!, /team: has no limits in its status yet/);
  assert.equal(workOf({ hard: { 'requests.memory': '1Gi' }, used: { 'requests.memory': '0' } }), null);
});
