import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { InputError } from '../manifest/errors.ts';
import { KubeApi } from './api.ts';
import { clusterConfig, kubeletStages, SCHEDULER_CONFIG, STAGE_KINDS } from './stages.ts';

export const KUBERNETES_VERSION = 'v1.36.1';
/** Pinned by digest, so Docker checks what it downloads. */
export const KWOK_IMAGE =
  'registry.k8s.io/kwok/cluster:v0.8.0-k8s.v1.36.1@sha256:ca4e2441f16d95ebb8b8afe0f85c4fc0916c9e8323a394f2078bbcf6552ba4da';

const PORTS = { api: 8080, scheduler: 32761, controllers: 32762 };
const START_LIMIT_MS = 90_000;

const run = promisify(execFile);

/** Controllers whose queues say whether the control plane still works on something. */
const QUEUES = new Set([
  'deployment',
  'replicaset',
  'statefulset',
  'daemonset',
  'disruption',
  'endpoint_slice',
  'node_lifecycle_controller',
  'node_lifecycle_controller_pods',
  'noexec_taint_node',
  'noexec_taint_pod',
  'orphaned_pods_nodes',
  'resourcequota_primary',
  'resourcequota_priority',
]);

export interface Activity {
  /** Items in the queues of the controllers or in work. */
  open: number;
  /** Grows with every piece of work, so an equal value means that nothing happened in between. */
  total: number;
  /** The same two numbers for the scheduler, which counts pods. */
  scheduler: { open: number; total: number };
  /** The part of `total` that each queue has. */
  added: ReadonlyMap<string, number>;
}

/** A real etcd, API server, controller manager and scheduler in one container; kwok plays the kubelets. */
export class KwokCluster {
  /** Everything that `stopAll` has to remove. */
  static readonly #open = new Set<KwokCluster>();
  static #isClosed = false;

  readonly name: string;
  readonly #folder: string;
  #container: Promise<unknown> = Promise.resolve();
  #ports: Record<keyof typeof PORTS, number> | null = null;
  #api: KubeApi | null = null;

  private constructor(name: string, folder: string) {
    this.name = name;
    this.#folder = folder;
  }

  /** Makes sure that Docker runs and has the image. */
  static async prepare(onDownload: () => void = () => {}): Promise<void> {
    try {
      await docker('image', 'inspect', '--format', '{{.Id}}', KWOK_IMAGE);
      return;
    } catch (error) {
      if (!/no such image/i.test((error as Error).message)) throw error;
    }
    onDownload();
    await docker('pull', '--quiet', KWOK_IMAGE);
  }

  static async start(name: string, gated: boolean): Promise<KwokCluster> {
    if (KwokCluster.#isClosed) throw new Error('the replay was stopped');
    const cluster = new KwokCluster(name, await mkdtemp(join(tmpdir(), 'unlucky-')));
    KwokCluster.#open.add(cluster);
    try {
      await cluster.#start(gated);
      return cluster;
    } catch (error) {
      await cluster.stop();
      throw error;
    }
  }

  /** For a process that has to end now. No cluster can start after this. */
  static async stopAll(): Promise<void> {
    KwokCluster.#isClosed = true;
    await Promise.all([...KwokCluster.#open].map((cluster) => cluster.stop()));
  }

  get api(): KubeApi {
    if (!this.#api) throw new Error(`the control plane in ${this.name} has not started`);
    return this.#api;
  }

  async #start(gated: boolean): Promise<void> {
    await writeFile(join(this.#folder, 'kwok.yaml'), clusterConfig(gated));
    await writeFile(join(this.#folder, 'scheduler.yaml'), SCHEDULER_CONFIG);
    const publish = Object.values(PORTS).flatMap((port) => ['--publish', `127.0.0.1::${port}`]);
    const mount = ['--volume', `${this.#folder}:/etc/unlucky:ro`];
    this.#container = docker(
      ...['run', '--detach', '--name', this.name, ...mount, ...publish, KWOK_IMAGE],
      '--config=/etc/unlucky/kwok.yaml',
    );
    await this.#container;
    this.#ports = {
      api: await publishedPort(this.name, PORTS.api),
      scheduler: await publishedPort(this.name, PORTS.scheduler),
      controllers: await publishedPort(this.name, PORTS.controllers),
    };
    this.#api = new KubeApi(`http://127.0.0.1:${this.#ports.api}`);
    await this.#until('the control plane', async () => {
      // The default service account of a namespace has to exist before the API server accepts pods there.
      await this.api.request('GET', '/api/v1/namespaces/default/serviceaccounts/default');
      await this.api.list('Stage');
      await this.activity();
    });
    await this.#startKubelets(gated);
  }

  /**
   * kwok 0.8.0 starts its controllers in the order in which it sees their stages, and in a random one when it sees
   * several at once. When the one for pods is first, it never learns who holds the lease of a node, and starts pods on
   * dead machines: https://github.com/kubernetes-sigs/kwok/blob/v0.8.0/pkg/kwok/controllers/controller.go
   */
  async #startKubelets(gated: boolean): Promise<void> {
    const stages = kubeletStages(gated);
    for (const kind of STAGE_KINDS) {
      for (const stage of stages.filter(({ spec }) => spec.resourceRef.kind === kind)) {
        await this.api.create(stage);
      }
      await this.#until(`the kwok controller for a ${kind}`, async () => {
        const log = await this.logs('kwok-controller');
        const isStarted = log
          .split('\n')
          .some((line) => line.includes('Start stage controller') && line.includes(`"${kind}"`));
        if (!isStarted) throw new Error('its log does not say that it has started');
      });
    }
  }

  async stop(): Promise<void> {
    if (!KwokCluster.#open.delete(this)) return;
    // A container that Docker is still about to create could not be removed yet.
    await this.#container.catch(() => {});
    await docker('rm', '--force', '--volumes', this.name).catch((error: Error) => {
      if (!/no such container/i.test(error.message)) throw error;
    });
    await rm(this.#folder, { recursive: true });
  }

  logs(component: string): Promise<string> {
    return docker('exec', this.name, 'cat', `/root/.kwok/clusters/kwok/logs/${component}.log`);
  }

  async activity(): Promise<Activity> {
    const [controllers, scheduler] = await Promise.all([
      metrics(this.#ports!.controllers),
      metrics(this.#ports!.scheduler),
    ]);
    let open = 0;
    let total = 0;
    const added = new Map<string, number>();
    for (const { name, labels, value } of controllers) {
      if (!QUEUES.has(labels.name ?? '')) continue;
      if (name === 'workqueue_depth') open += value;
      if (name === 'workqueue_unfinished_work_seconds' && value > 0) open++;
      if (name === 'workqueue_adds_total') {
        total += value;
        added.set(labels.name!, value);
      }
    }
    const pods = { open: 0, total: 0 };
    for (const { name, labels, value } of scheduler) {
      const isActive = labels.queue === 'active' || labels.queue === 'backoff';
      if (name === 'scheduler_pending_pods' && isActive) pods.open += value;
      if (name === 'scheduler_queue_incoming_pods_total' || name === 'scheduler_schedule_attempts_total') {
        pods.total += value;
      }
    }
    return { open, total, scheduler: pods, added };
  }

  /** How often the scheduler looked again at pods for which no event had given it a reason to. */
  async schedulerRetries(): Promise<number> {
    return (await metrics(this.#ports!.scheduler))
      .filter(
        ({ name, labels }) =>
          name === 'scheduler_queue_incoming_pods_total' && labels.event === 'UnschedulableTimeout',
      )
      .reduce((total, { value }) => total + value, 0);
  }

  /** Tries until the check throws no error. */
  async #until(what: string, check: () => Promise<void>): Promise<void> {
    const end = Date.now() + START_LIMIT_MS;
    let problem = '';
    while (Date.now() < end) {
      try {
        await check();
        return;
      } catch (error) {
        problem = (error as Error).message;
        await delay(200);
      }
    }
    const state = await docker(
      'inspect',
      '--format',
      '{{.State.Status}}, exit code {{.State.ExitCode}}',
      this.name,
    );
    const { stdout, stderr } = await run('docker', ['logs', '--tail', '15', this.name]);
    throw new Error(
      `${what} in ${this.name} was not ready after ${START_LIMIT_MS / 1000} s: ${problem}\n` +
        `container: ${state.trim()}\n${stdout}${stderr}`,
    );
  }
}

async function docker(...args: string[]): Promise<string> {
  try {
    return (await run('docker', args, { maxBuffer: 1 << 28 })).stdout;
  } catch (error) {
    const { stderr, message, code } = error as Error & { stderr?: string; code?: string };
    if (code === 'ENOENT') {
      throw new InputError('docker is not installed; the replay runs its control plane in a container');
    }
    if (/cannot connect to the docker daemon|docker daemon (is not )?running/i.test(stderr ?? '')) {
      throw new InputError(
        'the Docker daemon does not run; the replay runs its control plane in a container',
      );
    }
    throw new Error(`docker ${args[0]} failed: ${stderr?.trim() || message}`);
  }
}

async function publishedPort(name: string, port: number): Promise<number> {
  const text = await docker('port', name, `${port}/tcp`);
  return Number(text.trim().split('\n')[0]!.split(':').at(-1));
}

interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** The certificate is one that kwok makes for this container, so there is nothing to check it against. */
async function metrics(port: number): Promise<Sample[]> {
  const text = await new Promise<string>((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: '/metrics', rejectUnauthorized: false };
    request(options, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () =>
        response.statusCode === 200 ? resolve(body) : reject(new Error(`metrics: ${response.statusCode}`)),
      );
      response.on('error', reject);
    })
      .on('error', reject)
      .end();
  });
  const samples: Sample[] = [];
  for (const line of text.split('\n')) {
    const match = /^(workqueue_\w+|scheduler_\w+)\{([^}]*)\} (\S+)$/.exec(line);
    if (!match) continue;
    const labels = Object.fromEntries([...match[2]!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    samples.push({ name: match[1]!, labels, value: Number(match[3]) });
  }
  return samples;
}
