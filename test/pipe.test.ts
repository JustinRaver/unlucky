import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

test('a reader that closes the pipe changes neither the exit code nor causes an error', async () => {
  const args = ['src/cli.ts', '--allow', 'drain', 'scenarios/01-budget-blocks-drain/broken.yaml'];
  const child = spawn(process.execPath, args, { cwd: new URL('..', import.meta.url).pathname });
  child.stdout.destroy();
  let errors = '';
  child.stderr.on('data', (data: Buffer) => (errors += data.toString()));
  const [code] = (await once(child, 'close')) as [number];
  assert.deepEqual([code, errors], [1, '']);
});
