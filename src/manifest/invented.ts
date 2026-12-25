import { matches, selectorFromLabels, type Requirement } from './selector.ts';
import type { FieldNote, Manifests, NodeSpec, PodTemplate, Workload } from './types.ts';

/**
 * Invented nodes stand for a cluster that nobody described. A label that none of them has says nothing about the
 * real cluster, so a rule that asks for it counts as fulfilled, and a note names it.
 */
export function relaxNodeRules(
  manifests: Manifests,
  nodes: NodeSpec[],
): { manifests: Manifests; notes: FieldNote[] } {
  if (!nodes.every(({ invented }) => invented)) return { manifests, notes: [] };
  const notes: FieldNote[] = [];
  const workloads = manifests.workloads.map((workload) => {
    const unknown = new Set<string>();
    const template = relax(workload.template, nodes, unknown);
    if (unknown.size === 0) return workload;
    notes.push(noteOn(workload, [...unknown]));
    return { ...workload, template };
  });
  return { manifests: { ...manifests, workloads }, notes };
}

const CORE = new Set(['cpu', 'memory', 'pods', 'ephemeral-storage']);

function noteOn({ kind, namespace, name, source }: Workload, unknown: string[]): FieldNote {
  return {
    object: `${kind}/${name}`,
    namespace,
    path: unknown.join(', '),
    reason:
      'no manifest says which nodes have this, so it counts as fulfilled; --cluster or --from-context judges it',
    source,
  };
}

function relax(template: PodTemplate, nodes: NodeSpec[], unknown: Set<string>): PodTemplate {
  const isKnown = (requirement: Requirement) => {
    if (nodes.some((node) => matches([requirement], nodeFields(node)))) return true;
    unknown.add(describeRequirement(requirement));
    return false;
  };
  const hasKey = ({ topologyKey }: { topologyKey: string }) => {
    if (nodes.some(({ labels }) => topologyKey in labels)) return true;
    unknown.add(`topologyKey ${topologyKey}`);
    return false;
  };
  const requests = Object.keys(template.requests).filter(
    (name) => !CORE.has(name) && nodes.every(({ allocatable }) => allocatable && !(name in allocatable)),
  );
  for (const name of requests) unknown.add(`request of ${name}`);
  const known = ({ ...amounts }: Record<string, number>) => {
    for (const name of requests) delete amounts[name];
    return amounts;
  };
  const nodeSelector = Object.fromEntries(
    Object.entries(template.nodeSelector).filter(([key, value]) =>
      isKnown({ key, operator: 'In', values: [value] }),
    ),
  );
  const terms = template.nodeAffinity?.map((term) => term.filter(isKnown)) ?? null;
  const nodeName = nodes.some(({ name }) => name === template.nodeName) ? template.nodeName : null;
  if (nodeName !== template.nodeName) unknown.add(`nodeName ${template.nodeName}`);
  return {
    ...template,
    requests: known(template.requests),
    scoringRequests: known(template.scoringRequests),
    nodeName,
    nodeSelector,
    // The terms are alternatives, so one that is always fulfilled fulfils them all.
    nodeAffinity: terms?.some((term) => term.length === 0) ? null : terms,
    affinity: template.affinity.filter(hasKey),
    antiAffinity: template.antiAffinity.filter(hasKey),
    spread: template.spread.filter((constraint) => !constraint.hard || hasKey(constraint)),
  };
}

export function nodeFields({ labels, name }: NodeSpec): Record<string, string> {
  return { ...labels, 'metadata.name': name };
}

/** All that a node has to have, in words; `null` when it does. */
export function unmetNodeRule(template: PodTemplate, node: NodeSpec): string | null {
  const fields = nodeFields(node);
  const unmet = (requirements: Requirement[]) =>
    requirements.filter((requirement) => !matches([requirement], fields)).map(describeRequirement);
  const missing = unmet(selectorFromLabels(template.nodeSelector));
  if (missing.length > 0) return missing.join(' and ');
  if (template.nodeAffinity === null) return null;
  const terms = template.nodeAffinity.map(unmet);
  if (terms.some((term) => term.length === 0)) return null;
  return terms.map((term) => term.join(' and ')).join(' or ');
}

function describeRequirement({ key, operator, values }: Requirement): string {
  switch (operator) {
    case 'In':
      return values.length === 1 ? `${key}=${values[0]}` : `${key} in (${values.join(', ')})`;
    case 'NotIn':
      return `${key} not in (${values.join(', ')})`;
    case 'Exists':
      return key;
    case 'DoesNotExist':
      return `!${key}`;
    case 'Gt':
      return `${key} > ${values[0]}`;
    case 'Lt':
      return `${key} < ${values[0]}`;
  }
}
