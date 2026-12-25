import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Random } from '../conformance/generate.ts';
import { parseClusterFile } from '../src/manifest/cluster.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import type { EventKind, ModelOptions } from '../src/model/options.ts';
import { check } from '../src/report/build.ts';
import type { Json } from './build.ts';
import { randomCase } from './random.ts';

const LIMITS = { maxStates: 60_000, maxSeconds: Infinity, placement: 'any' } as const;

function setup(seed: number) {
  const random = new Random(seed);
  const { objects, cluster, options } = randomCase(random, {
    classes: 1 + (seed % 2),
    cpu: () => (random.chance(0.5) ? null : random.int(1, 4)),
    nodes: [1, 4],
    workloads: [1, 2],
    shared: 0.3,
  });
  return { objects, nodes: parseClusterFile(JSON.stringify(cluster), 'cluster'), options };
}
const parse = (items: Json[]) =>
  parseManifests([{ name: 'case', text: JSON.stringify({ kind: 'List', items }) }]);

/** Every finding with its events, or `null` when nothing was found out. */
function search(objects: Json[], old: Json[] | null, seed: number, model: Partial<ModelOptions> = {}) {
  const { nodes, options } = setup(seed);
  const input = old ? { ...parse(objects), before: parse(old) } : parse(objects);
  const report = check(input, nodes, { ...LIMITS, model: { ...options, defaultMinReady: 1, ...model } });
  const { findings, bounds } = report;
  // Next to pods that can never start a change begins with a cluster that a plain check leaves out.
  if (!bounds.complete || findings.some(({ kind }) => kind === 'cannot-start')) return null;
  return findings.map(({ title, kind, events }) => `${kind} ${title} after ${events}`).sort();
}

const SEEDS = Array.from({ length: 60 }, (_, index) => 7000 + index);

test('a change that changes nothing finds the same as a check without one', () => {
  let compared = 0;
  for (const seed of SEEDS) {
    const { objects } = setup(seed);
    const plain = search(objects, null, seed);
    if (!plain) continue;
    assert.deepEqual(search(objects, objects, seed), plain, `case ${seed}`);
    compared++;
  }
  assert.ok(compared > 30, `${compared} cases`);
});

test('a change of one image is one rollout', () => {
  let compared = 0;
  for (const seed of SEEDS) {
    const { objects } = setup(seed);
    const index = objects.findIndex(({ kind, spec }) => {
      const { minReplicas, paused } = spec as Json;
      return kind === 'Deployment' && minReplicas === undefined && !paused;
    });
    const target = objects[index];
    if (!target || objects.some(({ kind }) => kind === 'HorizontalPodAutoscaler')) continue;
    const others = objects.filter(({ kind }) =>
      ['StatefulSet', 'DaemonSet', 'Deployment'].includes(String(kind)),
    );
    if (others.length > 1) continue;
    const changed = structuredClone(objects);
    const { template } = (changed[index] as { spec: { template: { metadata: Json } } }).spec;
    template.metadata.annotations = { version: '2' };
    const events = new Set<EventKind>(['rollout']);
    const rollout = search(objects, null, seed, { events, budget: 1 });
    if (!rollout) continue;
    const change = search(changed, objects, seed, { events: new Set(), budget: 0 });
    const expected = rollout.map((line) => line.replace(/ after [01]$/, ' after 0'));
    assert.deepEqual(change, expected, `case ${seed}`);
    compared++;
  }
  assert.ok(compared > 10, `${compared} cases`);
});
