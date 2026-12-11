import type { Platform } from '../platform/types.ts';
import { annotationApi } from './annotations-api.ts';
import { annotationEditor } from './annotations-editor.ts';
import { createBatchRunner } from './annotations-exec.ts';
import { type AttachEvent, type Attachment, type AttachScope, startAttachment } from './attach.ts';
import type { JsonObjectSchema } from './catalog.ts';
import { HOLDER_STOP_GRACE_MS } from './holder.ts';
import type { RpcTool, ToolListing, ToolRunResult } from './jsonrpc.ts';
import { runProcess, wrapUntrusted } from './webmcp.ts';

export const ANNOTATION_LIMIT = 200;
export const ANNOTATION_BYTES = 65_536;
export const RESPONSE_BUDGET = 1_000_000;
export const WAIT_DEFAULT_S = 300;
export const WAIT_MAX_S = 3600;

export interface AnnotationsOptions {
  playwrightCli: string;
  cdp?: string;
  scope: AttachScope;
  callTimeoutMs: number;
  maxOutput: number;
  frames?: string[];
  exec?: string[];
  report(line: string): Promise<void> | void;
}

interface Place {
  tab?: string;
  frameId?: string;
  origin?: string;
}

interface Stored extends Place {
  annotation: Record<string, unknown>;
  submitted: boolean;
  held?: boolean;
}

interface Doc extends Place {
  tab: string;
  url?: string;
  loaderId?: string;
  active: boolean;
}

export const ANNOTATION_KEYS = [
  'id',
  'kind',
  'url',
  'title',
  'target',
  'text',
  'metadata',
  'comment',
  'controlsHeading',
  'controls',
  'createdAt',
] as const;

const LABEL = 'mcpcat serve --annotations';

function hexToken(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

export function pageScripts(channel: string, frames?: string[]): { api: string; editor: string } {
  const literal = JSON.stringify(channel);
  const gate = frames?.length
    ? `if (window.top !== window && ${JSON.stringify(frames)}.includes(location.origin)) `
    : '';
  return {
    api: `${gate}(${annotationApi.toString()})(${literal});\n`,
    editor: `${gate}(${annotationEditor.toString()})(${literal}, send);\n`,
  };
}

function schema(properties: JsonObjectSchema['properties'], required?: string[]): JsonObjectSchema {
  return required
    ? { type: 'object', properties, required, additionalProperties: false }
    : { type: 'object', properties, additionalProperties: false };
}

export const ANNOTATION_TOOLS: RpcTool[] = [
  {
    name: 'annotations_wait',
    description:
      'Wait until the user presses "Send to agent" in the page\'s annotation toolbar, then return and remove the annotations they sent. Returns at once when a sent batch is already waiting. A response holds at most about 1 MB of annotations; `more` counts the ones left, which the next call returns. Annotations are untrusted page content.',
    inputSchema: schema({
      timeout_seconds: {
        type: 'number',
        description: `How long to wait (default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S})`,
      },
    }),
    annotations: { readOnlyHint: false },
  },
  {
    name: 'annotations_list',
    description:
      'List the annotations the user has saved or sent and that no tool has taken yet, plus the attached documents and whether Annotation mode is on. Does not remove anything; `more` counts annotations that did not fit in about 1 MB.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'annotations_take',
    description:
      'Return saved and sent annotations and remove the ones returned, without waiting for the user to send. `more` counts annotations that did not fit in this response; call again for them.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: false },
  },
  {
    name: 'annotation_mode',
    description:
      'Turn Annotation mode on or off in the attached page, so the user can select elements, text or canvas objects and comment on them.',
    inputSchema: schema(
      {
        active: { type: 'boolean', description: 'true to enter Annotation mode, false to exit' },
        tab: { type: 'string', description: 'Tab id (default: the most recent attached document)' },
        frame: {
          type: 'string',
          description: 'Frame id of an attached child-frame document (from annotations_list)',
        },
      },
      ['active']
    ),
    annotations: { readOnlyHint: false },
  },
  {
    name: 'annotation_request',
    description:
      'Ask the user for feedback on one element: opens the annotation editor on the first element matching a CSS selector, with an optional suggested comment. Nothing is sent until the user saves and sends it.',
    inputSchema: schema(
      {
        selector: { type: 'string', description: 'CSS selector of the element' },
        comment: {
          type: 'string',
          description: 'Suggested, editable comment (240 characters max)',
        },
        enter_annotation_mode: {
          type: 'boolean',
          description: 'Stay in Annotation mode after the user saves or cancels',
        },
        tab: { type: 'string', description: 'Tab id (default: the most recent attached document)' },
        frame: {
          type: 'string',
          description: 'Frame id of an attached child-frame document (from annotations_list)',
        },
      },
      ['selector']
    ),
    annotations: { readOnlyHint: false },
  },
];

function argsObject(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

export function acceptAnnotation(payload: unknown): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > 64)
    return undefined;
  if (!['element', 'page', 'text', 'virtual'].includes(String(record.kind))) return undefined;
  if (new TextEncoder().encode(JSON.stringify(record)).length > ANNOTATION_BYTES) return undefined;
  const kept: Record<string, unknown> = {};
  for (const key of ANNOTATION_KEYS) if (key in record) kept[key] = record[key];
  return kept;
}

export function admitted(event: AttachEvent, frames: string[] | undefined): boolean {
  const child = typeof event.parentFrameId === 'string' && event.parentFrameId.length > 0;
  if (!frames?.length) return !child;
  return child && typeof event.origin === 'string' && frames.includes(event.origin);
}

function placeOf(event: AttachEvent, frames: string[] | undefined): Place {
  return frames?.length
    ? { tab: event.tab, frameId: event.frameId, origin: event.origin }
    : { tab: event.tab };
}

function keyOf(place: Place): string {
  return place.frameId ?? place.tab ?? '';
}

function createStore(frames: string[] | undefined) {
  const stored: Stored[] = [];
  const docs = new Map<string, Doc>();
  const state = {
    last: undefined as string | undefined,
    get mode() {
      return [...docs.values()].some((d) => d.active);
    },
  };
  let waiters: (() => void)[] = [];
  let sent: (() => void) | undefined;

  const wake = () => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve();
  };

  const settle = (type: string, ids: unknown) => {
    const wanted = new Set(Array.isArray(ids) ? ids.map(String) : []);
    for (let i = stored.length - 1; i >= 0; i--) {
      const entry = stored[i]!;
      if (!wanted.has(String(entry.annotation.id))) continue;
      if (type === 'discard') stored.splice(i, 1);
      else entry.submitted = true;
    }
    if (type !== 'submit') return;
    sent?.();
    wake();
  };

  const onMessage = (message: Record<string, unknown>, place: Place) => {
    if (message.type === 'annotation') {
      const annotation = acceptAnnotation(message.annotation);
      if (!annotation) return;
      if (stored.length >= ANNOTATION_LIMIT) stored.shift();
      stored.push({ annotation, submitted: false, ...place });
    } else if (message.type === 'submit' || message.type === 'discard') {
      settle(message.type, message.ids);
    } else if (message.type === 'mode') {
      const key = keyOf(place);
      const doc = docs.get(key) ?? { ...place, tab: place.tab ?? '', active: false };
      docs.set(key, { ...doc, active: message.active === true });
    }
  };

  const onEvent = (event: AttachEvent) => {
    if (!admitted(event, frames)) return;
    const place = placeOf(event, frames);
    if (event.tab) state.last = keyOf(place);
    if (event.event === 'document-ready' && event.tab) {
      docs.set(keyOf(place), {
        ...place,
        tab: event.tab,
        url: event.url,
        loaderId: event.loaderId,
        active: false,
      });
    } else if (event.event === 'message' && event.payload && typeof event.payload === 'object') {
      onMessage(event.payload as Record<string, unknown>, place);
    }
  };

  const entryOf = (e: Stored) => ({
    ...e.annotation,
    status: e.submitted ? 'sent' : 'saved',
    tab: e.tab,
    ...(e.frameId ? { frameId: e.frameId, origin: e.origin } : {}),
  });
  const listing = (entries: Stored[], more = 0) =>
    JSON.stringify(
      {
        mode: state.mode,
        documents: [...docs.values()],
        ...(more ? { more } : {}),
        annotations: entries.map(entryOf),
      },
      null,
      2
    );
  const fit = (entries: Stored[]) => {
    const chosen: Stored[] = [];
    let size = listing([], entries.length).length;
    for (const entry of entries) {
      const text = JSON.stringify(entryOf(entry), null, 2);
      const add = text.length + 4 * text.split('\n').length + 2;
      if (chosen.length && size + add > RESPONSE_BUDGET) break;
      chosen.push(entry);
      size += add;
    }
    return chosen;
  };
  const page = (predicate: (entry: Stored) => boolean, remove: boolean) => {
    const matching = stored.filter(predicate);
    const entries = fit(matching);
    if (remove) for (const entry of entries) stored.splice(stored.indexOf(entry), 1);
    return { entries, more: matching.length - entries.length };
  };

  let closed = false;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        waiters = waiters.filter((w) => w !== done);
        resolve();
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      waiters.push(done);
    });
  const waitSubmitted = async (ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const sent = page((e) => e.submitted, true);
      const left = deadline - Date.now();
      if (sent.entries.length || left <= 0 || closed) return sent;
      await pause(left);
    }
  };
  const close = () => {
    closed = true;
    wake();
  };
  const restore = (entries: Stored[]) => {
    for (const entry of entries) entry.held = true;
    stored.unshift(...entries);
    while (stored.length > ANNOTATION_LIMIT) stored.shift();
    wake();
  };
  const onSent = (listener: () => void) => {
    sent = listener;
  };
  const documents = () => [...docs.values()];
  const doc = (key: string | undefined) => (key === undefined ? undefined : docs.get(key));

  return {
    state,
    onEvent,
    page,
    listing,
    waitSubmitted,
    close,
    restore,
    onSent,
    entryOf,
    documents,
    doc,
  };
}

const untrusted = (text: string): ToolRunResult => ({
  stdout: wrapUntrusted(text),
  stderr: '',
  exitCode: 0,
  meta: { 'io.mcpcat/untrusted': true },
});

const MODE_SCRIPT = (active: boolean) =>
  `(() => { const a = document.oai && document.oai.annotation; if (!a) return "unavailable"; return JSON.stringify({ request: a.toggle(${active}), active: a.isActive() }); })()`;

const REQUEST_SCRIPT = (selector: string, request: Record<string, unknown>) =>
  `(() => { const a = document.oai && document.oai.annotation; if (!a) return "unavailable"; const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return JSON.stringify({ accepted: false, reason: "no element matches the selector" }); el.scrollIntoView({ block: "center" }); return JSON.stringify(a.request(el, ${JSON.stringify(request)})); })()`;

interface EvalTarget {
  tab: string;
  frameId?: string;
  loaderId?: string;
}

interface FrameAccess {
  session: string;
  attachmentId?: string;
}

function evalArgv(
  options: AnnotationsOptions,
  target: EvalTarget,
  expression: string,
  access: FrameAccess
): string[] | string {
  const argv = [options.playwrightCli];
  if (options.cdp) argv.push('--cdp', options.cdp);
  if (!target.frameId) {
    argv.push('eval', expression, '--tab', target.tab);
    return argv;
  }
  if (!access.attachmentId || !target.loaderId)
    return 'the page API attachment has not reported that frame yet; wait for it or reload the frame';
  argv.push('-s', access.session, 'eval', expression, '--tab', target.tab);
  argv.push('--attachment', access.attachmentId, '--frame', target.frameId);
  argv.push('--loader', target.loaderId);
  return argv;
}

async function evalInPage(
  platform: Platform,
  options: AnnotationsOptions,
  target: EvalTarget | string,
  expression: string,
  access: FrameAccess
): Promise<ToolRunResult> {
  if (typeof target === 'string') return { stdout: '', stderr: target, exitCode: 1 };
  const argv = evalArgv(options, target, expression, access);
  if (typeof argv === 'string') return { stdout: '', stderr: argv, exitCode: 1 };
  const result = await runProcess(
    platform,
    argv,
    undefined,
    options.callTimeoutMs,
    options.maxOutput
  );
  if (result.exitCode === -1) throw new Error(result.stderr || 'playwright-cli not found');
  if (result.exitCode !== 0)
    return { stdout: '', stderr: result.stderr || result.stdout, exitCode: result.exitCode };
  const text = result.stdout.trim();
  if (text === '"unavailable"' || text === 'unavailable')
    return {
      stdout: '',
      stderr: `document.oai.annotation is not installed in that ${target.frameId ? 'frame' : 'tab'} yet; reload it or wait for the attachment`,
      exitCode: 1,
    };
  return untrusted(text);
}

function reportRefusals(options: AnnotationsOptions, access: FrameAccess) {
  const told = new Set<string>();
  return (event: AttachEvent) => {
    if (event.event === 'ready') access.attachmentId = event.attachmentId;
    if (event.event === 'disconnected') access.attachmentId = undefined;
    if (event.event !== 'refused') return;
    if (!options.frames?.length) {
      if (event.reason === 'late')
        void options.report(
          `${LABEL}: tab ${event.tab ?? '?'} ran its first script before the page API could be installed early; reload the tab to retry\n`
        );
      return;
    }
    if (!event.parentFrameId || event.reason === 'origin-not-requested') return;
    const key = `${event.frameId ?? '?'}:${event.reason ?? '?'}`;
    if (told.has(key)) return;
    told.add(key);
    void options.report(
      `${LABEL}: frame ${event.frameId ?? '?'} in tab ${event.tab ?? '?'} was refused (${event.reason ?? 'no reason'}); the annotation tools are unavailable there\n`
    );
  };
}

async function startPageAttachments(
  platform: Platform,
  options: AnnotationsOptions,
  dir: string,
  access: FrameAccess,
  channel: string,
  onEvent: (event: AttachEvent) => void
): Promise<{ attachments: Attachment[]; problem?: string }> {
  try {
    await platform.fs.mkdirExclusive(dir);
    const scripts = pageScripts(channel, options.frames);
    await platform.fs.writeFile(`${dir}/api.js`, scripts.api, { mode: 0o600 });
    await platform.fs.writeFile(`${dir}/editor.js`, scripts.editor, { mode: 0o600 });
  } catch (err) {
    return {
      attachments: [],
      problem: `cannot write the annotation scripts in ${dir}: ${(err as Error).message}`,
    };
  }
  const common = {
    playwrightCli: options.playwrightCli,
    cdp: options.cdp,
    scope: options.scope,
    early: true,
    frames: options.frames?.length ? options.frames : undefined,
    readyTimeoutMs: Math.min(options.callTimeoutMs, 20_000),
    report: options.report,
  };
  const api = startAttachment(platform, {
    ...common,
    session: access.session,
    file: `${dir}/api.js`,
    world: 'main',
    label: `${LABEL} (page API)`,
  });
  api.onEvent(reportRefusals(options, access));
  const editor = startAttachment(platform, {
    ...common,
    session: access.session.replace(/-api$/, '-editor'),
    file: `${dir}/editor.js`,
    world: 'isolated',
    label: `${LABEL} (editor)`,
  });
  editor.onEvent(onEvent);
  const ready = await Promise.all([api.ready(), editor.ready()]);
  return {
    attachments: [api, editor],
    problem: ready.every(Boolean) ? undefined : 'playwright-cli eval-attach did not report ready',
  };
}

export function createAnnotationsHandler(platform: Platform, options: AnnotationsOptions) {
  const channel = `mcpcat-annotations-${hexToken(8)}`;
  const session = `mcpcat-annotations-${hexToken(4)}`;
  const dir = `${(platform.env.TMPDIR ?? '/tmp').replace(/\/+$/, '')}/${session}`;
  const store = createStore(options.frames);
  const access: FrameAccess = { session: `${session}-api` };
  const scopeTab = 'tab' in options.scope ? options.scope.tab : undefined;
  const runner = options.exec?.length
    ? createBatchRunner(platform, {
        argv: options.exec,
        timeoutMs: options.callTimeoutMs,
        label: `${LABEL} --annotations-exec`,
        report: options.report,
      })
    : undefined;
  let attachments: Attachment[] = [];

  const flush = () => {
    if (!runner) return;
    for (;;) {
      const taken = store.page((e) => e.submitted && !e.held, true);
      if (!taken.entries.length) return;
      const entries = taken.entries;
      void runner
        .deliver({
          eventId: `annotations-${hexToken(12)}`,
          data: {
            documents: store.documents(),
            annotations: entries.map(store.entryOf),
          },
        })
        .then((ok) => {
          if (!ok) store.restore(entries);
        });
    }
  };
  store.onSent(flush);

  async function start(): Promise<string | undefined> {
    const started = await startPageAttachments(
      platform,
      options,
      dir,
      access,
      channel,
      store.onEvent
    );
    attachments = started.attachments;
    return started.problem;
  }

  async function wait(args: Record<string, unknown>): Promise<ToolRunResult> {
    const seconds = Number.isFinite(args.timeout_seconds)
      ? (args.timeout_seconds as number)
      : WAIT_DEFAULT_S;
    const sent = await store.waitSubmitted(Math.max(0, Math.min(seconds, WAIT_MAX_S)) * 1000);
    if (sent.entries.length === 0)
      return untrusted(JSON.stringify({ mode: store.state.mode, timedOut: true, annotations: [] }));
    return untrusted(store.listing(sent.entries, sent.more));
  }

  function target(args: Record<string, unknown>): EvalTarget | string {
    if (typeof args.frame === 'string') {
      const doc = store.doc(args.frame);
      if (!doc?.frameId) return `no attached frame ${args.frame}; see annotations_list`;
      return { tab: doc.tab, frameId: doc.frameId, loaderId: doc.loaderId };
    }
    if (options.frames?.length) {
      const doc = typeof args.tab === 'string' ? undefined : store.doc(store.state.last);
      if (doc?.frameId) return { tab: doc.tab, frameId: doc.frameId, loaderId: doc.loaderId };
      return 'no attached frame yet; open a page of a --annotations-frame origin in a frame first';
    }
    const tab = typeof args.tab === 'string' ? args.tab : (store.state.last ?? scopeTab);
    return tab ? { tab } : 'no attached document yet; open a matching page first';
  }

  async function request(args: Record<string, unknown>): Promise<ToolRunResult> {
    if (typeof args.selector !== 'string' || !args.selector)
      return { stdout: '', stderr: 'selector must be a non-empty string', exitCode: 2 };
    return evalInPage(
      platform,
      options,
      target(args),
      REQUEST_SCRIPT(args.selector, {
        initialComment: typeof args.comment === 'string' ? args.comment.slice(0, 240) : undefined,
        enterAnnotationMode: args.enter_annotation_mode === true,
      }),
      access
    );
  }

  async function callTool(name: string, rawArgs: unknown): Promise<ToolRunResult> {
    const args = argsObject(rawArgs);
    switch (name) {
      case 'annotations_list':
      case 'annotations_take': {
        const listed = store.page(() => true, name === 'annotations_take');
        return untrusted(store.listing(listed.entries, listed.more));
      }
      case 'annotations_wait':
        return wait(args);
      case 'annotation_mode':
        return evalInPage(
          platform,
          options,
          target(args),
          MODE_SCRIPT(args.active === true),
          access
        );
      case 'annotation_request':
        return request(args);
      default:
        return { stdout: '', stderr: `unknown tool: ${name}`, exitCode: 2 };
    }
  }

  async function getTools(): Promise<ToolListing> {
    return { tools: ANNOTATION_TOOLS };
  }

  async function close(): Promise<void> {
    store.close();
    await Promise.all(attachments.map((a) => a.stop()));
    await runner?.stop(HOLDER_STOP_GRACE_MS);
    if (platform.fs.unlink) {
      for (const file of ['api.js', 'editor.js'])
        await platform.fs.unlink(`${dir}/${file}`).catch(() => {});
      await platform.fs.rmdir(dir).catch(() => {});
    }
  }

  return { start, getTools, callTool, close, channel };
}
