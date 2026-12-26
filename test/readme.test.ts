import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const pathOf = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const FILES = {
  'web.yaml': pathOf('scenarios/17-budget-counts-dead-node/broken.yaml'),
  'shop.yaml': pathOf('test/readme/shop.yaml'),
};
const RUNNING = readFileSync(pathOf('test/readme/old.yaml'), 'utf8');

/** Only the time is not the same in every run, and with it the places where the lines of its paragraph end. */
const withoutTime = (text: string) =>
  text.replace(/^Searched [^]*?\.$/m, (paragraph) =>
    paragraph.replaceAll('\n', ' ').replace(/ in (less than )?[\d.]+ s:/, ' in … s:'),
  );

const examples = [...readFileSync(pathOf('README.md'), 'utf8').matchAll(/^```\n\$ (.+)\n([^]*?)^```$/gm)];

test('the README shows the complete output of its commands', () => {
  assert.equal(examples.length, 2);
  const folder = mkdtempSync(join(tmpdir(), 'unlucky-readme-'));
  try {
    for (const [name, path] of Object.entries(FILES)) copyFileSync(path, join(folder, name));
    for (const [, command, output] of examples) {
      const words = command!.split('node unlucky.mjs ')[1]!.split(' ');
      const run = spawnSync(process.execPath, [pathOf('src/cli.ts'), ...words], {
        cwd: folder,
        input: RUNNING,
        encoding: 'utf8',
      });
      assert.equal(run.stderr, '');
      assert.equal(withoutTime(run.stdout), withoutTime(output!), command);
    }
  } finally {
    rmSync(folder, { recursive: true });
  }
});
