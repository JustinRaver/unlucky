import {
  type Document,
  isMap,
  isSeq,
  parseAllDocuments,
  parseDocument,
  stringify,
  type ToStringOptions,
  type YAMLMap,
} from 'yaml';

type Fields = Record<string, unknown>;

/**
 * Writes the patch of a fix into the manifests. Comments stay, and objects that the patch does not name stay as they
 * are, letter by letter.
 */
export function applyPatch(manifests: string, patch: string): string {
  const parts = splitDocuments(manifests);
  for (const document of parseAllDocuments(patch)) {
    const change = document.toJS() as Fields;
    const index = parts.findIndex((part) => findObject(parseDocument(part), change) !== null);
    if (index < 0) {
      parts.push(stringify(change, { lineWidth: 0 }));
      continue;
    }
    const target = parseDocument(parts[index]!);
    const { spec } = change;
    merge(target, findObject(target, change)!, { spec });
    parts[index] = target.toString(styleOf(parts[index]!));
  }
  return parts.map((part) => (part.endsWith('\n') ? part : `${part}\n`)).join('---\n');
}

/** A separator that carries more than its three dashes stays with the document that it opens. */
function splitDocuments(text: string): string[] {
  return text.replace(/^---[ \t]*\n/, '').split(/^---[ \t]*\n/m);
}

function styleOf(text: string): ToStringOptions {
  return {
    lineWidth: 0,
    indentSeq: !/^( *)[^\s#-][^\n]*:[ \t]*\n\1- /m.test(text),
    flowCollectionPadding: !/\{\S/.test(text),
  };
}

function findObject({ contents }: Document, wanted: Fields): YAMLMap | null {
  if (!isMap(contents)) return null;
  const items = contents.get('items', true);
  const objects = isSeq(items) ? items.items.filter(isMap) : [contents];
  return objects.find((object) => identityOf(object.toJSON() as Fields) === identityOf(wanted)) ?? null;
}

function identityOf({ kind, metadata }: Fields): string {
  const { name, namespace } = (metadata ?? {}) as { name?: string; namespace?: string };
  return `${String(kind)} ${namespace ?? 'default'}/${name}`;
}

/** The part of a strategic merge patch that fixes use: maps go together, `null` deletes, lists replace. */
function merge(document: Document, target: YAMLMap, change: Fields): void {
  for (const [key, value] of Object.entries(change)) {
    const old = target.get(key, true);
    if (value === null) target.delete(key);
    else if (isMap(old) && typeof value === 'object' && !Array.isArray(value))
      merge(document, old, value as Fields);
    else target.set(key, document.createNode(withoutDirectives(value)));
  }
}

function withoutDirectives(value: unknown): unknown {
  if (Array.isArray(value))
    return value.filter((entry) => !('$patch' in Object(entry))).map(withoutDirectives);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) =>
      entry === null ? [] : [[key, withoutDirectives(entry)]],
    ),
  );
}
