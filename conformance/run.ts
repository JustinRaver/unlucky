/**
 * Runs random workloads and events on the model and on a real control plane, and compares every settled state.
 *   node conformance/run.ts [--from 1] [--cases 400] [--clusters 4] [--batch 25] [--case <seed>]
 */
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { KUBERNETES_VERSION } from '../src/replay/cluster.ts';
import type { BatchInput, CaseResult, Outcome } from './batch.ts';
import { generateCase } from './generate.ts';
import type { Known } from './known.ts';

const { values } = parseArgs({
  options: {
    from: { type: 'string', default: '1' },
    cases: { type: 'string', default: '400' },
    clusters: { type: 'string', default: '4' },
    batch: { type: 'string', default: '25' },
    case: { type: 'string' },
  },
});

function runInThread(workerData: BatchInput): Promise<CaseResult[]> {
  return new Promise((resolve, reject) => {
    let results: CaseResult[] = [];
    new Worker(new URL('./batch.ts', import.meta.url), { workerData })
      .on('message', (message: CaseResult[]) => (results = message))
      .on('error', reject)
      // Only now the cluster is gone and its name is free again.
      .on('exit', () => resolve(results));
  });
}

async function main(): Promise<number> {
  const begin = Date.now();
  const seeds = values.case
    ? [Number(values.case)]
    : Array.from({ length: Number(values.cases) }, (_, index) => Number(values.from) + index);
  if (values.case) console.log(JSON.stringify(generateCase(seeds[0]!), null, 1).replaceAll('\\"', '"'));
  const size = Number(values.batch);
  const batches = Array.from({ length: Math.ceil(seeds.length / size) }, (_, index) =>
    seeds.slice(index * size, (index + 1) * size),
  );
  const results: CaseResult[] = [];
  const errors: string[] = [];
  const workers = Array.from(
    { length: Math.min(Number(values.clusters), batches.length) },
    async (_, index) => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        try {
          const cluster = `unlucky-conformance-${process.pid}-${index}`;
          results.push(...(await runInThread({ cluster, seeds: batch })));
        } catch (error) {
          errors.push(`cases ${batch[0]} to ${batch.at(-1)}: ${(error as Error).stack}`);
        }
      }
    },
  );
  await Promise.all(workers);
  results.sort((a, b) => a.seed - b.seed);
  const amount = (outcome: Outcome) => results.filter((running) => running.outcome === outcome).length;
  const known = (reason: Known) => results.filter((running) => running.known === reason).length;
  for (const { report, outcome } of results) if (outcome === 'different') console.log(`${report}\n`);
  for (const error of errors) console.log(`error in ${error}\n`);
  const compared = results.reduce((sum, running) => sum + running.compared, 0);
  const late = results.reduce((sum, running) => sum + running.late, 0);
  const strict = results.filter((running) => running.outcome === 'same' && running.strict).length;
  const templates = results.filter(({ change }) => change === 'template').length;
  const others = results.filter(({ change }) => change === 'other').length;
  const large = results.filter((running) => running.outcome === 'too large').map(({ seed }) => seed);
  console.log(
    `Kubernetes ${KUBERNETES_VERSION}: ${results.length} cases (${templates} apply manifests with another pod template, ${others} other changes), ${compared} settled states compared (${late} after the scheduler looked again), ` +
      `${amount('same')} cases agree (${strict} also without races), ${amount('different')} differ, ` +
      `${amount('known')} show a known difference (${known('old-budget')} an old budget status, ` +
      `${known('exceeded-quota')} a quota that let in too many pods, ${known('replaced-twice')} a pod replaced twice, ${known('late-taint')} a pod placed before the scheduler saw a taint, ` +
      `${known('one-by-one')} a pod placed between two deletions, ` +
      `${known('early-quota')} a pod created before its controller saw that another was gone, ` +
      `${known('old-availability')} a rollout that counted a lost pod as available), ` +
      `${large.length} too large for the model${large.length > 0 ? ` (${large.join(', ')})` : ''}, ` +
      `${errors.length} batches with an error, ${((Date.now() - begin) / 1000).toFixed(0)} s`,
  );
  return amount('different') + errors.length > 0 ? 1 : 0;
}

process.exitCode = await main();
