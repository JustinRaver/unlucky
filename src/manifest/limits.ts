import { asArray, asRecord, type JsonRecord } from './access.ts';
import { parseQuantity } from './quantity.ts';
import { parseAmounts, podTotal, requestAboveLimit, sizesOf } from './pod.ts';
import type { ContainerResources, Manifests, PodTemplate, Resources } from './types.ts';

/** One entry of the `limits` of a LimitRange. */
export interface LimitRule {
  namespace: string;
  /** Name of the LimitRange. */
  name: string;
  scope: 'Container' | 'Pod';
  min: Resources;
  max: Resources;
  default: Resources;
  defaultRequest: Resources;
  maxRatio: Readonly<Record<string, number>>;
}

export function parseLimitRange(spec: JsonRecord, namespace: string, name: string, at: string): LimitRule[] {
  return asArray(spec.limits, `${at}.limits`).flatMap((entry): LimitRule[] => {
    const item = asRecord(entry, `${at}.limits`);
    if (item.type !== 'Container' && item.type !== 'Pod') return [];
    const read = (field: string) => parseAmounts(item[field], `${at}.limits.${field}`);
    const max = read('max');
    const min = read('min');
    // https://github.com/kubernetes/kubernetes/blob/v1.36.1/pkg/apis/core/v1/defaults.go SetDefaults_LimitRangeItem
    const limit = item.type === 'Container' ? { ...max, ...read('default') } : {};
    const request = item.type === 'Container' ? { ...min, ...limit, ...read('defaultRequest') } : {};
    const ratios = Object.entries(asRecord(item.maxLimitRequestRatio, `${at}.limits.maxLimitRequestRatio`));
    return [
      {
        namespace,
        name,
        scope: item.type,
        min,
        max,
        default: limit,
        defaultRequest: request,
        maxRatio: Object.fromEntries(ratios.map(([key, value]) => [key, parseQuantity(value, at)])),
      },
    ];
  });
}

/**
 * Does to the pods what the admission plugin LimitRanger does when the API server creates them.
 * https://github.com/kubernetes/kubernetes/blob/v1.36.1/plugin/pkg/admission/limitranger/admission.go
 */
export function applyLimitRanges(manifests: Manifests, rules: LimitRule[]): void {
  if (rules.length === 0) return;
  manifests.workloads = manifests.workloads.map((workload) => {
    const own = rules.filter(({ namespace }) => namespace === workload.namespace);
    return own.length === 0 ? workload : { ...workload, template: applyRules(workload.template, own) };
  });
}

function applyRules(template: PodTemplate, rules: LimitRule[]): PodTemplate {
  const containers = template.containers.map((container) =>
    rules.reduce<ContainerResources>(
      (own, rule) => ({
        ...own,
        limits: { ...rule.default, ...own.limits },
        requests: { ...rule.defaultRequest, ...own.requests },
      }),
      container,
    ),
  );
  let rejection: string | null = null;
  for (const rule of rules) {
    if (rule.scope === 'Container') {
      for (const own of containers) rejection ??= violation(rule, own, `the container ${own.name}`);
      continue;
    }
    const total = {
      requests: podTotal(containers, 'requests', {}, {}),
      limits: podTotal(containers, 'limits', {}, {}),
    };
    rejection ??= violation(rule, total, 'the pod');
  }
  for (const { name, requests, limits } of containers) {
    const above = requestAboveLimit(requests, limits);
    if (above)
      rejection ??= `the container ${name} requests more ${above} than the limit that LimitRange gives it`;
  }
  return { ...template, ...sizesOf(containers, template.overhead), rejection };
}

/** minConstraint, maxConstraint and limitRequestRatioConstraint */
function violation(
  rule: LimitRule,
  { requests, limits }: Pick<ContainerResources, 'requests' | 'limits'>,
  who: string,
): string | null {
  const by = `LimitRange/${rule.name}`;
  for (const [name, min] of Object.entries(rule.min)) {
    const [request, limit] = [requests[name], limits[name]];
    if (request === undefined) return `${by} asks for a minimum of ${name}, but ${who} requests none`;
    if (request < min || (limit !== undefined && limit < min)) {
      return `${who} has less ${name} than the minimum of ${by}`;
    }
  }
  for (const [name, max] of Object.entries(rule.max)) {
    const [request, limit] = [requests[name], limits[name]];
    if (limit === undefined) return `${by} has a maximum of ${name}, but ${who} has no limit`;
    if (limit > max || (request !== undefined && request > max)) {
      return `${who} has more ${name} than the maximum of ${by}`;
    }
  }
  for (const [name, ratio] of Object.entries(rule.maxRatio)) {
    const [request, limit] = [requests[name] ?? 0, limits[name] ?? 0];
    if (request === 0 || limit === 0)
      return `${by} limits the ratio of ${name}, but ${who} has no request or no limit`;
    if (limit / request > ratio)
      return `the limit of ${name} of ${who} is too far above its request for ${by}`;
  }
  return null;
}
