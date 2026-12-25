import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCase } from '../conformance/generate.ts';
import { Reference } from '../conformance/reference.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import { DEFAULT_OPTIONS, EVENT_KINDS } from '../src/model/options.ts';
import { Stepper } from '../src/model/stepper.ts';
import { compileWorld } from '../src/model/world.ts';

/**
 * A quota lets in 1 of 3 pods, and a drain waits for the budget. After a scaling to 1 the budget would allow the
 * eviction, but no pod changes, so the controller of budgets does not look.
 */
const { file, events } = generateCase(106000079);
const [drain, rollout, scale] = events;
const settled = [
  'Deployment/w1 wants 1',
  'PodDisruptionBudget/w0 allows 0',
  'Service/w0 has 0 ready endpoints',
  'Service/w1 has 1 ready endpoints',
];
const blocked = [
  ...settled,
  'PodDisruptionBudget/w1 allows 0',
  'pod Deployment/w1 version 0 on s106000079-n2 ready',
];

function beforeScaling(): Reference {
  const manifests = parseManifests([file]);
  const options = { ...DEFAULT_OPTIONS, events: new Set(EVENT_KINDS), races: true };
  const world = compileWorld(manifests, manifests.nodes, {
    ...options,
    drainedNodes: 'stay',
    failureBudget: 99,
  });
  const reference = new Reference(new Stepper(world), 100_000);
  for (const event of [drain!, rollout!]) {
    assert.ok(reference.settle());
    reference.apply(event);
  }
  assert.ok(reference.settle());
  reference.keep(['Deployment/w1 wants 3', ...settled.slice(1), ...blocked.slice(4)].sort());
  assert.ok(reference.possible.length > 0);
  return reference;
}

test('a budget that does not notice a new size keeps the drain blocked, and only this budget', () => {
  const reference = beforeScaling();
  const names = reference.stepper.world.budgets.map(({ spec }) => spec.name);
  const lines = (states: string[][] | null) => states!.map((state) => state.join('\n'));
  const wanted = blocked.sort().join('\n');
  const { possible } = reference;
  const old = (name: string) =>
    lines(reference.settleWithOldBudgets(possible, scale!, [names.indexOf(name)]));
  assert.deepEqual([...new Set(old('w1'))], [wanted]);
  assert.ok(!old('w0').includes(wanted));
  reference.apply(scale!);
  assert.ok(!lines(reference.settle()!.map((state) => reference.snapshot(state))).includes(wanted));
});
