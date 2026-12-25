import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check } from '../src/report/build.ts';
import { renderText } from '../src/report/text.ts';
import { type Json, manifests, workload } from './build.ts';

const inNamespace = (object: Json, namespace: string): Json => ({
  ...object,
  metadata: { ...(object.metadata as Json), namespace },
});

test('objects of the same name are listed with their namespaces', () => {
  const opening = (...objects: Json[]) => {
    const report = check(manifests(...objects));
    return renderText(report, { color: false, verbose: false, all: false }).split('\n')[0];
  };
  const web = workload('web', { replicas: 2 });
  const twice = [inNamespace(web, 'blog'), inNamespace(web, 'shop')];
  assert.equal(opening(...twice), 'Checked 2 workloads without a Service: blog/web and shop/web.');
  assert.equal(opening(web), 'Checked 1 workload without a Service: web.');
});
