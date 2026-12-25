import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { settledStates } from '../src/model/initial.ts';
import { Phase } from '../src/model/state.ts';
import { check } from '../src/report/build.ts';
import { clusterConfig } from '../src/replay/stages.ts';
import { ApiError, isRefusedPod, type KubeObject } from '../src/replay/api.ts';
import { type Json, manifests, requests, stepperFor, workload } from './build.ts';

const NOWHERE = { nodeSelector: { disk: 'none' } };

/** The ordinals of the pods that wait before a change. */
function waiting(spec: Json): number[] {
  const nodes = defaultNodes(2, 2);
  const stepper = stepperFor([workload('db', { replicas: 4, ...spec }, NOWHERE, 'StatefulSet')], nodes);
  const { states, complete } = settledStates(stepper, () => true);
  assert.equal(complete, true);
  assert.equal(states.length, 1);
  const { codec, world } = stepper;
  return Array.from(states[0]!.pods.subarray(0, states[0]!.count), (pod) => {
    assert.equal(codec.phase(pod), Phase.Unscheduled);
    return world.kinds[codec.kind(pod)]!.ordinal;
  });
}

test('an ordered StatefulSet has no pods after one that waits for a node', () => {
  assert.deepEqual(waiting({}), [0]);
  assert.deepEqual(waiting({ podManagementPolicy: 'Parallel' }), [0, 1, 2, 3]);
});

test('a finding about a Pod that a quota never lets in names the quota', () => {
  const pod: Json = {
    kind: 'Pod',
    metadata: { name: 'job', labels: { app: 'job' } },
    spec: { containers: [{ name: 'main', image: 'app' }] },
  };
  const quota: Json = {
    kind: 'ResourceQuota',
    metadata: { name: 'team' },
    spec: { hard: { 'requests.cpu': '1' } },
  };
  const old = manifests(quota, pod, workload('web', { replicas: 1 }, requests('100m')));
  const next = manifests(quota, pod, workload('web', { replicas: 1 }, requests('200m')));
  const { findings } = check({ ...next, before: old }, defaultNodes(2, 2), {
    model: { events: new Set(), budget: 0 },
  });
  const { why } = findings.find(({ title }) => title === 'Pod/job')!;
  assert.match(why.join(' '), /rejects the pods of Pod\/job: ResourceQuota\/team/);
  assert.doesNotMatch(why.join(' '), /nothing creates it again/);
});

test('only the refusal of a Pod is final', () => {
  const object = (kind: string): KubeObject => ({ kind, metadata: { name: 'one' } });
  assert.equal(
    isRefusedPod(object('Pod'), new ApiError(403, 'failed quota: must specify requests.cpu')),
    true,
  );
  assert.equal(isRefusedPod(object('Pod'), new ApiError(422, 'more than the limit')), true);
  assert.equal(isRefusedPod(object('Pod'), new ApiError(409, 'exists')), false);
  assert.equal(isRefusedPod(object('Deployment'), new ApiError(403, 'forbidden')), false);
  assert.equal(isRefusedPod(object('Pod'), new Error('no connection')), false);
});

for (const gated of [false, true]) {
  test(`a zone with few nodes left still loses the pods of its dead ones, ${gated ? 'with' : 'without'} gates`, () => {
    const { componentsPatches } = JSON.parse(clusterConfig(gated)) as {
      componentsPatches: { name: string; extraArgs: { key: string; value: string }[] }[];
    };
    const { extraArgs } = componentsPatches.find(({ name }) => name === 'kube-controller-manager')!;
    // More than all nodes of a zone can never be dead: ComputeZoneState in node_lifecycle_controller.go
    assert.ok(Number(extraArgs.find(({ key }) => key === 'unhealthy-zone-threshold')?.value) > 1);
  });
}
