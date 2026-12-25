import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPatches } from './patched.ts';

test('a fix that makes room for a workload that could not start holds next to it', () => {
  // Three nodes with 1 CPU, 3 pods of 500m that may not share a node, and a pod that needs a whole node.
  const result = checkPatches(100_001_800, 3);
  assert.ok(result!.patches > 0);
  assert.deepEqual(result!.failures, []);
});
