import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCase } from '../conformance/generate.ts';
import { Reference } from '../conformance/reference.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS } from '../src/model/options.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';

test('the model can follow a StatefulSet that somebody scales past the limit of its autoscaler', () => {
  // The case has a StatefulSet with at most 3 pods and an event that gives it 4.
  const { file, events } = generateCase(5050);
  const manifests = parseManifests([file]);
  const scale = events.find((event) => event.kind === 'scale')!;
  const set = manifests.workloads[scale.workload]!;
  assert.deepEqual([set.kind, scale.replicas, manifests.autoscalers[0]!.maxReplicas], ['StatefulSet', 4, 3]);
  set.scaledTo = scale.replicas;
  const world = compileWorld(manifests, manifests.nodes, DEFAULT_OPTIONS);
  assert.equal(world.workloads[scale.workload]!.ordinals, 4);
  const reference = new Reference(new Stepper(world), 100_000);
  assert.ok(reference.settle()!.length > 0);
  reference.apply(scale);
  assert.ok(reference.settle()!.length > 0);
});
