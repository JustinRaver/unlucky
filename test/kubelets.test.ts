import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clusterConfig, kubeletStages, STAGE_KINDS } from '../src/replay/stages.ts';

for (const gated of [false, true]) {
  test(`kwok never sees the stages of two kinds at once, ${gated ? 'with' : 'without'} gates`, () => {
    // It would start their controllers in random order; one that starts pods before it knows the nodes ignores leases.
    const [config, ...others] = clusterConfig(gated).split('\n---\n');
    assert.deepEqual(others, []);
    assert.deepEqual(JSON.parse(config!).options.enableCRDs, ['Stage']);
    assert.ok(STAGE_KINDS.indexOf('Node') < STAGE_KINDS.indexOf('Pod'));
  });

  test(`the last stage shows that kwok knows all others, ${gated ? 'with' : 'without'} gates`, () => {
    const kinds = kubeletStages(gated).map(({ spec }) => spec.resourceRef.kind);
    assert.deepEqual([...new Set(kinds)], [...STAGE_KINDS]);
    assert.equal(kinds.filter((kind) => kind === STAGE_KINDS.at(-1)).length, 1);
  });
}
