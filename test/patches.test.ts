import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFixes } from '../src/fix/search.ts';
import type { SearchOptions } from '../src/check/options.ts';
import { defaultNodes, parseClusterFile } from '../src/manifest/cluster.ts';
import { DEFAULT_OPTIONS, type EventKind } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import { renderText } from '../src/report/text.ts';
import { budget, type Json, manifests, service, workload } from './build.ts';
import { checkPatches } from './patched.ts';

const sized = (cpu: string) => ({
  containers: [{ name: 'main', image: 'app', resources: { requests: { cpu } } }],
});
const nodes = (amount: number, cpu: number) =>
  parseClusterFile(JSON.stringify({ nodes: Array.from({ length: amount }, () => ({ cpu })) }), 'cluster');
const only = (event: EventKind): Partial<SearchOptions> => ({
  model: { ...DEFAULT_OPTIONS, events: new Set([event]), budget: 1 },
});

// 1163: more replicas take the room of the other workload. 1686: the patched workload cannot start.
for (const [seed, workloads] of [
  [1163, 2],
  [1686, 2],
  [1087, 3],
  [200_186, 3],
  [400_247, 3],
] as const) {
  test(`the patches of random case ${seed} hold, one by one and together`, () => {
    assert.deepEqual(checkPatches(seed, workloads)?.failures, []);
  });
}

// Both pods of `large` have to share a node, which the scheduler avoids as long as it can.
const crowded = manifests(
  workload('large', { replicas: 2 }, sized('1500m')),
  service('large'),
  workload('small', { replicas: 3 }, sized('1')),
);

test('a cluster that starts only with an unlikely placement is searched from there', () => {
  const report = check(crowded, nodes(2, 3), only('node-failure'));
  assert.equal(report.verdict, 'broken');
  assert.ok(report.bounds.states > 0);
  const outages = report.findings.filter(({ kind }) => kind === 'outage').map(({ title }) => title);
  assert.deepEqual(outages.sort(), ['Deployment/small', 'Service/large']);
});

test('a search that finds no first state within its limits does not hold', () => {
  for (let maxStates = 1; maxStates < 30; maxStates++) {
    const { verdict, bounds } = check(crowded, nodes(2, 3), { ...only('node-failure'), maxStates });
    assert.equal(verdict, 'unfinished', `${maxStates} states`);
    assert.equal(bounds.complete, false);
  }
});

test('the workload that has no room next to the ones before it is the one that cannot start', () => {
  const tooLarge = workload('huge', { replicas: 1 }, sized('4'));
  const first = workload('first', { replicas: 2 }, sized('1'));
  const last = workload('last', { replicas: 2 }, sized('1500m'));
  const blocked = (...objects: Json[]) =>
    check(manifests(...objects), nodes(2, 2), only('crash'))
      .findings.filter(({ kind }) => kind === 'cannot-start')
      .map(({ title }) => title);
  assert.deepEqual(blocked(first, tooLarge), ['Deployment/huge']);
  assert.deepEqual(blocked(first, tooLarge, last), ['Deployment/huge', 'Deployment/last']);
});

test('only the workload that breaks gets a fix, and all sentences say which namespace is meant', () => {
  const inNamespace = (object: Json, namespace: string): Json => ({
    ...object,
    metadata: { ...(object.metadata as Json), namespace },
  });
  const web = (namespace: string, limits: Json) =>
    [workload('web', { replicas: 2 }), service('web'), budget('web', limits)].map((object) =>
      inNamespace(object, namespace),
    );
  const input = manifests(...web('a', { minAvailable: 2 }), ...web('b', { maxUnavailable: 1 }));
  const report = check(input, defaultNodes(), only('drain'));
  report.fixes = findFixes(input, defaultNodes(), only('drain'), () => 0);
  assert.deepEqual(
    report.fixes.map(({ workloads }) => workloads),
    [['Deployment/a/web']],
  );
  const text = renderText(report, { color: false, verbose: true, all: true });
  assert.match(text, /wait for ever on PodDisruptionBudget\/a\/web\./);
  assert.match(text, /A fix for Deployment\/a\/web:/);
  assert.match(text, /kubectl patch poddisruptionbudget web -n a /);
  assert.doesNotMatch(text.replaceAll('b/web', '').replaceAll('a/web', ''), /\/web|of web|web runs/);
});

test('a fix that needs another one says so', () => {
  const rule = {
    affinity: {
      podAntiAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: [
          { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { app: 'a' } } },
        ],
      },
    },
  };
  const input = manifests(
    workload('a', { replicas: 2 }, rule),
    budget('a', { minAvailable: 2 }),
    workload('b', { replicas: 2 }),
    budget('b', { minAvailable: 2 }),
  );
  const fixes = findFixes(input, nodes(2, 8), only('drain'), () => 0);
  assert.deepEqual(
    fixes.map(({ workloads, needs }) => [workloads, needs]),
    [
      [['Deployment/a'], ['Deployment/b']],
      [['Deployment/b'], []],
    ],
  );
});
