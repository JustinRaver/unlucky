import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  check,
  defaultNodes,
  DEFAULT_OPTIONS,
  type EventKind,
  findFixes,
  type Report,
} from '../src/engine.ts';
import { initialStates } from '../src/model/initial.ts';
import { reduceCluster } from '../src/model/reduce.ts';
import { Search, type SearchResult } from '../src/search/search.ts';
import { renderGithub } from '../src/report/github.ts';
import { budget, type Json, manifests, service, stepperFor, workload } from './build.ts';

const ZONE_SPREAD: Json = {
  topologySpreadConstraints: [
    {
      maxSkew: 1,
      topologyKey: 'topology.kubernetes.io/zone',
      whenUnsatisfiable: 'DoNotSchedule',
      labelSelector: { matchLabels: { app: 'web' } },
    },
  ],
};

const summary = ({ violations }: SearchResult) =>
  violations.map(({ property, events }) => `${JSON.stringify(property)} after ${events}`).sort();

function searchFully(objects: Json[], nodes: number): SearchResult {
  const stepper = stepperFor(objects, defaultNodes(nodes, 3));
  assert.ok(reduceCluster(stepper.world), 'this example must be one that `check` reduces');
  stepper.filter = { events: true, controllersFirst: true, preferredNodes: false };
  const limits = { maxStates: 1e6, maxEvents: 2, traps: true, stopAtFirst: false };
  return new Search(stepper, limits).run(initialStates(stepper).states);
}

function run(objects: Json[], nodes = 3, events?: EventKind[], budgetOfEvents = 2): Report {
  const model = {
    ...DEFAULT_OPTIONS,
    budget: budgetOfEvents,
    ...(events ? { events: new Set(events) } : {}),
  };
  const options = { model, maxStates: 1e6, placement: 'any' as const };
  return check(manifests(...objects), defaultNodes(nodes, 3), options, { now: () => 0 });
}

test('the simplified cluster has the same shortest ways as the full one', () => {
  const examples: Json[][] = [
    [workload('web', { replicas: 2 }), service('web')],
    [workload('web', { replicas: 3 }, ZONE_SPREAD), service('web'), budget('web', { maxUnavailable: 1 })],
    [workload('web', { replicas: 2 }), service('web'), budget('web', { minAvailable: 2 })],
    [workload('web', { replicas: 3, serviceName: 'web' }, {}, 'StatefulSet'), service('web')],
  ];
  for (const objects of examples) {
    const full = searchFully(objects, 9);
    const { findings, bounds } = run(objects, 9);
    assert.ok(full.complete && bounds.complete);
    assert.ok(bounds.states < full.states);
    const kinds = { outage: 'outage', 'stuck-drain': 'stuck-drain', 'stuck-workload': 'stuck-rollout' };
    const expected = full.violations.map(({ property, events }) => `${kinds[property.kind]} ${events}`);
    assert.deepEqual(
      findings.map(({ kind, events }) => `${kind} ${events}`).sort(),
      expected.sort(),
      summary(full).join(),
    );
  }
});

test('the budget of events is a bound', () => {
  const objects = [workload('web', { replicas: 3 }, ZONE_SPREAD), service('web')];
  assert.equal(run(objects, 3, ['drain'], 2).verdict, 'holds');
  assert.equal(run(objects, 3, ['drain'], 3).findings[0]?.events, 3);
});

test('a search that hits its limit says so', () => {
  const model = { ...DEFAULT_OPTIONS };
  const objects = [
    workload('web', { replicas: 3 }, ZONE_SPREAD),
    service('web'),
    budget('web', { maxUnavailable: 1 }),
  ];
  const report = check(
    manifests(...objects),
    defaultNodes(3, 3),
    { model, maxStates: 50, placement: 'any' },
    { now: () => 0 },
  );
  assert.equal(report.verdict, 'unfinished');
  assert.equal(report.bounds.complete, false);
});

test('a fix is checked by the same search', () => {
  const objects = [workload('web', { replicas: 2 }), service('web'), budget('web', { minAvailable: 2 })];
  const model = { ...DEFAULT_OPTIONS, events: new Set<EventKind>(['drain']) };
  const options = { model, maxStates: 1e6, placement: 'any' as const };
  const [fix] = findFixes(manifests(...objects), defaultNodes(3, 3), options);
  assert.ok(fix?.changes && fix.changes.length === 1 && fix.states > 0);
  assert.match(fix.patch, /kind: PodDisruptionBudget/);
});

test('annotations escape what GitHub would read as syntax', () => {
  const text = renderGithub(run([workload('web', { replicas: 1 }), service('web')]));
  for (const line of text.trimEnd().split('\n')) assert.match(line, /^::(error|notice|warning) /);
  assert.match(text, /^::error file=test,line=1,title=[^:,]*::/);
});
