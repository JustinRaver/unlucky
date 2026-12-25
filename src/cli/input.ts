import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { defaultNodes, parseClusterFile, readRoom } from '../manifest/cluster.ts';
import { InputError } from '../manifest/errors.ts';
import { parseManifests, type SourceFile } from '../manifest/parse.ts';
import type { Manifests, NodeSpec } from '../manifest/types.ts';
import type { Arguments } from './args.ts';

export interface Input {
  files: SourceFile[];
  manifests: Manifests;
  nodes: NodeSpec[];
}

const MANIFEST = /\.(ya?ml|json)$/i;
/** Folders and files that are never manifests, although they end in .yaml. */
const NO_MANIFEST = /^(node_modules|\..+)$/;
/** The files of such a folder are only parts; the objects come out of a tool. */
const NEEDS_TOOL: [RegExp, (folder: string) => string][] = [
  [/^(kustomization\.ya?ml|Kustomization)$/, (folder) => `kubectl kustomize ${folder}`],
  [/^Chart\.yaml$/, (folder) => `helm template ${folder}`],
];

export function readInput(args: Arguments): Input {
  if (args.paths.length === 0 && args.context === null) {
    throw new InputError('give files or folders with manifests, or - to read them from stdin; see --help');
  }
  const files = args.paths.flatMap(readPath);
  if (args.context !== null && args.paths.length === 0) files.push(readObjects(args));
  if (files.length === 0) throw new InputError(`no .yaml, .yml or .json file in ${args.paths.join(', ')}`);
  const manifests = parseManifests(files);
  if (manifests.workloads.length === 0) {
    throw new InputError('the manifests contain no Deployment, StatefulSet, DaemonSet, ReplicaSet or Pod');
  }
  return { files, manifests, nodes: chooseNodes(args, manifests) };
}

function chooseNodes(args: Arguments, manifests: Manifests): NodeSpec[] {
  if (args.cluster !== null) return parseClusterFile(readText(args.cluster), args.cluster);
  if (args.context !== null) return parseManifests([kubectl(args, ['get', 'nodes'], 'nodes')]).nodes;
  const isSized = args.nodes !== null || args.zones !== null || args.cpu !== null || args.memory !== null;
  if (manifests.nodes.length > 0 && !isSized) return manifests.nodes;
  const count = args.nodes ?? 3;
  const sizes = Object.entries({ cpu: args.cpu, memory: args.memory }).filter(([, size]) => size !== null);
  const room = readRoom(Object.fromEntries(sizes), '--cpu, --memory:');
  return defaultNodes(count, args.zones ?? Math.min(3, count), room);
}

function readPath(path: string): SourceFile[] {
  if (path === '-') return [{ name: 'stdin', text: readFileSync(0, 'utf8') }];
  if (!existsSync(path)) throw new InputError(`there is no file or folder "${path}"`);
  if (!statSync(path).isDirectory()) return [{ name: path, text: readText(path) }];
  const entries = readdirSync(path, { withFileTypes: true });
  for (const [name, command] of NEEDS_TOOL) {
    const file = entries.find((entry) => name.test(entry.name));
    if (file) {
      throw new InputError(
        `the folder ${path} has a ${file.name}, so its files are only parts of the objects; use: ` +
          `${command(path)} | unlucky -`,
      );
    }
  }
  return entries
    .filter((entry) => !NO_MANIFEST.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const inside = join(path, entry.name);
      if (entry.isDirectory()) return readPath(inside);
      return MANIFEST.test(entry.name) ? [{ name: inside, text: readText(inside), found: true }] : [];
    });
}

export function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new InputError(`cannot read ${path}: ${(error as Error).message}`);
  }
}

const NAMESPACED = [
  'deployments.apps',
  'statefulsets.apps',
  'daemonsets.apps',
  'services',
  'poddisruptionbudgets.policy',
  'horizontalpodautoscalers.autoscaling',
  'resourcequotas',
  'limitranges',
].join(',');

function readObjects(args: Arguments): SourceFile {
  const scope = args.namespace === null ? ['--all-namespaces'] : ['--namespace', args.namespace];
  const objects = kubectl(args, ['get', NAMESPACED, ...scope], 'the objects of the cluster');
  const shared = kubectl(args, ['get', 'priorityclasses.scheduling.k8s.io,namespaces'], 'priority classes');
  const items = [objects, shared].flatMap(({ text }) => (JSON.parse(text) as { items: unknown[] }).items);
  return { name: 'cluster', text: JSON.stringify({ kind: 'List', items }) };
}

function kubectl(args: Arguments, command: string[], what: string): SourceFile {
  const context = args.context ? ['--context', args.context] : [];
  try {
    const text = execFileSync('kubectl', [...context, ...command, '--output', 'json'], {
      encoding: 'utf8',
      maxBuffer: 1 << 30,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { name: 'cluster', text };
  } catch (error) {
    const { stderr, message } = error as Error & { stderr?: string };
    throw new InputError(`kubectl cannot read ${what}: ${stderr?.trim() || message}`);
  }
}
