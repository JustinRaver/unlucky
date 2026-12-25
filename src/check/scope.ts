import { InputError } from '../manifest/errors.ts';
import { relaxNodeRules } from '../manifest/invented.ts';
import { matches } from '../manifest/selector.ts';
import type { FieldNote, Manifests, NodeSpec, PodTemplate, Service, Workload } from '../manifest/types.ts';
import { applyOver } from './change.ts';
import type { ModelOptions } from '../model/options.ts';

export interface Scope {
  /** The input without services that select nothing, and with a stand-in for each workload without a service. */
  manifests: Manifests;
  notes: FieldNote[];
}

/** Decides what the search checks. */
export function chooseScope(input: Manifests, nodes: NodeSpec[], options: ModelOptions): Scope {
  const { manifests: wanted, notes: relaxed } = relaxNodeRules(input, nodes);
  const manifests = input.before ? applyOver(relaxNodeRules(input.before, nodes).manifests, wanted) : wanted;
  const notes = [...manifests.notes, ...relaxed];
  const services: Service[] = [];
  const served = new Set<Workload>();
  for (const service of manifests.services) {
    const selected = manifests.workloads.filter((workload) => selects(service, workload));
    selected.forEach((workload) => served.add(workload));
    if (selected.some(isActive)) {
      services.push(service);
      continue;
    }
    notes.push({
      object: `Service/${service.name}`,
      namespace: service.namespace,
      path: 'spec.selector',
      reason:
        selected.length === 0
          ? 'selects no pod of these manifests'
          : 'selects only workloads with 0 replicas',
      source: service.source,
    });
  }
  for (const workload of manifests.workloads) {
    const { kind, namespace, name, title, source, line } = workload;
    if (served.has(workload) || !isActive(workload) || kind === 'DaemonSet' || kind === 'Pod') continue;
    const mayBeOff = manifests.autoscalers.find(
      (autoscaler) =>
        autoscaler.namespace === namespace &&
        autoscaler.targetKind === kind &&
        autoscaler.targetName === name &&
        autoscaler.minReplicas === 0,
    );
    if (mayBeOff) {
      const reason = `HorizontalPodAutoscaler/${mayBeOff.name} may scale it to 0, so 0 ready pods are no finding`;
      notes.push({ object: `${kind}/${name}`, namespace, path: 'spec.replicas', reason, source });
      continue;
    }
    services.push({ namespace, name, title, source, line, selector: {}, standsFor: kind });
  }
  for (const { namespace, name, source, selector } of manifests.budgets) {
    const isUsed = manifests.workloads.some(
      (workload) => workload.namespace === namespace && matches(selector, workload.template.labels),
    );
    if (isUsed) continue;
    const reason = 'selects no pod of these manifests, so it protects nothing here';
    notes.push({ object: `PodDisruptionBudget/${name}`, namespace, path: 'spec.selector', reason, source });
  }
  for (const { namespace, name, source, targetKind, targetName } of manifests.autoscalers) {
    const hasTarget = manifests.workloads.some(
      (workload) =>
        workload.namespace === namespace && workload.kind === targetKind && workload.name === targetName,
    );
    if (hasTarget) continue;
    notes.push({
      object: `HorizontalPodAutoscaler/${name}`,
      namespace,
      path: 'spec.scaleTargetRef',
      reason: `${targetKind}/${targetName} is not in these manifests, so the autoscaler does nothing here`,
      source,
    });
  }
  rejectUnknownMinimums(services, options);
  return { manifests: { ...manifests, services }, notes };
}

/** The input without one workload, and without services that have no other. */
export function without(manifests: Manifests, workload: Workload): Manifests {
  const workloads = manifests.workloads.filter((other) => other !== workload);
  const services = manifests.services.filter((service) =>
    workloads.some((other) =>
      service.standsFor
        ? service.standsFor === other.kind &&
          service.name === other.name &&
          service.namespace === other.namespace
        : isActive(other) && selects(service, other),
    ),
  );
  return { ...manifests, workloads, services };
}

function selects(
  { namespace, selector }: Service,
  { namespace: other, template, oldTemplate = template }: Workload,
): boolean {
  const isSelected = ({ labels }: PodTemplate) =>
    Object.entries(selector).every(([key, value]) => labels[key] === value);
  return namespace === other && (isSelected(template) || isSelected(oldTemplate));
}

function isActive({ kind, replicas }: Workload): boolean {
  return replicas > 0 || kind === 'DaemonSet';
}

function rejectUnknownMinimums(services: Service[], { minReady }: ModelOptions): void {
  for (const key of minReady.keys()) {
    if (services.some(({ namespace, name }) => key === name || key === `${namespace}/${name}`)) continue;
    const known = services.map(({ title }) => title);
    const names =
      known.length === 0
        ? 'nothing here has pods'
        : `the names here are ${known.slice(0, 8).join(', ')}${known.length > 8 ? ', …' : ''}`;
    throw new InputError(`--min ${key}: no service and no workload with pods has this name; ${names}`);
  }
}
