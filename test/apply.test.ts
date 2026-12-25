import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCase } from '../conformance/generate.ts';
import { Reference } from '../conformance/reference.ts';
import { applyOver } from '../src/check/change.ts';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS } from '../src/model/options.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld, type World } from '../src/model/world.ts';
import type { KubeObject } from '../src/replay/api.ts';
import { changedSpec, clusterObjects } from '../src/replay/objects.ts';
import { lineOfClusterPod } from '../src/replay/snapshot.ts';
import { MARK } from '../src/replay/stages.ts';
import { budget, type Json, manifests, requests, service, workload } from './build.ts';

const nodes = defaultNodes(3, 3);
const worldOf = (old: Json[], wanted: Json[]) =>
  compileWorld(applyOver(manifests(...old), manifests(...wanted)), nodes, { ...DEFAULT_OPTIONS, budget: 0 });
const fileOf = (...items: Json[]) => ({ name: 'test', text: JSON.stringify({ kind: 'List', items }) });

/** The comparison right after the apply, when no controller has looked at it. */
function followed(world: World): Reference {
  const before = new Reference(new Stepper(world.before!.world), 10_000);
  before.settle();
  const after = new Reference(new Stepper(world), 10_000);
  after.follow(before);
  after.apply({ kind: 'apply' });
  return after;
}

test('what an apply writes has the mark of the new version, the size and the pause', () => {
  const old = workload('web', { replicas: 2 }, requests('1'));
  const wanted = workload('web', { replicas: 3, paused: true }, requests('2'));
  const [running] = clusterObjects([fileOf(old)]);
  const [object] = clusterObjects([fileOf(wanted)]);
  const [own] = worldOf([old], [wanted]).workloads;
  const spec = changedSpec(object!, running!, own!, { files: [fileOf(wanted)], replicas: 3 }) as Json;
  // A mark without a value would still be there, and a pod with the mark for a broken version never gets ready.
  assert.deepEqual((spec.template as KubeObject).metadata.annotations, { [MARK.revision]: '1' });
  assert.deepEqual([spec.replicas, spec.paused], [3, true]);

  const [same] = worldOf([old], [old]).workloads;
  const unchanged = changedSpec(running!, running!, same!, { files: [fileOf(old)], replicas: 2 }) as Json;
  assert.deepEqual(unchanged.template, running!.spec!.template);
});

test('a pod of a deleted Deployment is known although its ReplicaSet is gone', () => {
  const api = workload('api', { replicas: 1 });
  const world = worldOf([workload('web', { replicas: 1 }), api], [api]);
  const pod: KubeObject = {
    metadata: {
      name: 'web-5c667b6858-lb7g2',
      namespace: 'default',
      ownerReferences: [{ kind: 'ReplicaSet', name: 'web-5c667b6858', uid: '1', controller: true }],
    },
    spec: { nodeName: 'node-a' },
  };
  const seen = { pods: [pod], replicaSets: [], scaled: [], budgets: [] };
  assert.equal(lineOfClusterPod(world, seen, pod), 'pod Deployment/web version 0 on node-a starting');
});

test('a budget over pods whose controller is deleted allows nothing', () => {
  // https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/controller/disruption/disruption.go getExpectedScale
  const ofTeam = (name: string) => {
    const object = workload(name, { replicas: 2 }) as { spec: { template: { metadata: Json } } };
    object.spec.template.metadata = { labels: { app: name, team: 'a' } };
    return object as unknown as Json;
  };
  const shared: Json = {
    kind: 'PodDisruptionBudget',
    metadata: { name: 'team' },
    spec: { maxUnavailable: 1, selector: { matchLabels: { team: 'a' } } },
  };
  const after = followed(worldOf([ofTeam('web'), ofTeam('api'), shared], [ofTeam('web'), shared]));
  const allows = (amount: number) =>
    after.possible.every((state) =>
      after.snapshot(state).includes(`PodDisruptionBudget/team allows ${amount}`),
    );
  assert.ok(allows(0));
  after.settle();
  assert.ok(allows(1), 'it counts again when the deleted pods are gone');
});

test('the comparison follows a change of the template and the size', () => {
  const shared = [service('web'), budget('web', { minAvailable: 1 })];
  const old = [workload('web', { replicas: 2 }, requests('1')), ...shared];
  const after = followed(worldOf(old, [workload('web', { replicas: 3 }, requests('2')), ...shared]));
  after.settle();
  assert.ok(after.possible.length > 0);
  for (const state of after.possible) {
    const lines = after.snapshot(state);
    assert.equal(lines.filter((line) => /version 1 on \S+ ready$/.test(line)).length, 3, lines.join('\n'));
    assert.ok(!lines.some((line) => line.includes('version 0')));
  }
});

test('random changes are the same for the same seed, and the API server takes all of them', () => {
  const amounts = { none: 0, other: 0, template: 0 };
  for (let seed = 1; seed <= 300; seed++) {
    const own = generateCase(seed);
    assert.deepEqual(generateCase(seed), own);
    assert.equal(own.changed !== null, own.events[0]!.kind === 'apply');
    if (!own.changed) {
      amounts.none++;
      continue;
    }
    // It throws for a change that Kubernetes refuses, and has a note for one that is not modelled.
    const change = applyOver(parseManifests([own.file]), parseManifests([own.changed]));
    assert.deepEqual(change.notes, []);
    amounts[change.workloads.some(({ oldTemplate }) => oldTemplate) ? 'template' : 'other']++;
  }
  assert.ok(amounts.template > 30 && amounts.other > 5 && amounts.none > 150, JSON.stringify(amounts));
});
