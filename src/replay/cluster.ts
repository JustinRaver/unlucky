import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { KubeApi } from './api.ts';
import { clusterConfig, SCHEDULER_CONFIG } from './stages.ts';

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
  /** Items in the queues or in work. */
  open: number;
  /** Grows with every piece of work, so an equal value means that nothing happened in between. */
  total: number;
}

/** A real etcd, API server, controller manager and scheduler in one container; kwok plays the kubelets. */
export class KwokCluster {
  readonly name: string;
  readonly api: KubeApi;
  readonly #ports: Record<keyof typeof PORTS, number>;
  readonly #folder: string;

  private constructor(name: string, folder: string, ports: Record<keyof typeof PORTS, number>) {
    this.name = name;
    this.#folder = folder;
    this.#ports = ports;
    this.api = new KubeApi(`http://127.0.0.1:${ports.api}`);
  }

  static async start(name: string, gated: boolean): Promise<KwokCluster> {
    const folder = await mkdtemp(join(tmpdir(), 'unlucky-'));
    await writeFile(join(folder, 'kwok.yaml'), clusterConfig(gated));
    await writeFile(join(folder, 'scheduler.yaml'), SCHEDULER_CONFIG);
    const publish = Object.values(PORTS).flatMap((port) => ['--publish', `127.0.0.1::${port}`]);
    const mount = `${folder}:/etc/unlucky:ro`;
    try {
      await docker(
        'run',
        '--detach',
        '--name',
        name,
        '--volume',
        mount,
        ...publish,
        KWOK_IMAGE,
        '--config=/etc/unlucky/kwok.yaml',
      );
    } catch (error) {
      await rm(folder, { recursive: true });
      throw error;
    }
    try {
      const ports = {
        api: await publishedPort(name, PORTS.api),
        scheduler: await publishedPort(name, PORTS.scheduler),
        controllers: await publishedPort(name, PORTS.controllers),
      };
      const cluster = new KwokCluster(name, folder, ports);
      await cluster.#untilReady();
      return cluster;
    } catch (error) {
      await docker('rm', '--force', name);
      await rm(folder, { recursive: true });
      throw error;
    }
  }

  async stop(): Promise<void> {
    await docker('rm', '--force', this.name);
    await rm(this.#folder, { recursive: true });
  }

  logs(component: string): Promise<string> {
    return docker('exec', this.name, 'cat', `/root/.kwok/clusters/kwok/logs/${component}.log`);
  }

  async activity(): Promise<Activity> {
    const [controllers, scheduler] = await Promise.all([
      metrics(this.#ports.controllers),
      metrics(this.#ports.scheduler),
    ]);
    let open = 0;
    let total = 0;
    for (const { name, labels, value } of controllers) {
      if (!QUEUES.has(labels.name ?? '')) continue;
      if (name === 'workqueue_depth') open += value;
      if (name === 'workqueue_unfinished_work_seconds' && value > 0) open++;
      if (name === 'workqueue_adds_total') total += value;
    }
    for (const { name, labels, value } of scheduler) {
      const isActive = labels.queue === 'active' || labels.queue === 'backoff';
      if (name === 'scheduler_pending_pods' && isActive) open += value;
      if (name === 'scheduler_queue_incoming_pods_total' || name === 'scheduler_schedule_attempts_total') {
        total += value;
      }
    }
    return { open, total };
  }

  /** How often the scheduler looked again at pods for which no event had given it a reason to. */
  async schedulerRetries(): Promise<number> {
    return (await metrics(this.#ports.scheduler))
      .filter(
        ({ name, labels }) =>
          name === 'scheduler_queue_incoming_pods_total' && labels.event === 'UnschedulableTimeout',
      )
      .reduce((total, { value }) => total + value, 0);
  }

  /** The default service account of a namespace has to exist before the API server accepts pods there. */
  async #untilReady(): Promise<void> {
    const end = Date.now() + START_LIMIT_MS;
    let problem = '';
    while (Date.now() < end) {
      try {
        await this.api.request('GET', '/api/v1/namespaces/default/serviceaccounts/default');
        await this.activity();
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
      `the control plane in ${this.name} was not ready after ${START_LIMIT_MS / 1000} s: ${problem}\n` +
        `container: ${state.trim()}\n${stdout}${stderr}`,
    );
  }
}

async function docker(...args: string[]): Promise<string> {
  try {
    return (await run('docker', args, { maxBuffer: 1 << 28 })).stdout;
  } catch (error) {
    const { stderr, message, code } = error as Error & { stderr?: string; code?: string };
    if (code === 'ENOENT')
      throw new Error('docker is not installed; the replay runs its control plane in a container');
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
