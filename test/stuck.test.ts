import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCase, Random } from '../conformance/generate.ts';
import type { Way } from '../src/check/ways.ts';
import { parseManifests } from '../src/manifest/parse.ts';
import type { Manifests, NodeSpec } from '../src/manifest/types.ts';
import { hasWantedState, isDraining } from '../src/model/goals.ts';
import type { ModelOptions } from '../src/model/options.ts';
import type { State } from '../src/model/state.ts';
import { isExternal } from '../src/model/steps.ts';
import { check } from '../src/report/build.ts';
import { randomCase } from './random.ts';

const MAX_STATES = 20_000;

/** Tries every order of all free steps, without anything of the search. */
function canRecover({ stepper, trace, property }: Way): boolean | null {
  const isGoal = (state: State) =>
    property.kind === 'stuck-workload'
      ? hasWantedState(stepper, state, stepper.world.workloads[property.workload]!)
      : !isDraining(stepper, state);
  const seen = new Set<string>();
  const waiting: State[] = [];
  const arrive = (state: State) => {
    const copy = stepper.newState();
    copy.copyFrom(state);
    stepper.codec.canonicalize(copy);
    const key = `${copy.head.join()}|${copy.pods.subarray(0, copy.count).join()}`;
    if (seen.has(key)) return;
    seen.add(key);
    waiting.push(copy);
  };
  const { filter } = stepper;
  arrive(trace.steps.at(-1)?.after ?? trace.start);
  stepper.filter = { events: false, controllersFirst: false, preferredNodes: false };
  try {
    for (let state = waiting.pop(); state; state = waiting.pop()) {
      if (isGoal(state)) return true;
      if (seen.size > MAX_STATES) return null;
      stepper.current.copyFrom(state);
      stepper.expand((step) => {
        if (!isExternal(step)) arrive(stepper.next);
      });
    }
    return false;
  } finally {
    stepper.filter = filter;
  }
}

function stuckWays(
  manifests: Manifests,
  nodes: NodeSpec[],
  model: Partial<ModelOptions>,
  placement: 'any' | 'likely-first',
): Way[] {
  const ways: Way[] = [];
  const options = { model, placement, maxStates: 60_000, maxSeconds: Infinity };
  check(manifests, nodes, options, {
    onFinding: ({ kind }, way) => {
      if (kind !== 'outage' && way.confirmed) ways.push(way);
    },
  });
  return ways;
}

test('a rollout is not stuck as long as its new pod can still get another node', () => {
  const { file, changed } = generateCase(300000017);
  const manifests = { ...parseManifests([changed!]), before: parseManifests([file]) };
  const model: Partial<ModelOptions> = {
    events: new Set(['drain', 'node-failure', 'scale-up']),
    budget: 1,
    failureBudget: 2,
    nodesReturn: false,
  };
  const ways = stuckWays(manifests, manifests.nodes, model, 'any').filter(
    ({ stepper, property }) =>
      property.kind === 'stuck-workload' && stepper.world.workloads[property.workload]!.spec.name === 'w1',
  );
  assert.equal(ways.length, 1);
  assert.equal(canRecover(ways[0]!), false);
});

test('no order of the free steps leads out of a state that counts as stuck for ever', () => {
  let checked = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const random = new Random(seed);
    const { manifests, nodes, options } = randomCase(random, {
      classes: 1 + (seed % 2),
      cpu: () => (random.chance(0.5) ? null : random.int(1, 4)),
      nodes: [2, 4],
      workloads: [1, 2],
      shared: 0.3,
    });
    for (const way of stuckWays(manifests, nodes, options, seed % 3 === 0 ? 'any' : 'likely-first')) {
      const outcome = canRecover(way);
      if (outcome === null) continue;
      assert.equal(outcome, false, `seed ${seed}: ${JSON.stringify(way.property)}`);
      checked++;
    }
  }
  assert.ok(checked > 50, `only ${checked} ways`);
});
