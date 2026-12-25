import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Random } from '../conformance/generate.ts';
import { InputError } from '../src/manifest/errors.ts';
import { parseClusterFile } from '../src/manifest/cluster.ts';
import { listCandidates } from '../src/fix/candidates.ts';
import { findFixes } from '../src/fix/search.ts';
import type { EventKind, ModelOptions } from '../src/model/options.ts';
import { DEFAULT_OPTIONS } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import type { Report } from '../src/report/types.ts';
import { budget, type Json, manifests, requests, service, workload } from './build.ts';
import { fullAnswer, groupedAnswer, randomCase, reducedAnswer } from './random.ts';

type Options = Partial<Omit<ModelOptions, 'events'>> & { events?: EventKind[] };

function run(objects: Json[], cluster: Json | null, { events, ...rest }: Options = {}): Report {
  const model = { ...DEFAULT_OPTIONS, ...rest, ...(events ? { events: new Set(events) } : {}) };
  const nodes = cluster ? parseClusterFile(JSON.stringify(cluster), 'cluster') : undefined;
  return check(manifests(...objects), nodes, { model, placement: 'any' }, { now: () => 0 });
}

const found = ({ findings }: Report) =>
  findings.map(({ kind, object, events }) => `${kind} ${object.kind}/${object.name} after ${events}`).sort();

const apart = (app: string): Json => ({
  podAntiAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: [
      { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { app } } },
    ],
  },
});

const pooled = (perClass: number): Json => ({
  nodes: ['spot', 'od'].flatMap((pool) =>
    Array.from({ length: perClass }, (_, index) => ({
      name: `${pool}-${index}`,
      zone: `z${index % 3}`,
      labels: { pool },
    })),
  ),
});

test('a zone failure takes the nodes of every class, however many nodes there are', () => {
  const half = (pool: string) => {
    const object = workload(`web-${pool}`, { replicas: 2 }, { nodeSelector: { pool } });
    const { template } = object.spec as { template: { metadata: { labels: Json } } };
    template.metadata.labels.part = 'web';
    return object;
  };
  const all = { kind: 'Service', metadata: { name: 'web' }, spec: { selector: { part: 'web' } } };
  const objects = [half('spot'), half('od'), all];
  for (const perClass of [3, 6]) {
    const report = run(objects, pooled(perClass), { events: ['zone-failure'] });
    assert.deepEqual(found(report), ['outage Service/web after 1'], `${perClass} nodes of each class`);
  }
});

test('the simplified cluster gives the answers of the full one', () => {
  let compared = 0;
  for (let seed = 1; compared < 60; seed++) {
    const random = new Random(seed);
    const example = randomCase(random, {
      classes: random.int(1, 3),
      cpu: () => null,
      nodes: [4, 7],
      workloads: random.chance(0.7) ? [2, 2] : [1, 1],
      shared: 0.7,
    });
    const reduced = reducedAnswer(example, 8000);
    const full = reduced && fullAnswer(example, 8000);
    if (!full) continue;
    compared++;
    assert.deepEqual(reduced, full, `seed ${seed}`);
  }
});

test('searches of the groups one by one give the answers of one search of everything', () => {
  let compared = 0;
  // The first seeds behind 2020 and 2460 need the search of a blocked drain together with the other groups.
  for (const from of [1, 2020, 2460]) {
    for (let seed = from; seed < from + 15; seed++) {
      const random = new Random(seed);
      const example = randomCase(random, {
        classes: random.int(1, 3),
        cpu: () => random.pick([null, 2, 3, 4]),
        nodes: [2, 4],
        workloads: [2, 3],
        shared: 0.1,
      });
      const grouped = groupedAnswer(example, 20_000);
      const full = grouped && fullAnswer(example, 20_000);
      if (!full) continue;
      compared++;
      assert.deepEqual(grouped, full, `seed ${seed}`);
    }
  }
  assert.ok(compared > 15);
});

test('a pod that no node takes does not keep the scheduler from placing the others', () => {
  const objects = [
    workload('stuck', {}, { nodeSelector: { pool: 'a' } }),
    workload('web', { replicas: 2 }, { nodeSelector: { pool: 'b' } }),
    // Joins the two workloads to one group, because it selects the pods of both.
    {
      kind: 'PodDisruptionBudget',
      metadata: { name: 'both' },
      spec: { maxUnavailable: 1, selector: { matchExpressions: [{ key: 'app', operator: 'Exists' }] } },
    },
  ];
  const cluster = {
    nodes: ['a', 'b', 'b', 'b'].map((pool, index) => ({ zone: `z${index}`, labels: { pool } })),
  };
  const options = { failureBudget: 2, nodesReturn: false };
  const report = run(objects, cluster, { events: ['node-failure'], ...options });
  assert.ok(found(report).includes('stuck-workload Deployment/stuck after 1'));
  assert.ok(!found(report).some((line) => line.startsWith('stuck-workload Deployment/web')));
});

test('a drain waits only for the pods that it found when it began', () => {
  const strategy = { rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } };
  const pod = { tolerations: [{ operator: 'Exists' }], affinity: apart('edge') };
  const report = run([workload('edge', { replicas: 3, strategy }, pod)], null);
  assert.deepEqual(
    report.findings.filter(({ kind }) => kind !== 'outage'),
    [],
  );
});

test('a pod in deletion on a machine that never comes back does not make its Deployment stuck', () => {
  const objects = [
    workload('web', { replicas: 2, strategy: { type: 'Recreate' } }),
    workload('log', {}, {}, 'DaemonSet'),
    workload('db', { replicas: 2 }, {}, 'StatefulSet'),
  ];
  const options: Options = { events: ['node-failure'], nodesReturn: false };
  const stuck = found(run(objects, null, options)).filter((line) => line.startsWith('stuck'));
  assert.deepEqual(stuck, ['stuck-workload StatefulSet/db after 1']);
});

function autoscaled(behavior: Json): Json[] {
  return [
    workload('web'),
    service('web'),
    {
      kind: 'HorizontalPodAutoscaler',
      metadata: { name: 'web' },
      spec: {
        scaleTargetRef: { kind: 'Deployment', name: 'web' },
        minReplicas: 1,
        maxReplicas: 3,
        behavior,
      },
    },
  ];
}

test('an autoscaler with a disabled direction does not scale that way', () => {
  const options: Options = { events: ['scale-down'], defaultMinReady: 2 };
  assert.ok(found(run(autoscaled({}), null, options)).length > 0);
  const steps = (behavior: Json, events: EventKind[]) =>
    run(autoscaled(behavior), null, { events, defaultMinReady: 9 }).bounds.states;
  const disabled = { selectPolicy: 'Disabled' };
  assert.ok(steps({ scaleDown: disabled }, ['scale-down']) < steps({}, ['scale-down']));
  assert.ok(steps({ scaleUp: disabled }, ['scale-up']) < steps({}, ['scale-up']));
  const slow = { stabilizationWindowSeconds: 300, policies: [{ type: 'Pods', value: 1, periodSeconds: 60 }] };
  assert.equal(steps({ scaleDown: slow }, ['scale-down']), steps({}, ['scale-down']));
});

const quota = (hard: Json): Json => ({ kind: 'ResourceQuota', metadata: { name: 'team' }, spec: { hard } });
const limits = (item: Json): Json => ({
  kind: 'LimitRange',
  metadata: { name: 'defaults' },
  spec: { limits: [{ type: 'Container', ...item }] },
});
const starts = (objects: Json[], cluster: Json | null = null) =>
  !run(objects, cluster, { events: ['crash'] }).findings.some(({ kind }) => kind === 'cannot-start');

test('a LimitRange fills in the requests that a quota asks for', () => {
  const objects = [workload('web', { replicas: 2 }), service('web'), quota({ cpu: '1' })];
  assert.ok(!starts(objects));
  assert.ok(starts([...objects, limits({ defaultRequest: { cpu: '100m' } })]));
  assert.ok(starts([...objects, limits({ default: { cpu: '200m' } })]));
  assert.ok(!starts([...objects, limits({ defaultRequest: { cpu: '800m' } })]), 'two pods need 1600m');
});

test('a LimitRange rejects pods outside of its limits', () => {
  const objects = [workload('web', {}, requests('500m')), service('web')];
  assert.ok(starts([...objects, limits({ min: { cpu: '100m' } })]));
  assert.ok(!starts([...objects, limits({ min: { cpu: '600m' } })]));
  const report = run([...objects, limits({ max: { cpu: '400m' } })], null);
  assert.match(report.findings[0]!.why[0]!, /more cpu than the maximum of LimitRange\/defaults/);
});

test('a quota wants a request in each container, and zero is one', () => {
  const container = (name: string, amounts: Json) => ({
    name,
    image: 'app',
    resources: { requests: amounts },
  });
  const withContainers = (...containers: Json[]) => [
    workload('web', {}, { containers }),
    service('web'),
    quota({ cpu: '4' }),
  ];
  assert.ok(!starts(withContainers(container('main', { cpu: '1' }), container('log', {}))));
  assert.ok(starts(withContainers(container('main', { cpu: '1' }), container('log', { cpu: '0' }))));
  const init = { containers: [container('main', { cpu: '1' })], initContainers: [container('init', {})] };
  assert.ok(!starts([workload('web', {}, init), service('web'), quota({ cpu: '4' })]));
});

test('storage without a limit has room for every request', () => {
  const pod = {
    containers: [{ name: 'main', image: 'app', resources: { requests: { 'ephemeral-storage': '1Gi' } } }],
  };
  const objects = [workload('web', { replicas: 2 }, pod), service('web')];
  assert.ok(starts(objects, { nodes: [{ count: 2, cpu: 2 }] }));
  assert.ok(!starts(objects, { nodes: [{ count: 1, cpu: 2, 'ephemeral-storage': '1536Mi' }] }));
});

test('a version of a StatefulSet with OnDelete reaches a pod when it is replaced', () => {
  const objects = [
    workload(
      'db',
      { replicas: 2, updateStrategy: { type: 'OnDelete' } },
      { affinity: apart('db') },
      'StatefulSet',
    ),
    service('db'),
    budget('db', { maxUnavailable: 1 }),
  ];
  const report = run(objects, null, { events: ['bad-rollout', 'drain'], budget: 3 });
  assert.ok(found(report).includes('stuck-drain PodDisruptionBudget/db after 3'), found(report).join());
});

test('a deleted node is no topology domain, a cordoned one is', () => {
  const labelSelector = { matchLabels: { app: 'web' } };
  const spread = {
    maxSkew: 1,
    topologyKey: 'kubernetes.io/hostname',
    whenUnsatisfiable: 'DoNotSchedule',
    labelSelector,
  };
  const objects = [workload('web', { replicas: 3 }, { topologySpreadConstraints: [spread] }), service('web')];
  const stuck = (drainedNodes: ModelOptions['drainedNodes']) =>
    found(run(objects, null, { events: ['drain'], budget: 1, drainedNodes }));
  assert.deepEqual(stuck('stay'), ['stuck-workload Deployment/web after 1']);
  assert.deepEqual(stuck('leave'), []);
});

test('manifests that the API server rejects are errors with a place', () => {
  const rejected = (object: Json, message: RegExp) =>
    assert.throws(
      () => manifests(object),
      (error) => error instanceof InputError && message.test(error.message),
    );
  const strategy = { rollingUpdate: { maxSurge: 0, maxUnavailable: 0 } };
  rejected(workload('web', { strategy }), /test:1: .*web.*one of them must be above 0/);
  rejected(
    budget('web', { minAvailable: 1, maxUnavailable: 1 }),
    /test:1: .*both minAvailable and maxUnavailable/,
  );
});

test('objects that select nothing and minimums for nobody do not pass silently', () => {
  const autoscaler = {
    kind: 'HorizontalPodAutoscaler',
    metadata: { name: 'old' },
    spec: { scaleTargetRef: { kind: 'Deployment', name: 'gone' }, minReplicas: 1, maxReplicas: 3 },
  };
  const { notes } = run(
    [workload('web'), service('web'), budget('other', { minAvailable: 1 }), autoscaler],
    null,
  );
  assert.deepEqual(
    notes.map(({ object }) => object),
    ['PodDisruptionBudget/other', 'HorizontalPodAutoscaler/old'],
  );
  assert.throws(
    () => run([workload('web'), service('web')], null, { minReady: new Map([['nope', 2]]) }),
    /--min nope: .* names here are web/,
  );
});

test('a workload that another drain locks out is reported, too', () => {
  const objects = [
    workload('blocker', { replicas: 1 }),
    budget('blocker', { minAvailable: 1 }),
    workload('gpu', { replicas: 1 }, { nodeSelector: { pool: 'gpu' } }),
  ];
  const cluster = { nodes: [{ labels: { pool: 'gpu' } }, { labels: { pool: 'cpu' } }] };
  const report = run(objects, cluster, { events: ['drain'], budget: 1 });
  assert.ok(found(report).includes('stuck-workload Deployment/gpu after 1'), found(report).join());
});

test('the fix for a replicas field beside an autoscaler is a list of steps, not a patch', () => {
  const objects = autoscaled({}).map((object) =>
    object.kind === 'Deployment'
      ? workload('web', { replicas: 1 })
      : object.kind === 'HorizontalPodAutoscaler'
        ? {
            ...object,
            spec: {
              scaleTargetRef: { kind: 'Deployment', name: 'web' },
              minReplicas: 3,
              maxReplicas: 4,
            },
          }
        : object,
  );
  const model = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(['rollout']), defaultMinReady: 2 };
  const nodes = parseClusterFile('nodes: [{count: 3}]', 'cluster');
  const [fix] = findFixes(manifests(...objects), nodes, { model, placement: 'any' }, () => 0);
  assert.equal(fix?.patch, '');
  assert.match(fix.steps.join('\n'), /edit-last-applied deployment\/web/);
});

test('a fix brings what the rollout that applies it needs', () => {
  // The old pods still refuse new ones on their nodes, so with maxUnavailable 0 the new version never starts.
  const strategy = { rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } };
  const objects = [workload('web', { replicas: 3, strategy }, { affinity: apart('web') }), service('web')];
  const model = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(['drain']), drainedNodes: 'stay' as const };
  const nodes = parseClusterFile('nodes: [{count: 3}]', 'cluster');
  const [fix] = findFixes(manifests(...objects), nodes, { model, placement: 'likely' }, () => 0);
  assert.deepEqual(fix?.changes?.toSorted(), [
    'Deployment/web: maxSurge: 0, maxUnavailable: 1',
    'Deployment/web: required pod anti-affinity becomes preferred',
  ]);
  assert.deepEqual(fix.rollouts, ['Deployment/web']);
});

test('the patch for a preferred anti-affinity keeps all fields of the term', () => {
  const required = {
    topologyKey: 'kubernetes.io/hostname',
    labelSelector: { matchLabels: { app: 'web' } },
    namespaces: ['default'],
    namespaceSelector: { matchLabels: { team: 'a' } },
    matchLabelKeys: ['pod-template-hash'],
  };
  const affinity = { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [required] } };
  const all = manifests(workload('web', { replicas: 3 }, { affinity }));
  const candidate = listCandidates(all, all).find(({ title }) => title.includes('becomes preferred'))!;
  const patch = JSON.stringify(candidate.patch(candidate.apply(all)));
  for (const field of [
    '"namespaces":["default"]',
    '"namespaceSelector"',
    '"matchLabelKeys":["pod-template-hash"]',
  ]) {
    assert.ok(patch.includes(field), field);
  }
});
