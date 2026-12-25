import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPatches } from './patched.ts';

test('a fix does not hold when two drains then wait for each other because of a workload that needs no fix', () => {
  // Two nodes and two drains at the same time. The budget of w1 holds up any drain. With a budget that lets one pod go,
  // w1 waits for the node that w0 keeps busy, and w0 for the one of w1.
  const result = checkPatches(900_031_040, 3);
  assert.deepEqual([result!.failures, result!.patches, result!.withoutFix], [[], 0, 1]);
});
