import './helpers/isolate.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from './helpers/kernel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

async function install(kernel, dir, commands, file, data) {
  await kernel.writeFile(`/node_modules/@ai-ecoverse/${dir}/${file}`, data);
  await kernel.writeFile(
    `/node_modules/@ai-ecoverse/${dir}/package.json`,
    JSON.stringify({
      name: `@ai-ecoverse/${dir}`,
      version: pkg.version,
      type: 'module',
      slicc: { commands },
    })
  );
}

const rpc = (method, params, id) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

describe('kernel: serve --annotations', () => {
  let kernel;

  before(async () => {
    kernel = await createNodeKernel({});
    await install(
      kernel,
      'mcpcat',
      { mcpcat: { abi: 'js', module: 'dist/kernel/mcpcat.mjs' } },
      'dist/kernel/mcpcat.mjs',
      readFileSync(join(root, 'dist/kernel/mcpcat.mjs'))
    );
    await install(
      kernel,
      'mcpcat-test-attach',
      { 'kernel-attach': { abi: 'js', module: 'dist/attach.mjs' } },
      'dist/attach.mjs',
      readFileSync(join(root, 'test/integration/fixtures/kernel-fake-eval-attach.mjs'))
    );
    await install(
      kernel,
      'mcpcat-test-sink',
      { 'annotation-sink': { abi: 'js', module: 'dist/sink.mjs' } },
      'dist/sink.mjs',
      readFileSync(join(root, 'test/integration/fixtures/kernel-annotation-sink.mjs'))
    );
  });

  after(() => {
    kernel?.terminate();
  });

  it('writes both page scripts to the VFS, attaches them and serves the saved annotation', async () => {
    const r = await kernel.run(
      [
        'mcpcat',
        '--experimental',
        'annotations',
        'serve',
        '--annotations',
        '--tab',
        'TAB1',
        '--playwright-cli',
        'kernel-attach',
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: `${rpc('tools/call', { name: 'annotations_list', arguments: {} }, 1)}\n`,
      }
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /document\.oai\.annotation attached to tab TAB1/);
    const reply = JSON.parse(r.stdout.trim().split('\n')[0]);
    const text = reply.result.content[0].text;
    const body = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n')));
    assert.equal(body.annotations.length, 1);
    assert.match(body.annotations[0].comment, /^bytes \d{4,}$/);
    assert.deepEqual(body.documents, [
      { tab: 'TAB1', url: 'https://shop.example.com/', loaderId: 'L1', active: false },
    ]);
  });
  for (const found of ['1.51.0', '1.51.9', 'unknown']) {
    it(`refuses playwright-cli ${found} in the kernel before attaching`, async () => {
      const r = await kernel.run(
        [
          'mcpcat',
          '--experimental',
          'annotations',
          'serve',
          '--annotations',
          '--tab',
          'TAB1',
          '--playwright-cli',
          'kernel-attach',
        ],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: { FAKE_ATTACH_VERSION: found },
          stdin: '',
        }
      );
      assert.equal(r.status, 2, r.stderr);
      assert.ok(r.stderr.includes(`found ${found}`), r.stderr);
      assert.match(r.stderr, /needs playwright-cli 1\.52\.0.*playwright-cli update/);
      assert.equal(r.stdout, '');
    });
  }

  it('passes --frames for --annotations-frame and runs --annotations-exec per sent batch', async () => {
    const r = await kernel.run(
      [
        'mcpcat',
        '--experimental',
        'annotations',
        'serve',
        '--annotations',
        '--tab',
        'TAB1',
        '--annotations-frame',
        'https://shop.example.com',
        '--annotations-exec',
        "annotation-sink 'a b' --lick=webhook",
        '--playwright-cli',
        'kernel-attach',
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { FAKE_ATTACH_VERSION: '1.54.0', FAKE_ATTACH_ARGV: '1' },
        stdin: '',
      }
    );
    assert.equal(r.status, 0, r.stderr);
    for (const world of ['main', 'isolated']) {
      const argv = JSON.parse(
        new TextDecoder().decode(await kernel.readFile(`/tmp/attach-${world}.json`))
      );
      assert.equal(argv[argv.indexOf('--frames') + 1], 'https://shop.example.com');
    }
    const plain = await kernel.run(
      [
        'mcpcat',
        '--experimental',
        'annotations',
        'serve',
        '--annotations',
        '--tab',
        'TAB1',
        '--annotations-exec',
        "annotation-sink 'a b' --lick=webhook",
        '--playwright-cli',
        'kernel-attach',
      ],
      { stdout: 'pipe', stderr: 'pipe', env: { FAKE_ATTACH_SUBMIT: '1' }, stdin: '' }
    );
    assert.equal(plain.status, 0, plain.stderr);
    const sink = JSON.parse(
      new TextDecoder().decode(await kernel.readFile('/tmp/annotation-sink.json'))
    );
    assert.deepEqual(sink.argv, ['a b', '--lick=webhook']);
    const batch = JSON.parse(sink.input);
    assert.equal(batch.eventId, sink.id);
    assert.equal(batch.name, 'annotations.sent');
    assert.deepEqual(
      batch.data.annotations.map((a) => [a.id, a.status]),
      [['k1', 'sent']]
    );
  });
});
