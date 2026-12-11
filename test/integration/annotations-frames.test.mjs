import './helpers/isolate.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { annotationsHarness, fake, until } from './helpers/annotations.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const sink = join(root, 'test/integration/fixtures/annotation-sink.mjs');
const h = annotationsHarness('annotations-frames');
after(h.cleanup);

const ORIGIN = 'https://main--site--org.aem.page';
const ANNOTATION = {
  id: 'f1',
  kind: 'element',
  url: `${ORIGIN}/`,
  title: 'Home',
  target: { name: 'Hero', selector: 'div.hero', tag: 'div' },
  comment: 'Bigger heading',
  controls: [],
  createdAt: '2026-01-01T00:00:00.000Z',
};

const child = (extra) => ({
  tab: 'TAB1',
  parentFrameId: 'TAB1',
  ancestors: [{ frameId: 'TAB1', loaderId: null, origin: null }],
  ...extra,
});

const frameReady = (frameId, origin, loaderId = `${frameId}-L`) =>
  child({
    event: 'document-ready',
    frameId,
    loaderId,
    origin,
    url: `${origin}/`,
    world: 'isolated',
    early: false,
  });

const frameMessage = (frameId, origin, payload, loaderId = `${frameId}-L`) =>
  child({ event: 'message', frameId, loaderId, origin, payload });

const SINK_ENV = ['LOG', 'EXIT', 'STDERR', 'HANG'].flatMap((k) => [
  '--env',
  `ANNOTATION_SINK_${k}`,
]);

const execArgs = (exit = 0, extra = {}) => ({
  ANNOTATION_SINK_LOG: extra.log,
  ANNOTATION_SINK_EXIT: String(exit),
  ...extra.env,
});

describe('serve --annotations-frame', () => {
  it('needs --annotations', async () => {
    const dir = h.scratch();
    const r = await h.run(['serve', '--annotations-frame', ORIGIN, 'x'], h.env(dir));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--annotations-frame and --annotations-exec need --annotations/);
  });

  for (const bad of ['https://*.aem.page', 'https://x.aem.page/path', 'file:///tmp', 'nope'])
    it(`refuses ${bad} as an origin`, async () => {
      const dir = h.scratch();
      const r = await h.run(
        [
          '--experimental',
          'annotations',
          'serve',
          '--annotations',
          '--annotations-frame',
          bad,
          '--playwright-cli',
          fake,
        ],
        h.env(dir)
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /--annotations-frame takes an origin such as https:\/\/example\.com/);
      assert.deepEqual(h.readLog(dir), []);
    });

  it('needs playwright-cli 1.54.0 for frames', async () => {
    const dir = h.scratch();
    const r = await h.run(
      [
        '--experimental',
        'annotations',
        'serve',
        '--annotations',
        '--tab',
        'TAB1',
        '--annotations-frame',
        ORIGIN,
        '--playwright-cli',
        fake,
      ],
      h.env(dir, { FAKE_ATTACH_VERSION: '1.53.9' })
    );
    assert.equal(r.status, 2);
    assert.match(r.stderr, /needs playwright-cli 1\.54\.0 or newer for eval-attach --frames/);
    assert.deepEqual(h.readLog(dir), []);
  });

  it('attaches both scripts with --frames and gates them to child frames of the origins', async () => {
    const dir = h.scratch();
    const s = await h.serve(
      dir,
      ['--tab', 'TAB1', '--annotations-frame', ORIGIN, '--annotations-frame', 'http://127.0.0.1:9'],
      { FAKE_ATTACH_VERSION: '1.54.0' }
    );
    const attaches = h.readLog(dir).filter((e) => e.command === 'eval-attach');
    assert.equal(attaches.length, 2);
    for (const entry of attaches) {
      assert.deepEqual(
        entry.argv.filter((_, i) => entry.argv[i - 1] === '--frames'),
        [ORIGIN, 'http://127.0.0.1:9']
      );
      assert.ok(!entry.argv.includes('same-origin'));
      const source = readFileSync(entry.file, 'utf8');
      assert.ok(
        source.startsWith(
          `if (window.top !== window && ${JSON.stringify([ORIGIN, 'http://127.0.0.1:9'])}.includes(location.origin)) (`
        ),
        source.slice(0, 200)
      );
    }
    assert.match(
      s.stderr(),
      /attached to frames of https:\/\/main--site--org\.aem\.page, http:\/\/127\.0\.0\.1:9 in tab TAB1/
    );
    await s.stop();
  });

  it('keeps only documents and messages of child frames of the listed origins', async () => {
    const dir = h.scratch();
    const events = [
      frameReady('F1', ORIGIN),
      frameReady('F2', 'https://evil.example'),
      frameMessage('F2', 'https://evil.example', {
        type: 'annotation',
        annotation: { ...ANNOTATION, id: 'evil' },
      }),
      {
        event: 'message',
        tab: 'TAB1',
        frameId: 'F3',
        loaderId: 'X',
        origin: ORIGIN,
        payload: {
          type: 'annotation',
          annotation: { ...ANNOTATION, id: 'orphan' },
        },
      },
      frameMessage('F1', ORIGIN, { type: 'mode', active: true }),
      frameMessage('F1', ORIGIN, {
        type: 'annotation',
        annotation: { ...ANNOTATION, script: '() => alert(1)', html: '<b>x</b>' },
      }),
    ];
    const s = await h.serve(dir, ['--tab', 'TAB1', '--annotations-frame', ORIGIN], {
      FAKE_ATTACH_VERSION: '1.54.0',
      FAKE_ATTACH_MESSAGES: JSON.stringify([
        { type: 'annotation', annotation: { ...ANNOTATION, id: 'top' } },
        { type: 'mode', active: true },
      ]),
      FAKE_ATTACH_EVENTS: JSON.stringify(events),
    });
    const listed = await until(async () => {
      const got = (await s.tool('annotations_list')).json;
      return got.annotations.length ? got : undefined;
    });
    assert.deepEqual(
      listed.annotations.map((a) => [a.id, a.frameId, a.origin, a.tab]),
      [['f1', 'F1', ORIGIN, 'TAB1']]
    );
    assert.equal('script' in listed.annotations[0], false);
    assert.equal('html' in listed.annotations[0], false);
    assert.deepEqual(listed.documents, [
      {
        tab: 'TAB1',
        frameId: 'F1',
        origin: ORIGIN,
        url: `${ORIGIN}/`,
        loaderId: 'F1-L',
        active: true,
      },
    ]);
    assert.equal(listed.mode, true);
    await s.stop();
  });

  it('runs annotation_mode and annotation_request in the frame through the page API attachment', async () => {
    const dir = h.scratch();
    const s = await h.serve(dir, ['--tab', 'TAB1', '--annotations-frame', ORIGIN], {
      FAKE_ATTACH_VERSION: '1.54.0',
      FAKE_ATTACH_EVENTS: JSON.stringify([frameReady('F1', ORIGIN)]),
    });
    await until(async () => (await s.tool('annotations_list')).json.documents.length);
    const mode = await s.tool('annotation_mode', { active: true });
    assert.deepEqual(mode.json, { accepted: true });
    const byFrame = await s.tool('annotation_request', { selector: 'h1', frame: 'F1' });
    assert.deepEqual(byFrame.json, { accepted: true });
    const missing = await s.tool('annotation_request', { selector: 'h1', frame: 'F9' });
    assert.equal(missing.reply.result.isError, true);
    assert.match(missing.text, /no attached frame F9/);
    const top = await s.tool('annotation_mode', { active: true, tab: 'TAB1' });
    assert.equal(top.reply.result.isError, true);
    const evals = h.readLog(dir).filter((e) => e.command === 'eval');
    assert.equal(evals.length, 2);
    const apiSession = h
      .readLog(dir)
      .find((e) => e.command === 'eval-attach' && e.world === 'main').session;
    for (const e of evals) {
      const flag = (name) => e.argv[e.argv.indexOf(name) + 1];
      assert.equal(flag('-s'), apiSession);
      assert.equal(flag('--tab'), 'TAB1');
      assert.equal(flag('--attachment'), 'eval-main');
      assert.equal(flag('--frame'), 'F1');
      assert.equal(flag('--loader'), 'F1-L');
    }
    await s.stop();
  });

  it('reports a frame the guard refuses, once', async () => {
    const dir = h.scratch();
    const refused = child({ event: 'refused', frameId: 'F1', reason: 'guard', origin: null });
    const s = await h.serve(dir, ['--tab', 'TAB1', '--annotations-frame', ORIGIN], {
      FAKE_ATTACH_VERSION: '1.54.0',
      FAKE_ATTACH_MAIN_EVENTS: JSON.stringify([
        { event: 'refused', tab: 'TAB1', frameId: 'TAB1', reason: 'guard' },
        refused,
        refused,
        child({ event: 'refused', frameId: 'F2', reason: 'origin-not-requested', origin: 'x' }),
      ]),
    });
    await until(() => /frame F1 in tab TAB1 was refused/.test(s.stderr()));
    assert.equal(s.stderr().match(/was refused/g)?.length, 1);
    assert.match(s.stderr(), /frame F1 in tab TAB1 was refused \(guard\)/);
    await s.stop();
  });
});

describe('serve --annotations-exec', () => {
  it('needs a command', async () => {
    const dir = h.scratch();
    const r = await h.run(
      [
        '--experimental',
        'annotations',
        'serve',
        '--annotations',
        '--annotations-exec',
        "''",
        '--playwright-cli',
        fake,
      ],
      h.env(dir)
    );
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--annotations-exec needs a command/);
  });

  for (const bad of ["agent 'send", 'agent "send', 'agent \\'])
    it(`refuses ${bad}`, async () => {
      const dir = h.scratch();
      const r = await h.run(
        [
          '--experimental',
          'annotations',
          'serve',
          '--annotations',
          '--annotations-exec',
          bad,
          '--playwright-cli',
          fake,
        ],
        h.env(dir)
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /--annotations-exec has an unclosed quote or a trailing backslash/);
    });

  it('runs the command once per sent batch, without a shell, with the batch on stdin', async () => {
    const dir = h.scratch();
    const log = join(dir, 'sink.jsonl');
    const messages = [
      { type: 'annotation', annotation: ANNOTATION },
      { type: 'annotation', annotation: { ...ANNOTATION, id: 'f2', extra: 'dropped' } },
      { type: 'annotation', annotation: { ...ANNOTATION, id: 'f3' } },
      { type: 'submit', ids: ['f1', 'f2'] },
      { type: 'submit', ids: ['f3'] },
    ];
    const s = await h.serve(
      dir,
      [
        '--tab',
        'TAB1',
        '--annotations-exec',
        `node ${JSON.stringify(sink)} 'a;b' "$HOME" $(id) '|' x\\ y "" "\\d+" "\\"q\\""`,
        ...SINK_ENV,
      ],
      execArgs(0, {
        log,
        env: { FAKE_ATTACH_MESSAGES: JSON.stringify(messages), MCP_REVIEW_TOKEN: 'secret-value' },
      })
    );
    const runs = await until(() => {
      const lines = h.readLines(log);
      return lines.length >= 2 ? lines : undefined;
    });
    assert.equal(runs.length, 2);
    for (const r of runs) {
      assert.deepEqual(r.argv, ['a;b', '$HOME', '$(id)', '|', 'x y', '', '\\d+', '"q"']);
      assert.ok(!r.env.includes('MCP_REVIEW_TOKEN'), 'an unlisted credential is not passed');
      assert.ok(!r.env.includes('FAKE_ATTACH_MESSAGES'));
      assert.ok(r.env.includes('PATH'));
    }
    const batches = runs.map((r) => {
      assert.ok(r.input.endsWith('}\n'));
      assert.equal(r.input.trim().split('\n').length, 1);
      return JSON.parse(r.input);
    });
    for (const [i, b] of batches.entries()) {
      assert.equal(b.name, 'annotations.sent');
      assert.match(b.eventId, /^annotations-[0-9a-f]{24}$/);
      assert.equal(runs[i].id, b.eventId);
      assert.equal(runs[i].name, 'annotations.sent');
      assert.ok(!Number.isNaN(Date.parse(b.timestamp)));
      assert.deepEqual(b.data.documents, [
        { tab: 'TAB1', url: 'http://localhost:4789/', loaderId: 'L1', active: false },
      ]);
    }
    assert.notEqual(batches[0].eventId, batches[1].eventId);
    assert.deepEqual(
      batches.map((b) => b.data.annotations.map((a) => [a.id, a.status, a.tab])),
      [
        [
          ['f1', 'sent', 'TAB1'],
          ['f2', 'sent', 'TAB1'],
        ],
        [['f3', 'sent', 'TAB1']],
      ]
    );
    assert.equal('extra' in batches[0].data.annotations[1], false);
    assert.equal(batches[0].data.annotations[0].comment, 'Bigger heading');
    assert.equal((await s.tool('annotations_list')).json.annotations.length, 0);
    const waited = await s.tool('annotations_wait', { timeout_seconds: 0.2 });
    assert.equal(waited.json.timedOut, true);
    assert.match(s.stderr(), /each sent batch runs --annotations-exec/);
    await s.stop();
  });

  it('keeps a batch the command fails on for annotations_wait and says why', async () => {
    const dir = h.scratch();
    const log = join(dir, 'sink.jsonl');
    const messages = [
      { type: 'annotation', annotation: ANNOTATION },
      { type: 'submit', ids: ['f1'] },
    ];
    const s = await h.serve(
      dir,
      ['--tab', 'TAB1', '--annotations-exec', `node ${sink}`, ...SINK_ENV],
      execArgs(3, {
        log,
        env: {
          FAKE_ATTACH_MESSAGES: JSON.stringify(messages),
          ANNOTATION_SINK_STDERR: 'no webhook review\u001b[31m',
        },
      })
    );
    const waited = await s.tool('annotations_wait', { timeout_seconds: 10 });
    assert.deepEqual(
      waited.json.annotations.map((a) => [a.id, a.status]),
      [['f1', 'sent']]
    );
    assert.equal(h.readLines(log).length, 1);
    assert.match(
      s.stderr(),
      /--annotations-exec: node exited 3 for batch annotations-[0-9a-f]+; it stays for annotations_wait: no webhook review\\x1b\[31m/
    );
    await s.stop();
  });

  it('keeps the batch when the command cannot start or times out', async () => {
    const dir = h.scratch();
    const log = join(dir, 'sink.jsonl');
    const messages = [
      { type: 'annotation', annotation: ANNOTATION },
      { type: 'submit', ids: ['f1'] },
    ];
    const missing = await h.serve(
      dir,
      ['--tab', 'TAB1', '--annotations-exec', join(dir, 'no-such-command')],
      { FAKE_ATTACH_MESSAGES: JSON.stringify(messages) }
    );
    const kept = await missing.tool('annotations_wait', { timeout_seconds: 10 });
    assert.deepEqual(
      kept.json.annotations.map((a) => a.id),
      ['f1']
    );
    assert.match(missing.stderr(), /cannot run .*no-such-command.*stays for annotations_wait/);
    await missing.stop();

    const slow = await h.serve(
      dir,
      ['--tab', 'TAB1', '--call-timeout', '1', '--annotations-exec', `node ${sink}`, ...SINK_ENV],
      execArgs(0, {
        log,
        env: { FAKE_ATTACH_MESSAGES: JSON.stringify(messages), ANNOTATION_SINK_HANG: '1' },
      })
    );
    const late = await slow.tool('annotations_wait', { timeout_seconds: 10 });
    assert.deepEqual(
      late.json.annotations.map((a) => a.id),
      ['f1']
    );
    assert.match(slow.stderr(), /node timed out after 1s for batch annotations-[0-9a-f]+/);
    await slow.stop();
  });

  it('sends frame annotations with their frame and origin, and nothing from the top document', async () => {
    const dir = h.scratch();
    const log = join(dir, 'sink.jsonl');
    const s = await h.serve(
      dir,
      [
        '--tab',
        'TAB1',
        '--annotations-frame',
        ORIGIN,
        '--annotations-exec',
        `node ${sink}`,
        ...SINK_ENV,
      ],
      execArgs(0, {
        log,
        env: {
          FAKE_ATTACH_VERSION: '1.54.0',
          FAKE_ATTACH_MESSAGES: JSON.stringify([
            { type: 'annotation', annotation: { ...ANNOTATION, id: 'top' } },
            { type: 'submit', ids: ['top'] },
          ]),
          FAKE_ATTACH_EVENTS: JSON.stringify([
            frameReady('F1', ORIGIN),
            frameMessage('F1', ORIGIN, { type: 'annotation', annotation: ANNOTATION }),
            frameMessage('F1', ORIGIN, { type: 'submit', ids: ['f1', 'top'] }),
          ]),
        },
      })
    );
    const runs = await until(() => {
      const lines = h.readLines(log);
      return lines.length ? lines : undefined;
    });
    assert.equal(runs.length, 1);
    const batch = JSON.parse(runs[0].input);
    assert.deepEqual(
      batch.data.annotations.map((a) => [a.id, a.frameId, a.origin]),
      [['f1', 'F1', ORIGIN]]
    );
    assert.deepEqual(
      batch.data.documents.map((d) => [d.frameId, d.origin, d.url]),
      [['F1', ORIGIN, `${ORIGIN}/`]]
    );
    assert.doesNotMatch(runs[0].input, /localhost:4789/);
    await s.stop();
  });
});
