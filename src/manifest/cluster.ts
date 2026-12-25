import { parse } from 'yaml';
import { asArray, asCount, asRecord, asString, asStringMap, type Json, type JsonRecord } from './access.ts';
import { InputError } from './errors.ts';
import type { SourceFile } from './parse.ts';
import { parseResource } from './quantity.ts';
import type { NodeSpec, Resources, Taint } from './types.ts';

export const HOSTNAME = 'kubernetes.io/hostname';
export const ZONE = 'topology.kubernetes.io/zone';

/** The name that the zone label had before 1.17; many manifests still use it. */
export const LEGACY_ZONE = 'failure-domain.beta.kubernetes.io/zone';

const DEFAULT_PODS_PER_NODE = 110;

/** Nodes with room for everything, spread over the zones in turn. */
export function defaultNodes(count = 3, zones = 3, allocatable: Resources | null = null): NodeSpec[] {
  if (count < 1 || zones < 1) throw new InputError('a cluster needs at least one node and one zone');
  return Array.from({ length: count }, (_, index) =>
    makeNode(`node-${letters(index)}`, `zone-${letters(index % zones)}`, {}, [], allocatable),
  ).map((node) => ({ ...node, invented: true }));
}

function letters(index: number): string {
  const last = String.fromCharCode(97 + (index % 26));
  return index < 26 ? last : letters(Math.floor(index / 26) - 1) + last;
}

function makeNode(
  name: string,
  zone: string | null,
  labels: Record<string, string>,
  taints: Taint[],
  allocatable: Resources | null,
): NodeSpec {
  return {
    name,
    labels: {
      [HOSTNAME]: name,
      'kubernetes.io/os': 'linux',
      'kubernetes.io/arch': 'amd64',
      'beta.kubernetes.io/os': 'linux',
      'beta.kubernetes.io/arch': 'amd64',
      'topology.kubernetes.io/region': 'region-a',
      ...(zone === null ? {} : { [ZONE]: zone, [LEGACY_ZONE]: zone }),
      ...labels,
    },
    taints,
    allocatable: allocatable && { pods: DEFAULT_PODS_PER_NODE, ...allocatable },
    unschedulable: false,
    invented: false,
  };
}

const GROUP_FIELDS = new Set([
  'name',
  'count',
  'zone',
  'zones',
  'cpu',
  'memory',
  'pods',
  'ephemeral-storage',
  'labels',
  'taints',
]);

/** The format is documented in the README: a list `nodes` of groups with `count`, `zone`, `cpu`, `memory`… */
export function parseClusterFile(text: string, source: string): NodeSpec[] {
  const file = asRecord(parse(text) as Json, source);
  if (file.kind) throw new InputError(`${source}: give Node objects together with the manifests, not here`);
  const nodes: NodeSpec[] = [];
  asArray(file.nodes, `${source}: nodes`).forEach((entry, index) => {
    const at = `${source}: nodes[${index}]`;
    const group = asRecord(entry, at);
    const unknown = Object.keys(group).filter((key) => !GROUP_FIELDS.has(key));
    if (unknown.length > 0) throw new InputError(`${at}: unknown field "${unknown[0]}"`);
    const count = asCount(group.count, 1, `${at}.count`);
    const zones = group.zone ? [String(group.zone)] : asArray(group.zones, `${at}.zones`).map(String);
    const allocatable = readRoom(group, at);
    for (let i = 0; i < count; i++) {
      const own = group.name ? String(group.name) + (count > 1 ? `-${i + 1}` : '') : null;
      const name = own ?? `node-${letters(nodes.length)}`;
      nodes.push(
        makeNode(
          name,
          zones.length > 0 ? zones[i % zones.length]! : null,
          asStringMap(group.labels, `${at}.labels`),
          asArray(group.taints, `${at}.taints`).map((taint) => parseTaint(taint, `${at}.taints`)),
          allocatable,
        ),
      );
    }
  });
  if (nodes.length === 0) throw new InputError(`${source}: the list "nodes" is empty`);
  checkUnique(nodes, source);
  return nodes;
}

export function checkUnique(nodes: NodeSpec[], source: string): void {
  const names = new Set<string>();
  for (const { name } of nodes) {
    if (names.has(name)) throw new InputError(`${source}: two nodes have the name "${name}"`);
    names.add(name);
  }
}

/** How somebody describes the nodes; the same words as on the command line. */
export interface ClusterChoice {
  /** The text of a cluster file. It stands alone: the other fields do not change it. */
  cluster?: SourceFile | null;
  nodes?: number | null;
  zones?: number | null;
  /** For each node, as in a manifest: `4` or `500m`. */
  cpu?: string | null;
  memory?: string | null;
}

/** The described nodes, the Node objects of the manifests, or three invented nodes in three zones. */
export function chooseNodes(given: NodeSpec[], choice: ClusterChoice): NodeSpec[] {
  const { cluster = null, nodes = null, zones = null, cpu = null, memory = null } = choice;
  if (cluster !== null) return parseClusterFile(cluster.text, cluster.name);
  const isDescribed = [nodes, zones, cpu, memory].some((part) => part !== null);
  if (given.length > 0 && !isDescribed) return given;
  const count = nodes ?? 3;
  const sizes = Object.entries({ cpu, memory }).filter(([, size]) => size !== null);
  const room = readRoom(Object.fromEntries(sizes), '--cpu, --memory:');
  return defaultNodes(count, zones ?? Math.min(3, count), room);
}

/** Room that the user leaves out has no limit, except that a node takes 110 pods. */
export function readRoom(
  { cpu, memory, pods, 'ephemeral-storage': storage }: JsonRecord,
  at: string,
): Resources | null {
  if ([cpu, memory, pods, storage].every((amount) => amount === undefined)) return null;
  return {
    cpu: cpu === undefined ? Infinity : parseResource('cpu', cpu, `${at} cpu`),
    memory: memory === undefined ? Infinity : parseResource('memory', memory, `${at} memory`),
    pods: asCount(pods, DEFAULT_PODS_PER_NODE, `${at} pods`),
    ...(storage === undefined
      ? {}
      : { 'ephemeral-storage': parseResource('ephemeral-storage', storage, `${at} ephemeral-storage`) }),
  };
}

/** `key=value:Effect` or the object of the API. */
function parseTaint(input: Json, where: string): Taint {
  if (typeof input !== 'string') {
    const taint = asRecord(input, where);
    return {
      key: asString(taint.key, `${where}.key`),
      value: String(taint.value ?? ''),
      effect: asString(taint.effect, `${where}.effect`),
    };
  }
  const match = /^([^=:]+)(?:=([^:]*))?:(NoSchedule|PreferNoSchedule|NoExecute)$/.exec(input);
  if (!match) throw new InputError(`${where}: "${input}" is not of the form key=value:NoSchedule`);
  return { key: match[1]!, value: match[2] ?? '', effect: match[3]! };
}

/** These come and go with the state of the node, which the model computes itself. */
const LIFECYCLE_TAINT = /^node\.kubernetes\.io\/(not-ready|unreachable|unschedulable)$/;

export function parseNode(object: Json): NodeSpec {
  const node = asRecord(object, 'Node');
  const metadata = asRecord(node.metadata, 'Node metadata');
  const name = asString(metadata.name, 'Node metadata.name');
  const spec = asRecord(node.spec, `Node/${name} spec`);
  const status = asRecord(node.status, `Node/${name} status`);
  const room = asRecord(status.allocatable ?? status.capacity, `Node/${name} status.allocatable`);
  const allocatable = Object.fromEntries(
    Object.entries(room).map(([key, amount]) => [key, parseResource(key, amount, `Node/${name} ${key}`)]),
  );
  return {
    name,
    labels: { [HOSTNAME]: name, ...asStringMap(metadata.labels, `Node/${name} labels`) },
    taints: asArray(spec.taints, `Node/${name} taints`)
      .map((taint) => parseTaint(taint, `Node/${name} taints`))
      .filter((taint) => !LIFECYCLE_TAINT.test(taint.key)),
    allocatable: Object.keys(allocatable).length > 0 ? allocatable : null,
    unschedulable: spec.unschedulable === true,
    invented: false,
  };
}
