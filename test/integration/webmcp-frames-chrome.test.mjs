import './helpers/isolate.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launch, serve } from '@ai-ecoverse/slicc-shared-web/harness';
import { mcpcatArgs } from './helpers/bin.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = mkdtempSync(join(tmpdir(), 'mcpcat-frames-chrome-'));
const release = 'https://github.com/ai-ecoverse/slicc-cdp/releases/download/v1.54.0';
const pinned = {
  'darwin-arm64': [
    'playwright-cli-darwin-arm64',
    '426813efc602232ec4a48b087bee334ae47d4675d2a90141e2b255a2b0e3624a',
  ],
  'darwin-x64': [
    'playwright-cli-darwin-amd64',
    'fd582d7508f9611a4a011ed23c7506f5063a30bb8c8c023927e1f8a96b5bb9bb',
  ],
  'linux-arm64': [
    'playwright-cli-linux-arm64',
    'ff95ef508f5b34ab2ba27a0d2382797a17043d67225f06ecdfc65893578a1025',
  ],
  'linux-x64': [
    'playwright-cli-linux-amd64',
    '76eadf144b1d564be8fa48bc5b04eb4ef43d8562010f609d0789d0fd13450685',
  ],
  'win32-arm64': [
    'playwright-cli-windows-arm64.exe',
    '6a23fe9cc70463aff12dce064abf1b611a2f9ab8a20eee9fdd566a5b67754bc6',
  ],
  'win32-x64': [
    'playwright-cli-windows-amd64.exe',
    '184df44499c8c50f9a7946dfa91220ce220b613e4803317b82c092b646d37e1c',
  ],
};
let chrome;
let second;
let cli = 'playwright-cli';
let endpoint;

async function download(url) {
  const deadline = Date.now() + 60000;
  const failures = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(left) });
      if (response.status === 200) return Buffer.from(await response.arrayBuffer());
      await response.body?.cancel().catch(() => {});
      failures.push(`HTTP ${response.status}`);
    } catch (error) {
      failures.push(String(error.cause?.message ?? error.message));
    }
  }
  assert.fail(
    `downloading ${url} failed after ${failures.length} attempts: ${failures.join('; ')}`
  );
}

async function setup() {
  try {
    assert.match(
      execFileSync(cli, ['--version'], { encoding: 'utf8' }),
      /playwright-cli 1\.(?:5[4-9]|[6-9]\d)\./
    );
  } catch {
    const platform = `${process.platform}-${process.arch}`;
    assert.ok(pinned[platform], `no pinned playwright-cli 1.54.0 for ${platform}`);
    const [asset, sha256] = pinned[platform];
    const bytes = await download(`${release}/${asset}`);
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      sha256,
      `${asset} does not match its pinned sha256`
    );
    cli = join(scratch, asset);
    writeFileSync(cli, bytes);
    chmodSync(cli, 0o700);
  }
  const roots = [['/', join(root, 'test/integration/fixtures/webmcp-page')]];
  second = await serve({ roots });
  chrome = await launch({
    roots,
    coverage: [],
    extension: false,
    args: ['--enable-blink-features=WebMCP'],
  });
  const [port, path] = readFileSync(join(chrome.profile, 'DevToolsActivePort'), 'utf8')
    .trim()
    .split('\n');
  endpoint = `ws://127.0.0.1:${port}${path}`;
}

before(setup, { timeout: 120000 });

after(async () => {
  await chrome?.close();
  await second?.close();
  rmSync(scratch, { recursive: true, force: true });
});

it('warms up the first Chrome page before the frame test', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => document.title === 'ready');
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await page.press('a');
    if (await page.evaluate(() => document.querySelector('input').value.length > 0)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('keyboard input never reached the warm-up page');
});

it('lists and calls requested child tools and excludes unrequested and policy-denied tools', {
  timeout: 60000,
}, async (t) => {
  const page = await chrome.page(t);
  const path = `/cross.html?other=${encodeURIComponent(second.url)}`;
  await page.goto(path);
  await page.until(() => document.title === 'ready');
  const requested = new URL(second.url);
  const { targetInfos } = await chrome.cdp.send('Target.getTargets');
  const tab = targetInfos.find((target) => target.url === new URL(path, chrome.url).href).targetId;
  const bin = mcpcatArgs([
    'serve',
    '--webmcp',
    '--webmcp-polyfill',
    'off',
    '--webmcp-from-origin',
    requested.origin,
    '--tab',
    tab,
    '--cdp',
    endpoint,
    '--playwright-cli',
    cli,
    '--call-timeout',
    '10',
  ]);
  const child = spawn(bin.cmd, bin.args, { env: { ...process.env, TMPDIR: scratch } });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let buffer = '';
  const replies = [];
  let wake;
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      replies.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
    }
    wake?.();
  });
  const rpc = async (id, method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    while (!replies.some((reply) => reply.id === id))
      await new Promise((resolve) => {
        wake = resolve;
      });
    return replies.find((reply) => reply.id === id);
  };
  await rpc(0, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'chrome-test' },
  });
  let listedReply;
  const until = Date.now() + 20000;
  let id = 10;
  do {
    listedReply = await rpc(++id, 'tools/list');
  } while (!listedReply.result?.tools?.length && Date.now() < until);
  listedReply.id = 1;
  await rpc(2, 'tools/call', {
    name: 'requested_tool',
    arguments: { value: 'private child input' },
  });
  child.stdin.end();
  assert.equal(await new Promise((resolve) => child.once('close', resolve)), 0, stderr);
  const listed = replies.find((reply) => reply.id === 1);
  assert.deepEqual(
    listed.result.tools.map((tool) => tool.name),
    ['requested_tool'],
    stderr
  );
  assert.equal(listed.result.tools[0].annotations.late, true);
  const called = replies.find((reply) => reply.id === 2);
  assert.equal(called.result.isError, false, JSON.stringify(called));
  assert.match(called.result.content[0].text, /^<<untrusted-page-content/);
  assert.ok(called.result.content[0].text.includes('private child input'));
  assert.ok(called.result.content[0].text.includes(requested.origin));
});
