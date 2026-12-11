import type { Platform, SpawnResult } from '../platform/types.ts';
import { sanitizeJson, sanitizeTerminal } from '../render/sanitize.ts';

export const BATCH_EVENT = 'annotations.sent';
const ERROR_TAIL = 2000;

export interface BatchRunnerOptions {
  argv: string[];
  env: Record<string, string>;
  timeoutMs: number;
  label: string;
  report(line: string): Promise<void> | void;
}

const DOUBLE_ESCAPES = new Set(['$', '`', '"', '\\', '\n']);
const BLANK = new Set([' ', '\t', '\n']);

interface Split {
  words: string[];
  word: string;
  started: boolean;
  quote?: "'" | '"';
}

function quoted(state: Split, input: string, i: number): number {
  const c = input[i]!;
  if (c === state.quote) state.quote = undefined;
  else if (state.quote === '"' && c === '\\' && DOUBLE_ESCAPES.has(input[i + 1] ?? ''))
    state.word += input[++i];
  else state.word += c;
  return i;
}

function bare(state: Split, input: string, i: number): number | undefined {
  const c = input[i]!;
  if (BLANK.has(c)) {
    if (state.started) state.words.push(state.word);
    state.word = '';
    state.started = false;
    return i;
  }
  state.started = true;
  if (c === "'" || c === '"') state.quote = c;
  else if (c !== '\\') state.word += c;
  else if (i + 1 >= input.length) return undefined;
  else state.word += input[++i];
  return i;
}

export function splitCommand(input: string): string[] | undefined {
  const state: Split = { words: [], word: '', started: false };
  for (let i = 0; i < input.length; i++) {
    const next = state.quote ? quoted(state, input, i) : bare(state, input, i);
    if (next === undefined) return undefined;
    i = next;
  }
  if (state.quote) return undefined;
  if (state.started) state.words.push(state.word);
  return state.words;
}

export interface Batch {
  eventId: string;
  data: Record<string, unknown>;
}

export function batchLine(batch: Batch, now = new Date()): string {
  return `${sanitizeJson(
    JSON.stringify({
      eventId: batch.eventId,
      name: BATCH_EVENT,
      timestamp: now.toISOString(),
      data: batch.data,
    })
  )}\n`;
}

async function collect(stream: ReadableStream<Uint8Array>, keep: { text: string }): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      keep.text = (keep.text + decoder.decode(value, { stream: true })).slice(-ERROR_TAIL);
    }
  } catch {
  } finally {
    reader.releaseLock();
  }
}

export function createBatchRunner(platform: Platform, options: BatchRunnerOptions) {
  let queue: Promise<unknown> = Promise.resolve();
  let active: SpawnResult | undefined;
  let stopped = false;
  const report = async (line: string) => {
    try {
      await options.report(`${sanitizeTerminal(`${options.label}: ${line}`)}\n`);
    } catch {}
  };

  const spawnFor = async (batch: Batch): Promise<SpawnResult | string> => {
    const env: Record<string, string> = { ...options.env };
    env.MCPCAT_EVENT_ID = batch.eventId;
    env.MCPCAT_EVENT_NAME = BATCH_EVENT;
    try {
      return await platform.spawn({ argv: options.argv, env, cwd: platform.cwd });
    } catch (err) {
      return `cannot run ${options.argv[0]}: ${(err as Error).message}`;
    }
  };

  const run = async (batch: Batch): Promise<boolean> => {
    if (stopped) return false;
    const proc = await spawnFor(batch);
    if (typeof proc === 'string') {
      await report(`${proc}; batch ${batch.eventId} stays for annotations_wait`);
      return false;
    }
    active = proc;
    const errors = { text: '' };
    const feed = (async () => {
      const writer = proc.stdin.getWriter();
      try {
        await writer.write(new TextEncoder().encode(batchLine(batch)));
        await writer.close();
      } catch {}
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), options.timeoutMs);
    });
    const work = Promise.all([
      feed,
      collect(proc.stdout, { text: '' }),
      collect(proc.stderr, errors),
      proc.wait(),
    ]).then(([, , , status]) => status);
    const outcome = await Promise.race([work, timeout]);
    clearTimeout(timer);
    active = undefined;
    if (outcome === 'timeout') {
      try {
        await proc.kill('SIGKILL');
      } catch {}
      await report(
        `${options.argv[0]} timed out after ${Math.round(options.timeoutMs / 1000)}s for batch ${batch.eventId}; it stays for annotations_wait`
      );
      return false;
    }
    if (outcome.status === 0) return true;
    const how = outcome.signal ? `was killed by ${outcome.signal}` : `exited ${outcome.status}`;
    const tail = errors.text.trim();
    await report(
      `${options.argv[0]} ${how} for batch ${batch.eventId}; it stays for annotations_wait${tail ? `: ${tail}` : ''}`
    );
    return false;
  };

  return {
    deliver(batch: Batch): Promise<boolean> {
      const next = queue.then(() => run(batch));
      queue = next.catch(() => false);
      return next;
    },
    async stop(graceMs: number): Promise<void> {
      stopped = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = await Promise.race([
        queue.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), graceMs);
        }),
      ]);
      clearTimeout(timer);
      if (!idle && active) {
        try {
          await active.kill('SIGKILL');
        } catch {}
      }
    },
  };
}
