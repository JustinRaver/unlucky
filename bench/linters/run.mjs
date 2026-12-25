/**
 * Asks kube-score and kube-linter about the broken and the repaired version of every scenario. A tool tells the two
 * apart when it reports something about the broken one that it does not report about the repaired one.
 *   node bench/linters/run.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const KUBE_SCORE =
  'zegl/kube-score:v1.20.0@sha256:ac4c43ad560af905d66f6bf57b0937c591332e6dbf2167c31193a13b4695ab97';
const KUBE_LINTER =
  'stackrox/kube-linter:v0.8.3@sha256:f2bfce7879206d32f69ab6572c376f916643f54ca291ac38cf7d01ef591ff3f9';
const ROOT = new URL('../../scenarios', import.meta.url).pathname;

/** Runs a tool in a container without network; it reads the manifest from its standard input. */
function ask(image, args, input) {
  const run = spawnSync('docker', ['run', '--rm', '--interactive', '--network', 'none', image, ...args], {
    input,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  try {
    return JSON.parse(run.stdout);
  } catch {
    throw new Error(`${image} ${args.join(' ')}: ${run.stderr || run.stdout}`);
  }
}

const optional = execFileSync('docker', ['run', '--rm', '--network', 'none', KUBE_SCORE, 'list'], {
  encoding: 'utf8',
})
  .trim()
  .split('\n')
  .filter((line) => line.endsWith(',optional'))
  .flatMap((line) => ['--enable-optional-test', line.split(',')[0]]);

const kubeScore = (extra) => (text) =>
  ask(
    KUBE_SCORE,
    ['score', '--output-format', 'json', '--output-version', 'v2', ...extra, '-'],
    text,
  ).flatMap(({ object_name, type_meta, checks }) =>
    checks
      .filter(({ skipped, grade }) => !skipped && grade < 10)
      .flatMap(({ check, comments }) =>
        (comments?.length ? comments : [{}]).map(({ path = '', summary = '' }) =>
          [type_meta.kind, object_name, check.id, path, summary].join(' '),
        ),
      ),
  );

const kubeLinter = (extra) => (text) =>
  (ask(KUBE_LINTER, ['lint', '--format', 'json', ...extra, '-'], text).Reports ?? []).map(
    ({ Check, Diagnostic, Object: { K8sObject } }) =>
      [K8sObject.GroupVersionKind.Kind, K8sObject.Name, Check, Diagnostic.Message].join(' '),
  );

// The order of keys says nothing about availability, and the check of the schema needs a network.
const EVERY_CHECK = ['--add-all-built-in', '--exclude', 'sorted-keys,schema-validation'];

const TOOLS = {
  'kube-score': kubeScore([]),
  'kube-score, all checks': kubeScore(optional),
  'kube-linter': kubeLinter([]),
  'kube-linter, all checks': kubeLinter(EVERY_CHECK),
};

const scenarios = readdirSync(ROOT);
for (const [name, report] of Object.entries(TOOLS)) {
  const apart = scenarios.flatMap((scenario) => {
    const [broken, fixed] = ['broken.yaml', 'fixed.yaml'].map((file) =>
      report(readFileSync(join(ROOT, scenario, file), 'utf8')),
    );
    const only = broken.filter((line) => !fixed.includes(line));
    return only.length > 0 ? [`  ${scenario}: ${only.join('; ')}`] : [];
  });
  console.log([`${name}: tells ${apart.length} of ${scenarios.length} apart`, ...apart].join('\n'));
}
