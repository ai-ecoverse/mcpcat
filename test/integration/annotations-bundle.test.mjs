import './helpers/isolate.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const file = join(root, 'dist/annotations.mjs');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

describe('the ./annotations export', () => {
  it('is mapped in package.json and keeps dist paths reachable', () => {
    assert.equal(pkg.exports['./annotations'], './dist/annotations.mjs');
    assert.equal(pkg.exports['./dist/*'], './dist/*');
    assert.ok(pkg.files.includes('dist'));
  });

  it('is one ESM file with no imports and no Node APIs', () => {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /^\s*import[\s{(*]/m);
    assert.doesNotMatch(source, /\bimport\(/);
    assert.doesNotMatch(source, /\brequire\(/);
    assert.doesNotMatch(source, /\b(process|Buffer|__dirname|globalThis\.process)\b/);
    assert.doesNotMatch(source, /node:/);
  });

  it('exports version 1, the two injectable functions and the schema filter', async () => {
    const mod = await import('@ai-ecoverse/mcpcat/annotations');
    assert.deepEqual(Object.keys(mod).sort(), [
      'ANNOTATION_BYTES',
      'ANNOTATION_KEYS',
      'acceptAnnotation',
      'annotationApi',
      'annotationEditor',
      'annotationsVersion',
    ]);
    assert.equal(mod.annotationsVersion, 1);
    assert.equal(mod.ANNOTATION_BYTES, 65_536);
    assert.equal(typeof mod.annotationApi, 'function');
    assert.equal(mod.annotationApi.length, 1);
    assert.equal(mod.annotationEditor.length, 2);
    assert.deepEqual(
      mod.acceptAnnotation({ id: 'a', kind: 'page', comment: 'c', script: 'x', html: '<b>' }),
      { id: 'a', kind: 'page', comment: 'c' }
    );
    assert.equal(mod.acceptAnnotation({ id: 'a', kind: 'nope' }), undefined);
    assert.equal(mod.acceptAnnotation({ id: '', kind: 'page' }), undefined);
    assert.equal(mod.acceptAnnotation([]), undefined);
    assert.equal(
      mod.acceptAnnotation({ id: 'a', kind: 'page', comment: 'x'.repeat(70_000) }),
      undefined
    );
  });

  it('stringifies each function into a body that compiles on its own', async () => {
    const mod = await import('@ai-ecoverse/mcpcat/annotations');
    for (const fn of [mod.annotationApi, mod.annotationEditor]) {
      const text = fn.toString();
      assert.match(text, /^function \w+\(/);
      assert.doesNotThrow(() => new Function(`return (${text});`));
    }
  });
});
