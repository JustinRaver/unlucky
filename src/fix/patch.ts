import { stringify } from 'yaml';

/** Part of a Kubernetes object: a strategic merge patch, as `kubectl patch` and Kustomize take it, or a new object. */
export type ApiObject = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string };
  spec?: object;
};

/** One document per object, with the command for it; changes of the same object are merged. */
export function renderPatch(objects: ApiObject[], isNew: (object: ApiObject) => boolean): string {
  const merged = new Map<string, ApiObject>();
  for (const object of objects) {
    const { kind, metadata } = object;
    const key = `${kind} ${metadata.namespace ?? ''}/${metadata.name}`;
    const known = merged.get(key);
    merged.set(key, known ? (merge(known, object) as ApiObject) : object);
  }
  return [...merged.values()]
    .map((object) => {
      const { name, namespace } = object.metadata;
      const target = `${object.kind.toLowerCase()} ${name}${namespace ? ` -n ${namespace}` : ''}`;
      const how = isNew(object)
        ? 'a new object: kubectl apply -f FILE'
        : `part of the object: kubectl patch ${target} --patch-file FILE`;
      return `# ${how}\n${stringify(object, { lineWidth: 0 })}`;
    })
    .join('---\n');
}

function merge(a: unknown, b: unknown): unknown {
  if (!isRecord(a) || !isRecord(b)) return b;
  const result = { ...a };
  for (const [key, value] of Object.entries(b)) result[key] = key in a ? merge(a[key], value) : value;
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
