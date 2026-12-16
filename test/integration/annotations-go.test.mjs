import './helpers/isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundle } from '../../scripts/annotations.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const file = 'annotations/annotations.json';
const mod = await import('@ai-ecoverse/mcpcat/annotations');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const committed = () =>
  execFileSync('git', ['-C', root, 'cat-file', 'blob', `:${file}`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

const changed = (stored, built) => {
  let old;
  try {
    old = JSON.parse(stored);
  } catch {
    return 'is not JSON';
  }
  const now = JSON.parse(built);
  const fields = Object.keys({ ...old, ...now }).filter(
    (key) => JSON.stringify(old[key]) !== JSON.stringify(now[key])
  );
  return fields.length > 0 ? `differs in ${fields.join(', ')}` : 'differs in formatting';
};

const withGo = (t, body) => {
  const scratch = mkdtempSync(join(tmpdir(), 'mcpcat-go-'));
  const env = {
    ...process.env,
    GOTOOLCHAIN: 'local',
    GOWORK: 'off',
    GOFLAGS: '-mod=mod -modcacherw',
    GOCACHE: join(scratch, 'cache'),
    GOMODCACHE: join(scratch, 'mod'),
    GOPATH: join(scratch, 'path'),
    CGO_ENABLED: '0',
  };
  const go = (cwd, ...args) =>
    spawnSync('go', args, { cwd, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  try {
    if (go(root, 'version').error?.code === 'ENOENT') {
      assert.ok(!process.env.CI, 'go is not on PATH, and CI runs the Go checks');
      t.skip('go is not on PATH');
      return;
    }
    body(go, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const consumerMain = `package main

import (
\t"bytes"
\t"encoding/json"
\t"os"

\t"github.com/ai-ecoverse/mcpcat/annotations"
)

func main() {
\tfirst := annotations.Bundled()
\tfirst.Keys[0] = ""
\traw := annotations.JSON()
\traw[0] = 0
\tdecoder := json.NewDecoder(bytes.NewReader(annotations.JSON()))
\tdecoder.DisallowUnknownFields()
\tvar strict annotations.Bundle
\tdecodeErr := ""
\tif err := decoder.Decode(&strict); err != nil {
\t\tdecodeErr = err.Error()
\t}
\tout := map[string]any{
\t\t"bundle":    annotations.Bundled(),
\t\t"json":      string(annotations.JSON()),
\t\t"keysFresh": annotations.Bundled().Keys[0] != "",
\t\t"jsonFresh": annotations.JSON()[0] == '{',
\t\t"strict":    strict,
\t\t"decodeErr": decodeErr,
\t}
\tif err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
\t\tos.Exit(1)
\t}
}
`;

describe('the Go module', () => {
  it('commits the annotations bundle that dist/annotations.mjs builds', async () => {
    const stored = committed();
    const built = await bundle();
    if (stored !== built) {
      assert.fail(
        `${file} is stale, it ${changed(stored, built)}: run npm run build and commit it`
      );
    }
  });

  it('carries the fields slicc-cli reads, and no npm version', () => {
    const json = JSON.parse(committed());
    assert.deepEqual(Object.keys(json), [
      'annotationsVersion',
      'bytes',
      'keys',
      'api',
      'editor',
      'accept',
    ]);
    assert.equal(json.annotationsVersion, mod.annotationsVersion);
    assert.equal(json.bytes, mod.ANNOTATION_BYTES);
    assert.deepEqual(json.keys, mod.ANNOTATION_KEYS);
  });

  it('keeps api, editor and accept as sources that parse and run on their own', () => {
    const json = JSON.parse(committed());
    const load = (source) =>
      new Function('ANNOTATION_BYTES', 'ANNOTATION_KEYS', `return (${source});`)(
        json.bytes,
        json.keys
      );
    for (const [field, fn] of [
      ['api', mod.annotationApi],
      ['editor', mod.annotationEditor],
      ['accept', mod.acceptAnnotation],
    ]) {
      assert.doesNotMatch(json[field], /@__PURE__/, field);
      const loaded = load(json[field]);
      assert.equal(typeof loaded, 'function', field);
      assert.equal(loaded.name, fn.name, field);
      assert.equal(loaded.length, fn.length, field);
    }
    const accept = load(json.accept);
    const payload = { id: 'a', kind: 'page', comment: 'c', script: 'x', html: '<b>' };
    assert.deepEqual(accept(payload), { id: 'a', kind: 'page', comment: 'c' });
    assert.equal(accept({ id: 'a', kind: 'page', comment: 'x'.repeat(json.bytes) }), undefined);
  });

  it('declares github.com/ai-ecoverse/mcpcat with no dependencies', () => {
    const gomod = readFileSync(join(root, 'go.mod'), 'utf8');
    assert.match(gomod, /^module github\.com\/ai-ecoverse\/mcpcat\n/);
    assert.match(gomod, /^go \d+\.\d+(\.\d+)?$/m);
    assert.doesNotMatch(gomod, /^\s*(require|replace|tool)\b/m);
  });

  it('stays out of the npm package', () => {
    assert.deepEqual(pkg.files, ['LICENSE', 'README.md', 'dist']);
    const report = JSON.parse(
      execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    );
    const packed = Array.isArray(report) ? report[0] : report[pkg.name];
    const files = packed.files.map((f) => f.path);
    assert.ok(files.includes('dist/annotations.mjs'), files.join(' '));
    const go = files.filter((f) => /\.go$|(^|\/)go\.(mod|sum)$|^annotations\//.test(f));
    assert.deepEqual(go, []);
  });

  it('passes go vet', { timeout: 180_000 }, (t) => {
    withGo(t, (go) => {
      const run = go(root, 'vet', './...');
      assert.equal(run.status, 0, `go vet ./...\n${run.stdout}${run.stderr}`);
    });
  });

  it('serves the committed bundle to a Go module that requires it', { timeout: 180_000 }, (t) => {
    withGo(t, (go, scratch) => {
      const consumer = join(scratch, 'consumer');
      mkdirSync(consumer);
      writeFileSync(
        join(consumer, 'go.mod'),
        `module example.com/consumer\n\ngo 1.26.5\n\nrequire github.com/ai-ecoverse/mcpcat v0.0.0\n\nreplace github.com/ai-ecoverse/mcpcat => ${JSON.stringify(root)}\n`
      );
      writeFileSync(join(consumer, 'main.go'), consumerMain);
      const vet = go(consumer, 'vet', './...');
      assert.equal(vet.status, 0, `go vet ./...\n${vet.stdout}${vet.stderr}`);
      const run = go(consumer, 'run', '.');
      assert.equal(run.status, 0, `go run .\n${run.stdout}${run.stderr}`);
      const out = JSON.parse(run.stdout);
      const text = committed();
      const json = JSON.parse(text);
      assert.deepEqual(out.bundle, json);
      assert.equal(out.json, text);
      assert.equal(out.decodeErr, '');
      assert.deepEqual(out.strict, json);
      assert.equal(out.keysFresh, true, 'Bundled shares Keys between calls');
      assert.equal(out.jsonFresh, true, 'JSON shares its bytes between calls');
      for (const [field, name] of [
        ['api', 'annotationApi'],
        ['editor', 'annotationEditor'],
        ['accept', 'acceptAnnotation'],
      ]) {
        assert.ok(out.bundle[field].startsWith(`function ${name}(`), field);
      }
    });
  });
});
