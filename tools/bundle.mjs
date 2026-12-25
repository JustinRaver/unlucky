/** Writes dist/unlucky.mjs, the command line in one file, and dist/unlucky-web.mjs for browsers. */
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const { version } = JSON.parse(read('package.json'));
const licences = `unlucky ${version}, https://github.com/JustinRaver/unlucky\n${read('LICENSE')}
It contains yaml, https://github.com/eemeli/yaml\n${read('node_modules/yaml/LICENSE')}`;
const shared = {
  bundle: true,
  format: 'esm',
  banner: { js: `/*\n${licences}*/` },
  legalComments: 'inline',
  logLevel: 'info',
};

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
