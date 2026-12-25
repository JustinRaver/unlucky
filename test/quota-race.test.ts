import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCase } from '../conformance/generate.ts';
import { Reference } from '../conformance/reference.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS } from '../src/model/options.ts';
import type { State } from '../src/model/state.ts';
import { Step } from '../src/model/steps.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';
import { hasQuotaRace } from '../src/replay/replay.ts';

/** A quota of 3 pods for a DaemonSet w0 on 3 nodes and the Deployments w1 with 1 pod and w2 with 2. */
const manifests = parseManifests([generateCase(106000002).file]);
const options = { ...DEFAULT_OPTIONS, drainedNodes: 'stay' as const };
const reference = new Reference(new Stepper(compileWorld(manifests, manifests.nodes, options)), 100_000);
const { stepper } = reference;

function follow(state: State, wanted: Step): State {
  stepper.filter = { events: false, controllersFirst: false, preferredNodes: false };
  stepper.current.copyFrom(state);
  const found: State[] = [];
  stepper.expand((step) => {
    if (step !== wanted) return;
    const next = stepper.newState();
    next.copyFrom(stepper.next);
    found.push(next);
  });
  assert.ok(found.length > 0);
  found[0]!.sortPods();
  return found[0]!;
}

test('two controllers race for a quota from the moment when a pod makes room', () => {
  const start = reference.settle()!.find((state) => {
    const pods = reference.snapshot(state).filter((line) => line.startsWith('pod '));
    return pods.length === 3 && !pods.some((line) => line.includes('/w0')) && pods[0]!.includes('w1');
  })!;
  const node = manifests.nodes.findIndex(({ name }) =>
    reference.snapshot(start).some((line) => line.includes(`Deployment/w1 version 0 on ${name} `)),
  );
  reference.possible = [start];
  reference.apply({ kind: 'drain', node });
  const drained = reference.possible[0]!;
  const evicted = follow(drained, Step.Evict);
  const stopped = follow(evicted, Step.PodGone);
  assert.equal(hasQuotaRace(stepper, [start, drained, evicted]), false);
  assert.equal(hasQuotaRace(stepper, [start, drained, evicted, stopped]), true);
});
