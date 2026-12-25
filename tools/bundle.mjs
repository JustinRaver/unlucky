/** Writes dist/unlucky.mjs, the command line in one file, and dist/unlucky-web.mjs for browsers. */
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const shared = { bundle: true, format: 'esm', legalComments: 'inline', logLevel: 'info' };

await build({
  ...shared,
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/unlucky.mjs',
  // With the platform "node" esbuild takes the CommonJS build of yaml, which needs `require`.
  platform: 'neutral',
  target: 'node20',
  external: ['node:*'],
  define: { UNLUCKY_VERSION: JSON.stringify(version) },
});

await build({
  ...shared,
  entryPoints: ['src/web.ts'],
  outfile: 'dist/unlucky-web.mjs',
  platform: 'browser',
  target: 'es2023',
  minify: true,
});
