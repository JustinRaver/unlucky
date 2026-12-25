import {
  type Document,
  isAlias,
  isCollection,
  isMap,
  isNode,
  isSeq,
  type Pair,
  parseAllDocuments,
  type Scalar,
  stringify,
  type YAMLMap,
} from 'yaml';
import { InputError } from '../manifest/errors.ts';

type Fields = Record<string, unknown>;

type Field = Pair<Scalar, unknown>;

interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * Writes the patch of a fix into the manifests. Only the changed fields are written: the order, the comments and the
 * layout of everything else stay, letter by letter.
 */
export function applyPatch(manifests: string, patch: string): string {
  let text = manifests === '' || manifests.endsWith('\n') ? manifests : `${manifests}\n`;
  for (const document of parseAllDocuments(patch)) {
    const change = document.toJS() as Fields;
    text = changeObject(text, change) ?? `${text}---\n${stringify(change, { lineWidth: 0 })}`;
  }
  return text;
}

/** `null` when the manifests do not have the object. */
function changeObject(text: string, change: Fields): string | null {
  const documents = parse(text);
  for (const [index, document] of documents.entries()) {
    const object = findObject(document, change);
    if (!object) continue;
    const { spec } = change;
    const changed = new Editor(text, document).change(object, { spec });
    const wanted = documents.map((other) => other.toJS() as unknown);
    wanted[index] = replaceObject(wanted[index] as Fields, change, { spec });
    const written = parse(changed).map((other) => other.toJS() as unknown);
    if (canonical(written) !== canonical(wanted)) {
      throw new InputError(
        `the change of ${String(change.kind)} cannot be written into these manifests; use the patch that ` +
          `"unlucky fix" prints`,
      );
    }
    return changed;
  }
  return null;
}

const parse = (text: string): Document[] => [...parseAllDocuments(text, { merge: true })] as Document[];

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

function replaceObject(document: Fields, wanted: Fields, change: Fields): unknown {
  if (!Array.isArray(document.items)) return merge(document, change);
  const items = (document.items as Fields[]).map((item) =>
    identityOf(item) === identityOf(wanted) ? merge(item, change) : item,
  );
  return { ...document, items };
}

/** The part of a strategic merge patch that fixes use: maps go together, `null` deletes, lists replace. */
function merge(old: unknown, change: unknown): unknown {
  if (Array.isArray(change)) {
    return change.filter((entry) => !('$patch' in Object(entry))).map((entry) => merge(undefined, entry));
  }
  if (!isFields(change)) return change;
  const merged = isFields(old) ? { ...old } : {};
  for (const [key, value] of Object.entries(change)) {
    if (value === null) delete merged[key];
    else merged[key] = merge(merged[key], value);
  }
  return merged;
}

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Objects with the same content give the same text. For Kubernetes `null` is the same as no field. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, part: unknown) => {
    if (!isFields(part)) return part;
    const fields = Object.entries(part).filter(([, field]) => field !== null);
    return Object.fromEntries(fields.sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

/** The field whose value is a block map: the end of its colon and its column. */
interface Parent {
  colon: number;
  column: number;
}

/** Collects the edits that change one object of a document. */
class Editor {
  readonly #text: string;
  readonly #document: Document;
  readonly #newline: string;
  /** Lists stand as deep as their key, as `kubectl` writes them. */
  readonly #hasFlatLists: boolean;
  /** `{ a: 1 }` and not `{a: 1}`. */
  readonly #hasWideBraces: boolean;
  readonly #edits: Edit[] = [];

  constructor(text: string, document: Document) {
    this.#text = text;
    this.#document = document;
    this.#newline = text.includes('\r\n') ? '\r\n' : '\n';
    const [start, , end] = document.range!;
    this.#hasFlatLists = /^( *)[^\s#-][^\n]*:[ \t]*\r?\n\1- /m.test(text.slice(start, end));
    this.#hasWideBraces = !/\{[^\s}]/.test(text);
  }

  change(object: YAMLMap, change: Fields): string {
    this.#merge(object, change, null);
    // An insertion comes before a removal that begins at the same place.
    this.#edits.sort((a, b) => a.start - b.start || a.end - b.end);
    let changed = '';
    let at = 0;
    for (const { start, end, text } of this.#edits) {
      changed += this.#text.slice(at, start) + text;
      at = end;
    }
    return changed + this.#text.slice(at);
  }

  #merge(map: YAMLMap, change: Fields, parent: Parent | null): void {
    const pairs = map.items as Field[];
    const added: [string, unknown][] = [];
    const removed = new Set<Field>();
    const all = map.toJS(this.#document) as Fields;
    for (const [key, value] of Object.entries(change)) {
      const pair = pairs.find(({ key: own }) => own.value === key);
      if (pair && value === null) removed.add(pair);
      else if (pair) this.#change(pair, value, map);
      // A field that comes from `<<` can only be overwritten.
      else if (key in all) added.push([key, value === null ? null : merge(all[key], value)]);
      else if (value !== null) added.push([key, merge(undefined, value)]);
    }
    if (map.flow) this.#changeFlowFields(map, pairs, added, removed);
    else this.#changeBlockFields(pairs, added, removed, parent);
  }

  #change(pair: Field, value: unknown, { flow }: YAMLMap): void {
    const old = pair.value;
    const colon = this.#text.indexOf(':', pair.key.range![1]) + 1;
    const column = this.#columnOf(pair.key.range![0]);
    if (isMap(old) && isFields(value)) {
      this.#merge(old, value, { colon, column });
      return;
    }
    const wanted = merge(isAlias(old) ? old.toJS(this.#document) : undefined, value);
    const end = this.#endOf(pair);
    if (isSeq(old) && !old.flow && Array.isArray(wanted) && wanted.length > 0) {
      // A comment beside the last line speaks about the old value.
      const start = old.range![0];
      const text = this.#block(wanted, this.#columnOf(start), 2) + this.#newline;
      this.#edits.push({ start, end: this.#lineAfter(end), text });
    } else if (flow || (isCollection(old) && old.flow)) {
      this.#edits.push({ start: colon, end, text: ` ${this.#inline(wanted, pair)}` });
    } else {
      this.#edits.push({ start: colon, end, text: this.#below(wanted, column, 2) });
    }
  }

  /** New fields stand where the alphabet puts them, which is the usual order in manifests. */
  #changeBlockFields(
    pairs: Field[],
    added: [string, unknown][],
    removed: Set<Field>,
    parent: Parent | null,
  ): void {
    const column = this.#columnOf(pairs[0]!.key.range![0]);
    const step = parent ? column - parent.column : 2;
    for (const [key, value] of added.sort(([a], [b]) => (a < b ? -1 : 1))) {
      const next = pairs.findIndex((pair) => String(pair.key.value) > key);
      const before = next < 0 ? pairs.at(-1)! : pairs[next - 1];
      const at = this.#lineAfter(before ? this.#endOf(before) : (parent?.colon ?? 0));
      const field = `${key}:${this.#below(value, column, step)}`;
      this.#edits.push({ start: at, end: at, text: ' '.repeat(column) + field + this.#newline });
    }
    for (const pair of removed) {
      const start = pair.key.range![0] - column;
      this.#edits.push({ start, end: this.#lineAfter(this.#endOf(pair)), text: '' });
    }
    if (parent && added.length === 0 && removed.size === pairs.length) {
      this.#edits.push({ start: parent.colon, end: parent.colon, text: ' {}' });
    }
  }

  #changeFlowFields(map: YAMLMap, pairs: Field[], added: [string, unknown][], removed: Set<Field>): void {
    if (added.length + removed.size === 0) return;
    const fields = added.map(([key, value]) => `${this.#key(key, pairs)}: ${this.#inline(value, pairs[0])}`);
    const first = pairs.findIndex((pair) => !removed.has(pair));
    if (first < 0) {
      const [start, end] = map.range!;
      const space = this.#hasWideBraces ? ' ' : '';
      const inside = fields.length > 0 ? space + fields.join(', ') + space : '';
      this.#edits.push({ start: start + 1, end: end - 1, text: inside });
      return;
    }
    const between =
      pairs.length > 1 ? this.#text.slice(this.#endOf(pairs[0]!), pairs[1]!.key.range![0]) : ', ';
    const at = this.#endOf(pairs.at(-1)!);
    this.#edits.push({ start: at, end: at, text: fields.map((field) => between + field).join('') });
    pairs.forEach((pair, index) => {
      if (!removed.has(pair)) return;
      const start = index < first ? pair.key.range![0] : this.#endOf(pairs[index - 1]!);
      const end = index < first ? pairs[index + 1]!.key.range![0] : this.#endOf(pair);
      this.#edits.push({ start, end, text: '' });
    });
  }

  // ---- text of new values ----

  /** What follows the colon: a scalar on the same line, a collection below. */
  #below(value: unknown, column: number, step: number): string {
    if (!isCollectionOf(value)) return ` ${this.#block(value, column + step, step)}`;
    const deeper = Array.isArray(value) && this.#hasFlatLists ? column : column + step;
    return this.#newline + ' '.repeat(deeper) + this.#block(value, deeper, step);
  }

  #block(value: unknown, column: number, step: number): string {
    const lines = stringify(value, { lineWidth: 0, indent: step, indentSeq: !this.#hasFlatLists }).trimEnd();
    return lines.replaceAll('\n', this.#newline + ' '.repeat(column));
  }

  /** `like` is a field of the same map, for the style. */
  #inline(value: unknown, like?: Field): string {
    if ((like && isJson(like)) || String(value).includes('\n')) return JSON.stringify(value);
    const flowCollectionPadding = this.#hasWideBraces;
    return stringify(value, { lineWidth: 0, collectionStyle: 'flow', flowCollectionPadding }).trimEnd();
  }

  #key(key: string, pairs: Field[]): string {
    return pairs[0] && isJson(pairs[0]) ? JSON.stringify(key) : key;
  }

  // ---- places in the old text ----

  #columnOf(offset: number): number {
    return offset - (this.#text.lastIndexOf('\n', offset - 1) + 1);
  }

  #lineAfter(offset: number): number {
    return this.#text.indexOf('\n', offset) + 1;
  }

  /** Where the last letter of a field ends, without the comments that follow. */
  #endOf({ key, value }: Field): number {
    return this.#lastLetter(value) ?? this.#text.indexOf(':', key.range![1]) + 1;
  }

  /** `null` for a value that has no letters. */
  #lastLetter(node: unknown): number | null {
    if (isCollection(node) && !node.flow) {
      const last = node.items.at(-1);
      const end = isMap(node) ? this.#endOf(last as Field) : this.#lastLetter(last);
      if (end !== null) return end;
    }
    if (!isNode(node)) return null;
    const [start, end] = node.range!;
    return start === end ? null : start + this.#text.slice(start, end).trimEnd().length;
  }
}

function isCollectionOf(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.keys(value).length > 0;
}

const isJson = ({ key }: Field): boolean => key.type === 'QUOTE_DOUBLE';
