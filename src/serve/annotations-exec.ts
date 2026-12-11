import type { Platform, SpawnResult } from '../platform/types.ts';
import { sanitizeJson, sanitizeTerminal } from '../render/sanitize.ts';

export const BATCH_EVENT = 'annotations.sent';
const ERROR_TAIL = 2000;

export interface BatchRunnerOptions {
  argv: string[];
  timeoutMs: number;
  label: string;
  report(line: string): Promise<void> | void;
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
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(platform.env))
      if (value !== undefined) env[key] = value;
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
