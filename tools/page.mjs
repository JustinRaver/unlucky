/** Puts the page together: node tools/page.mjs [FOLDER]. Needs dist/unlucky-web.mjs, see tools/bundle.mjs. */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { readArguments } from '../src/cli/args.ts';
import { parseClusterFile, ZONE } from '../src/manifest/cluster.ts';

const site = process.argv[2] ?? 'build/site';
const FIRST = '17-budget-counts-dead-node';

/** The page takes nodes from the manifests only. */
function writeNodes(clusterFile) {
  return parseClusterFile(readFileSync(clusterFile, 'utf8'), clusterFile)
    .map(({ name, labels, taints, allocatable }) => {
      const own = Object.entries(labels).filter(
        ([label]) => label === ZONE || !label.includes('kubernetes.io/'),
      );
      const room = { cpu: `${allocatable?.cpu ?? 64_000}m`, memory: '64Gi', pods: 110 };
      return stringify({
        apiVersion: 'v1',
        kind: 'Node',
        metadata: { name, labels: Object.fromEntries(own) },
        ...(taints.length > 0 && { spec: { taints } }),
        status: { allocatable: room },
      });
    })
    .join('---\n');
}

function readScenario(id) {
  const folder = join('scenarios', id);
  const { title, source, flags } = parse(readFileSync(join(folder, 'scenario.yaml'), 'utf8'));
  const { nodes, zones, cpu, memory, cluster, search } = readArguments([
    'check',
    ...flags.split(/\s+/),
    'broken.yaml',
  ]);
  const { events, minReady, defaultMinReady, races, ...model } = search.model;
  const manifests = readFileSync(join(folder, 'broken.yaml'), 'utf8');
  return {
    id,
    title,
    source,
    yaml: cluster ? `${manifests.trimEnd()}\n---\n${writeNodes(join(folder, cluster))}` : manifests,
    options: {
      ...(nodes !== null && { nodes }),
      ...(zones !== null && { zones }),
      ...(cpu !== null && { cpu }),
      ...(memory !== null && { memory }),
      ...model,
      events: [...events],
      minReady: Math.max(defaultMinReady, ...minReady.values()),
      placement: search.placement,
    },
  };
}

const ids = readdirSync('scenarios').filter((id) => existsSync(join('scenarios', id, 'scenario.yaml')));
const examples = [FIRST, ...ids.filter((id) => id !== FIRST).sort()].map(readScenario);
mkdirSync(site, { recursive: true });
cpSync('web', site, { recursive: true });
cpSync('dist/unlucky-web.mjs', join(site, 'unlucky.js'));
writeFileSync(join(site, 'examples.json'), JSON.stringify(examples));
console.log(`${site}: ${examples.length} examples`);
