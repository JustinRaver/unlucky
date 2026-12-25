import { stringify } from 'yaml';

/** Part of a Kubernetes object: a strategic merge patch, as `kubectl patch` and Kustomize take it. */
export type ApiObject = {
  $patch?: 'delete';
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string };
  spec?: object;
};

/** One document per object; changes of the same object are merged. */
export function renderPatch(objects: ApiObject[]): string {
  const merged = new Map<string, ApiObject>();
  for (const object of objects) {
    const { kind, metadata } = object;
    const key = `${kind} ${metadata.namespace ?? ''}/${metadata.name}`;
    const known = merged.get(key);
    merged.set(key, known ? (merge(known, object) as ApiObject) : object);
  }
  return [...merged.values()].map((object) => stringify(object, { lineWidth: 0 })).join('---\n');
}

function merge(a: unknown, b: unknown): unknown {
  if (Array.isArray(a) && Array.isArray(b)) return mergeLists(a, b);
  if (!isRecord(a) || !isRecord(b)) return b;
  const result = { ...a };
  for (const [key, value] of Object.entries(b)) result[key] = key in a ? merge(a[key], value) : value;
  return result;
}

/** The only lists in our patches are spread constraints, one per topology key. */
function mergeLists(a: unknown[], b: unknown[]): unknown[] {
  const keyOf = (item: unknown) => (isRecord(item) ? item.topologyKey : item);
  const added = b.filter((item) => !a.some((other) => keyOf(other) === keyOf(item)));
  return [...a, ...added];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
