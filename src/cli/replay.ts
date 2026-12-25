import type { SearchOptions } from '../check/options.ts';
import type { Way } from '../check/ways.ts';
import { InputError } from '../manifest/errors.ts';
import { KUBERNETES_VERSION, KwokCluster } from '../replay/cluster.ts';
import { Replay } from '../replay/replay.ts';
import { check } from '../report/build.ts';
import { headline } from '../report/text.ts';
import type { Finding } from '../report/types.ts';
import type { Input } from './input.ts';

/** Repeats every finding on a control plane of its own. Returns the exit code. */
export async function replayAll({ files, manifests, nodes }: Input, options: SearchOptions): Promise<number> {
  const found: { finding: Finding; way: Way }[] = [];
  const report = check(manifests, nodes, options, {
    now: () => performance.now(),
    onFinding: (finding, way) => found.push({ finding, way }),
  });
  const print = (text: string) => process.stdout.write(`${text}\n`);
  if (found.length === 0) {
    print(
      report.findings.length > 0
        ? headline(report.findings[0]!)
        : 'There is nothing to replay: the search found no way.',
    );
    return report.findings.length > 0 ? 1 : 0;
  }
  if (options.model.races) {
    throw new InputError('replay cannot force races between controllers; leave out --races');
  }
  let differs = false;
  for (const [index, { finding, way }] of found.entries()) {
    print(`${headline(finding)}\n`);
    if (!way.confirmed) {
      print('  Not replayed: the search could not repeat this way on the full cluster.\n');
      continue;
    }
    const cluster = await KwokCluster.start(`unlucky-replay-${process.pid}-${index}`, true);
    try {
      const result = await new Replay(cluster, way, files).run(({ text, same }) =>
        print(`  ${same === null ? ' ' : same ? '=' : '≠'}  ${text}`),
      );
      if (result.reproduced) {
        print(`\n  Reproduced on Kubernetes ${KUBERNETES_VERSION}: ${result.ending}.\n`);
        continue;
      }
      differs = true;
      print(`\n  NOT reproduced on Kubernetes ${KUBERNETES_VERSION}. ${result.ending}`);
      for (const line of result.difference?.onlyInCluster ?? []) print(`    only in the cluster: ${line}`);
      for (const line of result.difference?.onlyInModel ?? []) print(`    only in the model:   ${line}`);
      print('');
    } finally {
      await cluster.stop();
    }
  }
  return differs ? 4 : 1;
}
