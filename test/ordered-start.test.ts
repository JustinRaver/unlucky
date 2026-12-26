import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Random } from '../conformance/generate.ts';
import { defaultNodes } from '../src/manifest/cluster.ts';
import { settledStates } from '../src/model/initial.ts';
import { Phase } from '../src/model/state.ts';
import { check } from '../src/report/build.ts';
import { manifests, requests, stepperFor, workload } from './build.ts';
import { randomCase } from './random.ts';

test('the pods of an ordered StatefulSet that have a node come before the one that waits', () => {
  const nodes = defaultNodes(2, 2).map((node) => ({ ...node, allocatable: { cpu: 1000 } }));
  const ordinals = (podManagementPolicy: string) => {
    const spec = { replicas: 4, podManagementPolicy };
    const stepper = stepperFor([workload('db', spec, requests('1'), 'StatefulSet')], nodes);
    const { codec, world } = stepper;
    const found = settledStates(stepper, () => true).states.map((state) => {
      const pods = Array.from(state.pods.subarray(0, state.count)).map((pod) => {
        const phase = codec.phase(pod) === Phase.Unscheduled ? 'waits' : 'runs';
        return `${world.kinds[codec.kind(pod)]!.ordinal} ${phase}`;
      });
      return pods.sort().join(', ');
    });
    return [...new Set(found)].sort();
  };
  assert.deepEqual(ordinals('OrderedReady'), ['0 runs, 1 runs, 2 waits']);
  assert.ok(ordinals('Parallel').includes('0 waits, 1 waits, 2 runs, 3 runs'));
});

test('no step of a story ends where a name should be', () => {
  let preemptions = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const random = new Random(seed);
    const { objects, nodes, options } = randomCase(random, {
      classes: 1,
      cpu: () => random.int(2, 3),
      nodes: [2, 3],
      workloads: [2, 3],
      shared: 0.3,
    });
    const classes = ['low', 'high'].map((name, value) => ({
      kind: 'PriorityClass',
      metadata: { name },
      value,
    }));
    let index = 0;
    for (const { spec } of objects as { spec?: { template?: { spec: Record<string, unknown> } } }[]) {
      if (spec?.template) spec.template.spec.priorityClassName = ['low', 'high'][index++ % 2];
    }
    const { findings } = check(manifests(...classes, ...objects), nodes, {
      model: options,
      maxStates: 20_000,
      maxSeconds: Infinity,
    });
    for (const { step, text } of findings.flatMap(({ trace }) => trace.steps)) {
      if (step === 'preempt') preemptions++;
      assert.doesNotMatch(text, /(evicts|deletes|creates|marks|by) ?(;|,|\(|$)/, `seed ${seed}`);
    }
  }
  assert.ok(preemptions > 5, `only ${preemptions} preemptions`);
});
