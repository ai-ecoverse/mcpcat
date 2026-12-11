import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpcatArgs } from './bin.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
export const fake = join(root, 'test/integration/fixtures/fake-eval-attach.sh');

export function annotationsHarness(name) {
  const home = join(tmpdir(), `mcpcat-${name}-${process.pid}-${Date.now()}`);
  mkdirSync(home, { recursive: true });
  const children = [];
  let n = 0;

  const cleanup = () => {
    for (const c of children) {
      try {
        c.kill('SIGKILL');
      } catch {}
    }
    rmSync(home, { recursive: true, force: true });
  };

  const scratch = () => {
    const dir = join(home, `case-${++n}`);
    mkdirSync(join(dir, 'tmp'), { recursive: true });
    return dir;
  };

  const env = (dir, extra = {}) => ({
    ...process.env,
    NODE_NO_WARNINGS: '1',
    HOME: home,
    TMPDIR: join(dir, 'tmp'),
    FAKE_ATTACH_LOG: join(dir, 'log.jsonl'),
    ...extra,
  });

  const readLines = (file) =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  const readLog = (dir) => readLines(join(dir, 'log.jsonl'));

  const run = (args, environment) => {
    const { cmd, args: cmdArgs } = mcpcatArgs(args);
    return new Promise((resolve) => {
      const child = execFile(
        cmd,
        cmdArgs,
        { encoding: 'utf8', timeout: 20_000, env: environment },
        (err, stdout, stderr) => resolve({ status: err ? (err.code ?? 1) : 0, stdout, stderr })
      );
      child.stdin.end();
    });
  };

  const serve = async (dir, extra = [], environment = {}) => {
    const { cmd, args } = mcpcatArgs([
      '--experimental',
      'annotations',
      'serve',
      '--annotations',
      '--http',
      '0',
      '--no-auth',
      '--playwright-cli',
      fake,
      ...extra,
    ]);
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env(dir, environment),
    });
    children.push(child);
    let stderr = '';
    const port = await new Promise((resolve, reject) => {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        const match = stderr.match(/listening on http:\/\/[^:]+:(\d+)\/mcp/);
        if (match) resolve(Number(match[1]));
      });
      child.on('exit', (code) => reject(new Error(`serve exited ${code}: ${stderr}`)));
    });
    let id = 0;
    const call = async (method, params) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      const text = await res.text();
      const line = text.startsWith('{')
        ? text
        : text
            .split('\n')
            .find((l) => l.startsWith('data: '))
            ?.slice(6);
      return JSON.parse(line);
    };
    const tool = async (toolName, toolArgs = {}) => {
      const reply = await call('tools/call', { name: toolName, arguments: toolArgs });
      const text = reply.result?.content?.[0]?.text ?? '';
      const body = text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n'));
      return { reply, text, json: body.startsWith('{') ? JSON.parse(body) : undefined };
    };
    const stop = () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve(child.exitCode);
        child.on('exit', (code, signal) => resolve(code ?? signal));
        child.kill('SIGTERM');
      });
    return { child, port, call, tool, stop, stderr: () => stderr };
  };

  return { home, cleanup, scratch, env, readLog, readLines, run, serve };
}

export async function until(check, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
}
