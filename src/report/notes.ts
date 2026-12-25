import type { Report } from './types.ts';
import { listOf } from './words.ts';

/** What the result does not cover, one line for each reason. */
export function renderNotes(
  { notes, skippedKinds, skippedFiles }: Report,
  all: boolean,
): { text: string; indent: number }[] {
  const lines: { text: string; indent: number }[] = [];
  const few = (names: string[]) =>
    all || names.length <= 4 ? listOf(names) : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
  const hasNamespaces = new Set(notes.map(({ namespace }) => namespace)).size > 1;
  const seen = new Map<string, string[]>();
  for (const { object, namespace, path, reason, source } of notes) {
    const name = hasNamespaces || source === 'cluster' ? `${object} in ${namespace}` : object;
    const text = path ? `${path}: ${reason}` : reason;
    seen.set(text, [...(seen.get(text) ?? []), name]);
  }
  if (seen.size > 0) lines.push({ text: 'Notes on what the result does not cover:', indent: 0 });
  for (const [text, objects] of seen) lines.push({ text: `${text} (${few(objects)})`, indent: 2 });
  if (skippedKinds.length > 0) {
    const kinds = skippedKinds.map(({ kind, count }) => `${count} ${kind}`).join(', ');
    lines.push({ text: `Skipped kinds: ${kinds}.`, indent: 0 });
  }
  if (skippedFiles.length > 0) {
    lines.push({ text: `Skipped files without a Kubernetes object: ${few(skippedFiles)}.`, indent: 0 });
  }
  return lines;
}

/** What the limits left open, one sentence for each group of workloads. */
export function renderUnfinished({ unfinished }: Report, all: boolean): string[] {
  const parts = {
    search: (names: string) => `${names}: there may be a longer or another way`,
    'shared-room': (names: string) =>
      `how the pods of ${names} take each other's room; the search looked at them one by one, as if the others stay out of the way`,
    'unlikely-placements': (names: string) => `${names} with placements that the scheduler avoids`,
    'blocked-drains': (names: string) => `what a drain that never ends does to ${names}`,
  };
  return unfinished.map(({ workloads, part }) => `${parts[part](shorten(workloads, all))}.`);
}

export function shorten(names: string[], all: boolean): string {
  const most = 8;
  if (all || names.length <= most + 1) return listOf(names);
  return `${names.slice(0, most).join(', ')} and ${names.length - most} more`;
}
