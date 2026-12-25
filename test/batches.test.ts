import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptedCreations } from '../src/model/statefulset.ts';

test('a parallel StatefulSet goes in batches over all of its ordinals, not only over the missing ones', () => {
  assert.deepEqual(
    acceptedCreations(2, 1, true),
    [[0]],
    'without any pod the first one is alone in its batch',
  );
  assert.deepEqual(
    acceptedCreations(2, 1, true, [1, 2]),
    [[0], [1]],
    'next to pod 0 the others are in one batch',
  );
  assert.deepEqual(acceptedCreations(2, 1, true, [2, 3]), [[0]], 'pod 3 comes in the batch after pod 2');
});
