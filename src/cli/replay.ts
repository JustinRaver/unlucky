import type { SearchOptions } from '../check/options.ts';
import type { Way } from '../check/ways.ts';
import { InputError } from '../manifest/errors.ts';
import { KUBERNETES_VERSION, KwokCluster } from '../replay/cluster.ts';
import { OtherChoice, Replay } from '../replay/replay.ts';
import { check } from '../report/build.ts';
import { headline } from '../report/text.ts';
import type { Finding } from '../report/types.ts';
import type { Input } from './input.ts';

const SIGNALS = { SIGINT: 130, SIGTERM: 143 } as const;
/** What a shell reports for SIGPIPE. */
const CLOSED_PIPE = 141;

const print = (text: string) => process.stdout.write(`${text}\n`);

/** Repeats every finding on a control plane of its own. Returns the exit code. */
export async function replayAll(input: Input, options: SearchOptions): Promise<number> {
  if (options.model.races) {
    throw new InputError('replay cannot force races between controllers; leave out --races');
  }
  let isStopped = false;
  const stopped = new Promise<number>((resolve) => {
    const stop = (reason: string, code: number) => {
      if (isStopped) return;
      isStopped = true;
      process.stderr.write(`unlucky: ${reason}, removing the control plane\n`);
      void KwokCluster.stopAll().then(() => resolve(code));
    };
    for (const [signal, code] of Object.entries(SIGNALS)) process.once(signal, () => stop(signal, code));
    process.stdout.once('error', () => stop('nobody reads the output any more', CLOSED_PIPE));
  });
  // When its cluster goes away, the replay fails; only the signal decides how the command ends then.
  const work = replayEach(input, options).catch((error: unknown) => {
    if (isStopped) return stopped;
    throw error;
  });
  return Promise.race([work, stopped]);
}

async function replayEach(
  { files, oldFiles, manifests, nodes }: Input,
  options: SearchOptions,
): Promise<number> {
  const ways = new Map<Finding, Way>();
  const { findings } = check(manifests, nodes, options, {
    onFinding: (finding, way) => ways.set(finding, way),
  });
  if (findings.length === 0) {
    print('There is nothing to replay: the search found no way.');
    return 0;
  }
  if (ways.size > 0) {
    await KwokCluster.prepare(() => print('Downloading the control plane, an image of about 600 MB …'));
  }
  let differs = false;
  let isBroken = false;
  for (const [index, finding] of findings.entries()) {
    isBroken ||= finding.unlikely === null;
    print(`${headline(finding)}\n`);
    const way = ways.get(finding);
    if (!way) {
      print('  Not replayed: the workload never starts, so there are no events to repeat.\n');
      continue;
    }
    if (!way.confirmed) {
      print(
        '  Not replayed: the search ran out of states before it could check this way without a shortcut.\n',
      );
      continue;
    }
    const cluster = await KwokCluster.start(`unlucky-replay-${process.pid}-${index}`, true);
    try {
      const result = await new Replay(cluster, way, files, oldFiles).run(({ text, same }) =>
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
    } catch (error) {
      if (!(error instanceof OtherChoice)) throw error;
      print(`  Not replayed: ${error.message}.\n`);
    } finally {
      await cluster.stop();
    }
  }
  return differs ? 4 : isBroken ? 1 : 0;
}
