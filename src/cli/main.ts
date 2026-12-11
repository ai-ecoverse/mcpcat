import type { AuthProvider, CallToolResult, Tool } from '@earendil-works/pi-mcp';
import { coerceArgsBySchema, mergeArgs } from '../args/coerce.ts';
import { AuthStepUpError, createMcpAuthProvider } from '../auth/auth-provider.ts';
import {
  JerkInvalidUrlError,
  JerkSignInRequiredError,
  JerkTimeoutError,
} from '../auth/jerk-token-source.ts';
import { piStoreForSecrets } from '../auth/pi-then-jerk.ts';
import { placeholderAuthProvider } from '../auth/placeholder-auth.ts';
import { isKernel } from '../auth/token-source.ts';
import { connect } from '../client/connect.ts';
import type { CompletionRef, McpConnection } from '../client/connection.ts';
import {
  answerElicitationRequest,
  ElicitationRequiredError,
  handleElicitation,
  parseInputRequest,
} from '../client/elicit.ts';
import {
  InputRequiredError,
  McpAuthError,
  McpTimeoutError,
  TransportRefusalError,
} from '../client/stateless-connection.ts';
import { killAllStdio } from '../client/stdio-registry.ts';
import { resolveTarget } from '../client/targets.ts';
import { runDescribeTs, runGrep } from '../codemode/describe.ts';
import { runCode } from '../codemode/run.ts';
import {
  expandHeaders,
  expandPlaceholders,
  headerSecrets,
  missingPlaceholders,
} from '../config/expand.ts';
import { MergedConfigSource } from '../config/index.ts';
import { releaseAllLocks } from '../config/lock.ts';
import type { McpOAuthConfig, McpServerConfig } from '../config/types.ts';
import { runAddCandidate, runDiscover, runFromDiscovery, runInbox } from '../discovery/verbs.ts';
import type { Platform } from '../platform/types.ts';
import {
  redactDeep,
  redactOutput,
  redactSecrets,
  redactWrites,
  secretRedactor,
} from '../render/redact.ts';
import {
  type Redactor,
  renderCallResult,
  renderErrorJson,
  renderInfoJson,
  renderPromptResultJson,
  renderPromptsJson,
  renderReadResourceJson,
  renderResourcesJson,
  renderToolsJson,
} from '../render/result.ts';
import { sanitizeJson, sanitizeTerminal } from '../render/sanitize.ts';
import { eventFlagsUsed, parseServeFlags, runServe } from '../serve/runtime.ts';
import { parseUpgradeArgs, upgradeUsage } from '../upgrade/plan.ts';
import { createTokenSource, runLogin, runLogout } from './auth-verbs.ts';
import { writeCallHelp } from './call-help.ts';
import {
  runAdd,
  runBridge,
  runEnable,
  runExposure,
  runImport,
  runList,
  runRm,
} from './config-verbs.ts';
import {
  EVENTS_USAGE,
  EVENTS_VALUE_FLAGS,
  type EventsArgs,
  isEventsInvocation,
  parseEventsArgs,
  runEvents,
  webhookSecret,
} from './events-verbs.ts';
import {
  EXIT_AUTH,
  EXIT_CONNECTION,
  EXIT_INPUT_REQUIRED,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_RPC_ERROR,
  EXIT_TIMEOUT,
  EXIT_TOOL_ERROR,
  EXIT_USAGE,
  McpcatError,
} from './exit-codes.ts';
import { EXPERIMENTAL_FEATURES, experimentalHelp, extractExperimental } from './experimental.ts';
import { writeLoginHelp } from './login-help.ts';
import { createVerboseLogger } from './verbose.ts';

const VERBS = [
  'info',
  'tools',
  'ls',
  'call',
  'describe',
  'resources',
  'read',
  'prompts',
  'prompt',
  'grep',
  'complete',
  'task',
  'add',
  'rm',
  'list',
  'enable',
  'disable',
  'exposure',
  'import',
  'login',
  'logout',
  'serve',
  'code',
  'discover',
  'inbox',
  'help',
];

const CONFIG_VERBS: Record<string, boolean> = {
  add: true,
  rm: true,
  list: true,
  enable: true,
  disable: true,
  exposure: true,
  import: true,
};

const CLIENT_VERBS = new Set([
  'info',
  'tools',
  'call',
  'describe',
  'serve',
  'resources',
  'read',
  'prompts',
  'prompt',
  'complete',
  'task',
]);

function helpText(version: string): string {
  return `mcpcat ${version} – a curl for the Model Context Protocol

Usage: mcpcat [options] <target> [<tool> [args…]]
       mcpcat [options] <verb> …

Client verbs:
  info <target>              Server identity and capabilities
  tools <target>             List tools
  call <target> <tool>       Call a tool
  describe <target> [tool]   Tool schema and help
  resources <target>         List resources
  read <target> <uri>        Read a resource
  prompts <target>           List prompts
  prompt <target> <name>     Get a prompt
  complete <target> prompt|resource <ref> <arg>=<partial>
                             Complete an argument of a prompt or resource
                             template (completion/complete)
  task get|cancel <target> [--] <id>
                             Poll or cancel a task from call --async; put --
                             before an id that starts with -

Configuration verbs:
  add <name> <url>           Add a server to mcp.json
  add <name> --bridge -- <command> [args…]
                             Bridge a stdio server to HTTP (kernel only,
                             runs in foreground, does not survive reload)
  rm <name>                  Remove a server
  list                       List configured servers
  enable|disable <name>      Toggle a server
  exposure <name> <mode>     Set exposure mode
  import <file>              Import from other configs
  login <target>             OAuth sign-in
  logout <target>            Remove stored tokens
                             (in jerk when it has the target, else pi's
                             mcp-auth.json)

Server and code verbs:
  serve [--stdio|--http] …   Expose commands or proxy upstream as MCP server
  serve --webmcp …           Expose a browser tab's WebMCP tools via playwright-cli
  serve --annotations …      Collect in-page annotations from a tab (experimental)
  code [-e src|file.js]      Run a codemode script
  grep <pattern> [target…]   Search tools by name or description
  discover <url>             Find MCP servers at a URL
  inbox [--json]             List discovery candidates
  help                       Show this help
  help --skill               Print the agent skill (SKILL.md) for this version
  upgrade [--check] [--force]
                             Replace this install.sh install with the latest
                             release (alias: update; not in the kernel)
  help serve                 Serve options (also: serve --help)
  help call                  Tool call options (also: call --help)
  help login                 Login options (also: login --help)

Options:
  --json                     JSON output
  -H, --header 'N: V'        Extra header
  -d <json>                  Tool arguments as JSON (or @file, @- for stdin)
  -m, --timeout <s>          Request timeout (default 60)
  --memory <MiB>             Code mode memory limit (default 256, max 1024)
  --protocol-version <v>     Pin protocol version
  --schema                   Print raw JSON Schema (describe)
  --ts                       TypeScript declarations (describe)
  --budget <n>               Token budget for --ts (default 3000)
  --rank                     BM25 ranking (grep)
  -E                         Extended regex (grep)
  -e <src>                   Inline script source (code)
  -s, --server <name>        Server target (code, repeatable)
  --allow-shell              Enable shell() global (code)
  -v, --verbose              Trace on stderr
  --silent                   Suppress progress
  -o, --output <path>        Write result to file
  --async                    Let the server answer call with a task handle
                             (io.modelcontextprotocol/tasks); prints its id
  --no-input                 Never prompt (non-TTY implies it); a server asking
                             for input then exits 6 with the request on stderr
  --respond <json>           Answers to a server's input request (or @file, @-)
  --root <dir>               Root offered to the server (repeatable; stdio
                             default: cwd)
  -V, --version              Print version (-V -v: and the experimental features)
  -h, --help                 Show this help

Experimental (--experimental <feature>[,<feature>…]; a feature can change or
disappear in any minor release):
${experimentalHelp()}  <target> --experimental events --list-events
                             List the server's event types (--json: events/list)
  <target> --experimental events [options] --subscribe <event> [--<arg> v…] [-- cmd…]
                             Follow an event over push (events/stream), else poll
                             (events/poll): one JSON event per line on stdout, or
                             run cmd per event with it on stdin and MCPCAT_EVENT_ID,
                             MCPCAT_EVENT_NAME, MCPCAT_EVENT_CURSOR set. Options go
                             before --subscribe: --delivery push|poll, --cursor <c>,
                             --since now|<c>, --cursor-file <path>, --max-age <s>,
                             --count <n>, --heartbeat-timeout <s> (default 3 × the
                             server's heartbeatMs, else 90), --poll-floor <s> (default
                             1), -d <json>. After --subscribe <event> come its arguments;
                             after -- the command (a stdio server is a stdio: target)
                             --webhook-url <https> registers a webhook subscription
                             (events/subscribe) to that URL and keeps refreshing it
                             until interrupted, then unsubscribes; one status JSON
                             line per refresh. With it: --webhook-secret-file <path>
                             (kept or created 0600), --webhook-ttl <s>, --webhook-keep,
                             --webhook-once, --webhook-unsubscribe
                             A server with listChanged gets a subscriptions/listen:
                             on notifications/events/list_changed mcpcat re-lists,
                             exits 5 if the event is gone, 2 if its arguments no
                             longer fit, else resubscribes from the last cursor

WebMCP (serve --webmcp, see serve --help):
  --webmcp                   Serve the tab's WebMCP tools (playwright-cli 1.52.0+)
  --cdp <url>                Browser DevTools endpoint for playwright-cli
  --tab <targetId>           Tab to serve (default: the current tab)
  --allow-consequential      Show and allow tools with consequentialHint
  --webmcp-ttl <s>           Cache the tool list for <s> seconds (default 5; live
                             updates notify clients)
  --webmcp-polyfill auto|off Inject mcpcat's WebMCP shim before page scripts via
                             eval-attach --early on playwright-cli 1.52.0+ (default auto)
  --webmcp-reload            Reload the tab once so its load-time check sees the polyfill
  --webmcp-from-origin <o>   Also list tools a cross-origin iframe exposes (repeatable;
                             eval-attach --frames; needs playwright-cli 1.54.0+)
  --webmcp-dialog <mode>     report (default), dismiss or accept JavaScript dialogs a
                             tool call opens (accept needs --allow-consequential)
  --playwright-cli <path>    playwright-cli binary (default: from PATH)
`;
}

function serveHelpText(version: string): string {
  return `mcpcat ${version} – serve

Usage: mcpcat serve [--stdio | --http [host:]port] [options] <cmd>…
       mcpcat serve --proxy <target> [--stdio | --http [host:]port] [options]
       mcpcat serve --webmcp [--cdp <url>] [--tab <targetId>] [--http [host:]port] [options]
       mcpcat --experimental annotations serve --annotations [--tab <targetId> |
         --annotations-host <pattern>… | --annotations-match <glob>…] [options]

Transport:
  --stdio                    Serve over stdio (default)
  --http [host:]port         Serve Streamable HTTP on /mcp (host 127.0.0.1, port 0 picks one)
  --bearer '\${NAME}'         Require this bearer token (needed off loopback)
  --no-auth                  No token on loopback (host default: a generated token)
  --allow-origin <origin>    Also accept this Origin (repeatable)
  --allow-host <host>        Also accept this Host (repeatable)
  --json                     Print the listening URL and token as JSON

Commands:
  <cmd> | <name>=<cmd>       Expose a command's --mcp descriptor or --help as tools
  --tool '<name>: <cmd>'     Expose one templated command line as a tool (repeatable)
  --cwd <dir>                Working directory for calls
  --env K | K=V              Pass an environment variable to calls (repeatable)
  --call-timeout <s>         Per-call timeout (default 120)
  --concurrency <n>          Parallel calls (default 1)
  --max-output <bytes>       Cap a call's output (default 1048576)

Proxy:
  --proxy <target>           Re-expose an upstream server (URL, stdio: or mcp.json name)
  -H, --header 'N: V'        Extra upstream header

WebMCP:
  --webmcp                   Serve a browser tab's WebMCP tools through playwright-cli
  --cdp <url>                Browser DevTools endpoint (default: SLICC_CDP_URL, else
                             playwright-cli's own choice)
  --tab <targetId>           Tab to serve (default: the current tab at startup,
                             see playwright-cli tab-list)
  --allow-consequential      Show and allow tools the page marks consequentialHint
                             (hidden by default; advisory, the page sets the hint)
  --webmcp-ttl <s>           Cache the page's tool list for <s> seconds (default 5);
                             attachment messages update it
                             at once and clients get
                             notifications/tools/list_changed (stdio, the GET /mcp
                             stream or subscriptions/listen)
  --webmcp-polyfill auto|off auto (default): when the browser has no native WebMCP,
                             attach mcpcat's shim in the main world before page scripts
                             (playwright-cli 1.52.0+); missed documents need a reload, with
                             no late fallback. Older or unknown versions exit 2; run
                             playwright-cli update.
                             off: observe the page API without installing a shim
  --webmcp-reload            Reload the tab once after injecting the polyfill, for
                             pages that check for WebMCP only at load (reloads your tab)
  --webmcp-from-origin <o>   Also list and call tools a cross-origin iframe exposes
                             to the page (repeatable origin only, e.g. https://a.example;
                             needs playwright-cli 1.54.0+; passes eval-attach --frames.
                             Children install late: first-script tools may need a reload.
                             Preloaded children without native policy evidence must navigate.
                             Requires exposedTo, tools policy and every ancestor's delegation;
                             unknown evidence denies. WASI and guarded routes keep them off)
  --webmcp-dialog <mode>     report (default): name a JavaScript dialog that blocks the
                             page; dismiss or accept: answer dialogs a tool call opens
                             through playwright-cli dialog-hold (needs playwright-cli
                             1.39.0 or newer); accept needs --allow-consequential
  --playwright-cli <path>    playwright-cli binary (default: playwright-cli on PATH)

Annotations (--experimental annotations; can change in any minor release):
  --annotations              Attach a Browser Annotation API polyfill
                             (document.oai.annotation, with an in-page editor and
                             toolbar) through playwright-cli eval-attach --early (1.52.0+),
                             older or unknown versions exit 2; playwright-cli update.
                             Serve annotations_wait, annotations_list,
                             annotations_take, annotation_mode, annotation_request
  --tab <targetId>           Attach to one tab (default: the current tab)
  --annotations-host <p>     Attach to every top-frame document on a host, exact or
                             *.example.com (repeatable)
  --annotations-match <glob> Attach to URLs matching scheme://host/path* (repeatable)
  --annotations-frame <o>    Attach only inside child frames of origin o in those tabs,
                             never their top-frame document (repeatable; eval-attach
                             --frames, needs playwright-cli 1.54.0+)
  --annotations-exec '<cmd>' Run cmd (split like a shell, no shell) once per batch the
                             user sends, with the batch on stdin as one EventOccurrence
                             JSON line and the --env environment; exit 0 removes it,
                             any failure keeps it for annotations_wait
  --cdp <url>, --playwright-cli <path>  As for --webmcp

Events (--experimental events; can change in any minor release):
  --event '<name>: <cmd>'    Serve an event type: each stdout line of cmd is one event
                             (a JSON object is its data, {"data", "eventId"?,
                             "timestamp"?} an envelope, other lines {"line": …});
                             {placeholders} become string arguments, and cmd runs
                             once per distinct arguments while someone subscribes
                             (repeatable; push and poll delivery)
  --event-file <path>        More --event specs, one per line (# comments); SIGHUP
                             rereads it, sends notifications/events/list_changed and
                             ends subscriptions to removed or reshaped event types
  --webhook-allow <prefix>   Also offer webhook delivery (events/subscribe) to https
                             callback URLs under prefix (an https URL ending in /;
                             repeatable; needs a bearer over HTTP)
  --webhook-ttl <s>          Longest webhook subscription TTL granted (default 3600)
  --event-buffer <n>         Events kept per source for replay and poll (default 1000)
  --event-heartbeat <s>      Push heartbeat interval (default 15)
  --event-poll <s>           nextPollMs suggested to poll clients (default 5)

Examples:
  mcpcat serve --http 8808 ./scripts/jira.jsh
  mcpcat serve --proxy https://mcp.example.com/mcp --http 8811 --bearer '\${LOCAL}'
  mcpcat serve --webmcp --cdp http://127.0.0.1:9333 --http 8812 --no-auth
  mcpcat --experimental annotations serve --annotations --annotations-host localhost
  mcpcat --experimental annotations serve --annotations --tab <id> --http 0 --no-auth
    --annotations-frame https://main--site--org.aem.page
    --annotations-exec 'agent send cone --lick=webhook --source review -'
`;
}

interface ParsedArgs {
  verb: string | undefined;
  target: string | undefined;
  toolName: string | undefined;
  toolArgs: string[];
  dataArg: string | undefined;
  headers: Record<string, string>;
  protocolVersion: string | undefined;
  showSchema: boolean;
  showTs: boolean;
  tsBudget: number | undefined;
  jsonOutput: boolean;
  rank: boolean;
  extendedRegex: boolean;
  inlineSource: string | undefined;
  serverTargets: string[];
  allowShell: boolean;
  timeoutMs: number | undefined;
  memoryLimitMiB: number | undefined;
  verbose: boolean;
  silent: boolean;
  noValidate: boolean;
  async: boolean;
  trailingCommand: string[] | undefined;
  respondArg: string | undefined;
  noInput: boolean;
  roots: string[];
  outputPath: string | undefined;
  events?: EventsArgs;
  extra?: string[];
  signal?: AbortSignal;
  redact?: Redactor;
}

const VERBS_WITH_TOOL = new Set(['call', 'prompt', 'describe', 'read']);
const VERBS_WITH_TARGET = new Set([
  'info',
  'tools',
  'call',
  'describe',
  'serve',
  'grep',
  'code',
  'discover',
  'login',
  'logout',
  'resources',
  'read',
  'prompts',
  'prompt',
]);

function withoutVerb(args: string[], verb: string): string[] {
  const at = args.indexOf(verb);
  return [...args.slice(0, at), ...args.slice(at + 1)];
}

function resolveMaxPositional(positional: string[]): number {
  if (positional.length === 0) return 3;
  const first = positional[0];
  if (!VERBS.includes(first)) return 2;
  if (VERBS_WITH_TOOL.has(first)) return 3;
  if (VERBS_WITH_TARGET.has(first)) return 2;
  return 2;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: flag-dispatching loop is inherently branchy
function parseFlags(args: string[]): {
  headers: Record<string, string>;
  dataArg: string | undefined;
  protocolVersion: string | undefined;
  showSchema: boolean;
  showTs: boolean;
  tsBudget: number | undefined;
  jsonOutput: boolean;
  rank: boolean;
  extendedRegex: boolean;
  inlineSource: string | undefined;
  serverTargets: string[];
  allowShell: boolean;
  timeoutMs: number | undefined;
  memoryLimitMiB: number | undefined;
  verbose: boolean;
  silent: boolean;
  positional: string[];
  trailingCommand: string[] | undefined;
  respondArg: string | undefined;
  noInput: boolean;
  roots: string[];
  outputPath: string | undefined;
  noValidate: boolean;
  async: boolean;
  rest: string[];
} {
  const headers: Record<string, string> = {};
  let dataArg: string | undefined;
  let protocolVersion: string | undefined;
  let showSchema = false;
  let showTs = false;
  let tsBudget: number | undefined;
  let jsonOutput = false;
  let rank = false;
  let extendedRegex = false;
  let inlineSource: string | undefined;
  const serverTargets: string[] = [];
  let allowShell = false;
  let timeoutMs: number | undefined;
  let memoryLimitMiB: number | undefined;
  let verbose = false;
  let silent = false;
  const positional: string[] = [];
  let trailingCommand: string[] | undefined;
  let respondArg: string | undefined;
  let noInput = false;
  const roots: string[] = [];
  let outputPath: string | undefined;
  let noValidate = false;
  let asyncCall = false;
  const rest: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      trailingCommand = args.slice(i + 1);
      break;
    }
    if ((arg === '-H' || arg === '--header') && args[i + 1]) {
      const val = args[++i];
      const colonIdx = val.indexOf(':');
      if (colonIdx > 0) {
        headers[val.slice(0, colonIdx).trim()] = val.slice(colonIdx + 1).trim();
      }
    } else if (arg === '-d' && args[i + 1]) {
      dataArg = args[++i];
    } else if (arg === '--protocol-version' && args[i + 1]) {
      protocolVersion = args[++i];
    } else if (arg === '--schema') {
      showSchema = true;
    } else if (arg === '--ts') {
      showTs = true;
    } else if (arg === '--budget' && args[i + 1]) {
      tsBudget = Number(args[++i]);
    } else if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--rank') {
      rank = true;
    } else if (arg === '-E') {
      extendedRegex = true;
    } else if (arg === '-e' && args[i + 1]) {
      inlineSource = args[++i];
    } else if ((arg === '-s' || arg === '--server') && args[i + 1]) {
      serverTargets.push(args[++i]);
    } else if (arg === '--allow-shell') {
      allowShell = true;
    } else if (arg === '-v' || arg === '--verbose') {
      verbose = true;
    } else if (arg === '--silent') {
      silent = true;
    } else if ((arg === '-m' || arg === '--timeout') && args[i + 1]) {
      timeoutMs = Number(args[++i]) * 1000;
    } else if (arg === '--respond' && args[i + 1]) {
      respondArg = args[++i];
    } else if (arg === '--no-input') {
      noInput = true;
    } else if (arg === '--root' && args[i + 1]) {
      roots.push(args[++i]);
    } else if ((arg === '-o' || arg === '--output') && args[i + 1]) {
      outputPath = args[++i];
    } else if (arg === '--memory' && args[i + 1]) {
      memoryLimitMiB = Number(args[++i]);
    } else if (arg === '--no-validate') {
      noValidate = true;
    } else if (arg === '--async') {
      asyncCall = true;
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
      const maxPositional = resolveMaxPositional(positional);
      if (positional.length >= maxPositional) {
        rest.push(...args.slice(i + 1));
        break;
      }
    }
  }

  const toolArgs: string[] = [];
  for (let j = 0; j < rest.length; j++) {
    const ra = rest[j];
    if (ra === '-d' && rest[j + 1] !== undefined) {
      dataArg = rest[++j];
    } else if (ra === '--json') {
      jsonOutput = true;
    } else if (ra === '--no-validate') {
      noValidate = true;
    } else if (ra === '--async') {
      asyncCall = true;
    } else if (ra === '--no-input') {
      noInput = true;
    } else if (ra === '--respond' && rest[j + 1] !== undefined) {
      respondArg = rest[++j];
    } else if ((ra === '-o' || ra === '--output') && rest[j + 1] !== undefined) {
      outputPath = rest[++j];
    } else if (ra === '--' && positional[0] === 'task') {
      toolArgs.push(...rest.slice(j + 1));
      break;
    } else if (ra === '--help' || ra === '-h') {
      toolArgs.length = 0;
      break;
    } else {
      toolArgs.push(ra);
    }
  }

  return {
    headers,
    dataArg,
    protocolVersion,
    showSchema,
    showTs,
    tsBudget,
    jsonOutput,
    rank,
    extendedRegex,
    inlineSource,
    serverTargets,
    allowShell,
    timeoutMs,
    memoryLimitMiB,
    verbose,
    silent,
    positional,
    trailingCommand,
    respondArg,
    noInput,
    roots,
    outputPath,
    noValidate,
    async: asyncCall,
    rest: toolArgs,
  };
}

function resolveVerb(
  positional: string[],
  trailingCommand: string[] | undefined
): {
  verb: string | undefined;
  target: string | undefined;
  toolName: string | undefined;
  trailingCommand: string[] | undefined;
} {
  let verb: string | undefined;
  let target: string | undefined;
  let toolName: string | undefined;

  if (positional.length >= 1 && VERBS.includes(positional[0])) {
    verb = positional[0];
    if (verb === 'ls') verb = 'tools';
    target = positional[1];
    toolName = positional[2];
  } else if (positional.length >= 2) {
    target = positional[0];
    toolName = positional[1];
    verb = 'call';
  } else if (positional.length === 1) {
    target = positional[0];
    verb = 'info';
  }

  if (!target && trailingCommand && trailingCommand.length > 0) {
    target = '__trailing__';
  }

  return {
    verb,
    target,
    toolName,
    trailingCommand,
  };
}

function parseArgs(args: string[]): ParsedArgs {
  const flags = parseFlags(args);
  const resolved = resolveVerb(flags.positional, flags.trailingCommand);
  return {
    ...resolved,
    toolArgs: flags.rest,
    headers: flags.headers,
    dataArg: flags.dataArg,
    protocolVersion: flags.protocolVersion,
    showSchema: flags.showSchema,
    showTs: flags.showTs,
    tsBudget: flags.tsBudget,
    jsonOutput: flags.jsonOutput,
    rank: flags.rank,
    extendedRegex: flags.extendedRegex,
    inlineSource: flags.inlineSource,
    serverTargets: flags.serverTargets,
    allowShell: flags.allowShell,
    timeoutMs: flags.timeoutMs,
    memoryLimitMiB: flags.memoryLimitMiB,
    verbose: flags.verbose,
    silent: flags.silent,
    noValidate: flags.noValidate,
    async: flags.async,
    respondArg: flags.respondArg,
    noInput: flags.noInput,
    roots: flags.roots,
    outputPath: flags.outputPath,
  };
}

function annotationTags(tool: Tool): string {
  const ann = (tool as { annotations?: Record<string, unknown> }).annotations;
  if (!ann || typeof ann !== 'object') return '';
  const tags: string[] = [];
  if (ann.readOnlyHint === true) tags.push('read-only');
  if (ann.destructiveHint === true && ann.readOnlyHint !== true && ann.consequentialHint !== true) {
    tags.push('destructive');
  }
  if (ann.idempotentHint === true) tags.push('idempotent');
  if (ann.untrustedContentHint === true) tags.push('untrusted');
  if (ann.consequentialHint === true) tags.push('consequential');
  if (ann.policy === 'allowed' || ann.policy === 'unknown') tags.push(`policy: ${ann.policy}`);
  if (ann.late === true) tags.push('late');
  return tags.length > 0 ? ` [${tags.join(', ')}]` : '';
}

function formatToolLine(tool: Tool): string {
  const desc = tool.description ? `  ${tool.description}` : '';
  return `${tool.name}${annotationTags(tool)}${desc}`;
}

function formatToolSchema(tool: Tool): string {
  const lines: string[] = [];
  lines.push(`${tool.name}`);
  if (tool.description) lines.push(`  ${tool.description}`);
  if (tool.inputSchema) {
    lines.push('  Input schema:');
    lines.push(`    ${JSON.stringify(tool.inputSchema, null, 2).split('\n').join('\n    ')}`);
  }
  const annotations = (tool as unknown as Record<string, unknown>).annotations as
    | Record<string, unknown>
    | undefined;
  if (annotations) {
    lines.push('  Annotations:');
    for (const [k, v] of Object.entries(annotations)) {
      lines.push(`    ${k}: ${JSON.stringify(v)}`);
    }
  }
  return lines.join('\n');
}

const NETWORK_HINT =
  'connection failed (for servers without CORS, link the slicc CLI with npx sliccy@next, or use the browser extension)';

const LOOPBACK_V4 = /^127\.\d+\.\d+\.\d+$/;

function remoteHttps(url: string | undefined): boolean {
  if (!url) return false;
  const { protocol, hostname } = new URL(url);
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (protocol !== 'https:') return false;
  return !(
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'host.slicc.internal' ||
    host === '[::1]' ||
    LOOPBACK_V4.test(host)
  );
}

interface KernelFetch {
  url: string | undefined;
  marksTransport: boolean;
}

interface FetchCause {
  code?: string;
  detail?: string;
}

function corsBlocked(cause: FetchCause | undefined, kernel: KernelFetch): boolean {
  if (cause?.detail === 'transport') return true;
  return !kernel.marksTransport && cause?.code === 'ECONNREFUSED' && remoteHttps(kernel.url);
}

function transportHint(err: unknown, kernel: KernelFetch | undefined): string | undefined {
  if (err instanceof TypeError) {
    const cause = (err as { cause?: FetchCause }).cause;
    if (kernel && corsBlocked(cause, kernel)) {
      return `${NETWORK_HINT}: ${err.message}`;
    }
    if (cause?.code === 'ECONNREFUSED' || cause?.code === 'ENETUNREACH') {
      return `connection failed: ${err.message}`;
    }
  }
  if (err instanceof Error && 'status' in err && (err as { status?: number }).status === 502) {
    const msg = err.message;
    if (msg) return `${NETWORK_HINT}: ${msg}`;
    return NETWORK_HINT;
  }
  return undefined;
}

async function readDataArg(platform: Platform, dataArg: string): Promise<Record<string, unknown>> {
  let raw: string;
  if (dataArg.startsWith('@-')) {
    const reader = platform.stdin.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    reader.releaseLock();
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }
    raw = new TextDecoder().decode(merged);
  } else if (dataArg.startsWith('@')) {
    const data = await platform.fs.readFile(dataArg.slice(1));
    raw = new TextDecoder().decode(data);
  } else {
    raw = dataArg;
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

async function runInfo(platform: Platform, conn: McpConnection, json: boolean): Promise<number> {
  const info = await conn.info();
  if (json) {
    await renderInfoJson(platform, info as unknown as Record<string, unknown>);
    return EXIT_OK;
  }
  const lines: string[] = [];
  if (info.name) lines.push(`Server: ${info.name}${info.version ? ` ${info.version}` : ''}`);
  if (info.title) lines.push(`Title: ${info.title}`);
  lines.push(`Protocol: ${info.protocolVersion}`);
  if (info.instructions) lines.push(`Instructions: ${info.instructions}`);
  const caps = Object.keys(info.capabilities).filter(
    (k) => info.capabilities[k] != null && info.capabilities[k] !== false
  );
  if (caps.length > 0) lines.push(`Capabilities: ${caps.join(', ')}`);
  try {
    const tools = await conn.listTools();
    lines.push(`Tools: ${tools.length}`);
  } catch {}
  await platform.write(1, `${lines.join('\n')}\n`);
  return EXIT_OK;
}

async function runTools(platform: Platform, conn: McpConnection, json: boolean): Promise<number> {
  const tools = await conn.listTools();
  const hint = tools.length === 0 ? conn.listHint?.() : undefined;
  if (json) {
    await renderToolsJson(platform, tools, hint);
    return EXIT_OK;
  }
  await platform.write(
    1,
    tools.length === 0 ? '(no tools)\n' : `${tools.map(formatToolLine).join('\n')}\n`
  );
  if (hint) await platform.write(2, sanitizeTerminal(`mcpcat: hint: ${hint}\n`));
  return EXIT_OK;
}

interface RunCallOptions {
  json?: boolean;
  noValidate?: boolean;
  async?: boolean;
  outputPath?: string;
  onProgress?: (progress: number, total?: number, message?: string) => void;
  inputResponses?: Record<string, unknown>;
  target?: string;
  silent?: boolean;
  redact: Redactor;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

async function renderTaskHandle(
  platform: Platform,
  task: Record<string, unknown>,
  opts: RunCallOptions
): Promise<number> {
  if (opts.json) {
    await platform.write(1, `${sanitizeJson(JSON.stringify(task, null, 2))}\n`);
    return EXIT_OK;
  }
  const id = String(task.taskId);
  await platform.write(1, sanitizeTerminal(`${id}\n`));
  if (opts.silent) return EXIT_OK;
  const sep = id.startsWith('-') ? ' --' : '';
  const hint = `mcpcat task get ${shellQuote(opts.target ?? '')}${sep} ${shellQuote(id)}`;
  await platform.write(
    2,
    sanitizeTerminal(`mcpcat: task ${id} ${String(task.status)}; poll with: ${hint}\n`)
  );
  return EXIT_OK;
}

function finishCall(
  platform: Platform,
  result: CallToolResult,
  opts: RunCallOptions
): Promise<number> {
  if ((result as { resultType?: string }).resultType === 'task') {
    return renderTaskHandle(platform, result as unknown as Record<string, unknown>, opts);
  }
  return renderCallResult(platform, result, {
    json: opts.json,
    outputPath: opts.outputPath,
    redact: opts.redact,
  });
}

const TASK_USAGE = 'usage: mcpcat task get|cancel <target> [--] <id>';

const TASK_EXIT: Record<string, number> = {
  working: EXIT_OK,
  cancelled: EXIT_TOOL_ERROR,
  failed: EXIT_RPC_ERROR,
  input_required: EXIT_INPUT_REQUIRED,
};

function taskExit(task: Record<string, unknown>): number {
  if (task.status === 'completed') {
    return (task.result as { isError?: boolean } | undefined)?.isError ? EXIT_TOOL_ERROR : EXIT_OK;
  }
  return TASK_EXIT[String(task.status)] ?? EXIT_OK;
}

interface RunTaskOptions {
  json: boolean;
  silent: boolean;
  outputPath?: string;
  redact: Redactor;
}

async function writeTaskJson(
  platform: Platform,
  value: unknown,
  opts: RunTaskOptions
): Promise<void> {
  const text = `${sanitizeJson(JSON.stringify(value ?? {}, null, 2))}\n`;
  if (opts.outputPath) {
    await platform.fs.writeFile(opts.outputPath, redactOutput(text, opts.redact));
  } else await platform.write(1, text);
}

async function runTask(
  platform: Platform,
  conn: McpConnection,
  sub: string,
  taskId: string,
  opts: RunTaskOptions
): Promise<number> {
  if (sub === 'cancel') {
    const ack = await conn.cancelTask(taskId);
    if (opts.json) await writeTaskJson(platform, ack, opts);
    else if (!opts.silent) {
      await platform.write(2, sanitizeTerminal(`mcpcat: cancel requested for task ${taskId}\n`));
    }
    return EXIT_OK;
  }
  const task = await conn.getTask(taskId);
  if (opts.json) {
    await writeTaskJson(platform, task, opts);
    return taskExit(task);
  }
  const status = String(task.status);
  if (status === 'completed') {
    return renderCallResult(platform, (task.result ?? {}) as CallToolResult, {
      outputPath: opts.outputPath,
      redact: opts.redact,
    });
  }
  if (status === 'input_required') {
    const requests = { taskId, inputRequests: task.inputRequests };
    await platform.write(2, `${sanitizeJson(JSON.stringify(requests, null, 2))}\n`);
    return EXIT_INPUT_REQUIRED;
  }
  const error = (task.error as { message?: string } | undefined)?.message;
  const detail = error ?? (task.statusMessage as string | undefined);
  const line = `${taskId} ${status}${detail ? `: ${detail}` : ''}\n`;
  await platform.write(status === 'working' ? 1 : 2, sanitizeTerminal(line));
  return taskExit(task);
}

async function runCall(
  platform: Platform,
  conn: McpConnection,
  toolName: string,
  dataArg: string | undefined,
  toolArgs: string[],
  opts: RunCallOptions
): Promise<number> {
  let base: Record<string, unknown> = {};
  if (dataArg) {
    try {
      base = await readDataArg(platform, dataArg);
    } catch (err) {
      await writeErr(
        platform,
        opts.json ?? false,
        'usage',
        `invalid -d argument: ${(err as Error).message}`
      );
      return EXIT_USAGE;
    }
  }
  let fin: Record<string, unknown> = base;
  if (toolArgs.length > 0) {
    const tools = await conn.listTools();
    const tool = tools.find((t) => t.name === toolName);
    const hidden = tool ? undefined : conn.hiddenTool?.(toolName);
    if (hidden) {
      await writeErr(platform, opts.json ?? false, 'usage', hidden);
      return EXIT_USAGE;
    }
    const schema = tool?.inputSchema ?? { type: 'object', properties: {} };
    const skipRequired = opts.noValidate || !!dataArg;
    const c = coerceArgsBySchema(toolArgs, schema, { noValidate: skipRequired });
    if (!c.ok) {
      await writeErr(platform, opts.json ?? false, 'usage', c.error);
      return EXIT_USAGE;
    }
    fin = mergeArgs(base, c.value);
  } else if (!dataArg && !opts.noValidate) {
    const tools = await conn.listTools();
    const tool = tools.find((t) => t.name === toolName);
    const schema = tool?.inputSchema as { required?: string[] } | undefined;
    const required = Array.isArray(schema?.required) ? schema!.required : [];
    for (const r of required) {
      if (!Object.hasOwn(base, r)) {
        await writeErr(platform, opts.json ?? false, 'usage', `missing required flag --${r}`);
        return EXIT_USAGE;
      }
    }
  }
  const result = await conn.callTool(toolName, fin, {
    onProgress: opts.onProgress,
    inputResponses: opts.inputResponses,
    async: opts.async,
  });
  return finishCall(platform, result, opts);
}

async function runDescribe(
  platform: Platform,
  conn: McpConnection,
  toolName: string | undefined,
  showSchema: boolean,
  json: boolean
): Promise<number> {
  const tools = await conn.listTools();
  if (toolName) {
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      await writeErr(platform, json, 'usage', `tool '${toolName}' not found`);
      return EXIT_USAGE;
    }
    if (json) {
      await platform.write(1, `${JSON.stringify(tool, null, 2)}\n`);
      return EXIT_OK;
    }
    if (showSchema && tool.inputSchema) {
      await platform.write(1, `${JSON.stringify(tool.inputSchema, null, 2)}\n`);
    } else {
      await platform.write(1, `${formatToolSchema(tool)}\n`);
    }
  } else {
    if (json) {
      await platform.write(1, `${JSON.stringify({ tools }, null, 2)}\n`);
      return EXIT_OK;
    }
    for (const tool of tools) {
      await platform.write(1, `${formatToolSchema(tool)}\n\n`);
    }
  }
  return EXIT_OK;
}

async function runResources(
  platform: Platform,
  conn: McpConnection,
  json: boolean
): Promise<number> {
  const resources = await conn.listResources();
  const templates = await conn.listResourceTemplates();
  if (json) {
    await renderResourcesJson(platform, resources, templates);
    return EXIT_OK;
  }
  if (resources.length === 0 && templates.length === 0) {
    await platform.write(1, '(no resources)\n');
    return EXIT_OK;
  }
  for (const r of resources) {
    const desc = r.description ? `  ${r.description}` : '';
    const mime = r.mimeType ? ` [${r.mimeType}]` : '';
    await platform.write(1, `${r.uri}  ${r.name}${mime}${desc}\n`);
  }
  if (templates.length > 0) {
    if (resources.length > 0) await platform.write(1, '\n');
    await platform.write(1, 'Templates:\n');
    for (const t of templates) {
      const desc = t.description ? `  ${t.description}` : '';
      await platform.write(1, `  ${t.uriTemplate}  ${t.name}${desc}\n`);
    }
  }
  return EXIT_OK;
}

async function runRead(
  platform: Platform,
  conn: McpConnection,
  uri: string,
  json: boolean,
  outputPath: string | undefined,
  redact: Redactor
): Promise<number> {
  const result = await conn.readResource(uri);
  if (json) {
    await renderReadResourceJson(platform, result);
    return EXIT_OK;
  }
  for (const content of result.contents) {
    if ('text' in content) {
      if (outputPath) {
        await platform.fs.writeFile(outputPath, redact(content.text));
        await platform.write(1, `${outputPath}\n`);
      } else {
        await platform.write(1, `${content.text}\n`);
      }
    } else if ('blob' in content) {
      if (outputPath) {
        const bytes = Uint8Array.from(atob(content.blob), (c) => c.charCodeAt(0));
        await platform.fs.writeFile(outputPath, bytes);
        await platform.write(1, `${outputPath}\n`);
      } else {
        await platform.write(1, `${content.blob}\n`);
      }
    }
  }
  return EXIT_OK;
}

async function runPrompts(platform: Platform, conn: McpConnection, json: boolean): Promise<number> {
  const prompts = await conn.listPrompts();
  if (json) {
    await renderPromptsJson(platform, prompts);
    return EXIT_OK;
  }
  if (prompts.length === 0) {
    await platform.write(1, '(no prompts)\n');
    return EXIT_OK;
  }
  for (const p of prompts) {
    const desc = p.description ? `  ${p.description}` : '';
    await platform.write(1, `${p.name}${desc}\n`);
  }
  return EXIT_OK;
}

async function runPrompt(
  platform: Platform,
  conn: McpConnection,
  name: string,
  dataArg: string | undefined,
  toolArgs: string[],
  json: boolean
): Promise<number> {
  let args: Record<string, unknown> = {};
  if (dataArg) {
    args = await readDataArg(platform, dataArg);
  }

  const prompts = await conn.listPrompts();
  const prompt = prompts.find((p) => p.name === name);
  const schema: Record<string, unknown> = {
    type: 'object',
    properties: {} as Record<string, unknown>,
    required: [] as string[],
  };
  if (prompt?.arguments) {
    const props: Record<string, unknown> = {};
    const req: string[] = [];
    for (const a of prompt.arguments) {
      props[a.name] = { type: 'string', description: a.description };
      if (a.required) req.push(a.name);
    }
    schema.properties = props;
    schema.required = req;
  }

  if (toolArgs.length > 0) {
    const skipRequired = !!dataArg;
    const c = coerceArgsBySchema(toolArgs, schema, { noValidate: skipRequired });
    if (!c.ok) {
      await writeErr(platform, json, 'usage', c.error);
      return EXIT_USAGE;
    }
    args = mergeArgs(args, c.value);
  } else if (!dataArg) {
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const r of required) {
      if (!Object.hasOwn(args, r)) {
        await writeErr(platform, json, 'usage', `missing required flag --${r}`);
        return EXIT_USAGE;
      }
    }
  }
  const result = await conn.getPrompt(name, args);
  if (json) {
    await renderPromptResultJson(platform, result);
    return EXIT_OK;
  }
  if (result.description) {
    await platform.write(1, `${result.description}\n\n`);
  }
  for (const msg of result.messages) {
    const text =
      msg.content?.text ?? (msg.content?.data ? `[${msg.content.mimeType ?? 'binary'}]` : '');
    await platform.write(1, `[${msg.role}] ${text}\n`);
  }
  return EXIT_OK;
}

const COMPLETE_USAGE = 'usage: mcpcat complete <target> prompt|resource <ref> <arg>=<partial>';

function parseCompleteArgs(
  args: string[]
): { ref: CompletionRef; argument: { name: string; value: string } } | undefined {
  const [kind, ref, pair] = args;
  const eq = pair?.indexOf('=') ?? -1;
  if (args.length !== 3 || (kind !== 'prompt' && kind !== 'resource') || eq < 1) return undefined;
  return {
    ref: kind === 'prompt' ? { type: 'ref/prompt', name: ref } : { type: 'ref/resource', uri: ref },
    argument: { name: pair.slice(0, eq), value: pair.slice(eq + 1) },
  };
}

async function runComplete(
  platform: Platform,
  conn: McpConnection,
  args: string[],
  json: boolean,
  redact: Redactor
): Promise<number> {
  const { ref, argument } = parseCompleteArgs(args)!;
  const result = await conn.complete(ref, argument);
  if (json) {
    await platform.write(1, `${sanitizeJson(JSON.stringify(result, null, 2))}\n`);
    return EXIT_OK;
  }
  const completion = result?.completion;
  const values = completion?.values ?? [];
  for (const v of values) {
    const line = redact(String(v))
      .replace(/\\/g, '\\\\')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    await platform.write(1, sanitizeTerminal(`${line}\n`));
  }
  if (completion?.hasMore) {
    const total = completion.total !== undefined ? ` of ${completion.total}` : '';
    await platform.write(2, `mcpcat: ${values.length}${total} values, more available\n`);
  }
  return EXIT_OK;
}

async function runEventsVerb(
  platform: Platform,
  parsed: ParsedArgs,
  conn: McpConnection
): Promise<number> {
  let base: Record<string, unknown> = {};
  if (parsed.dataArg !== undefined) {
    try {
      base = await readDataArg(platform, parsed.dataArg);
    } catch (err) {
      await writeErr(
        platform,
        parsed.jsonOutput,
        'usage',
        `invalid -d argument: ${(err as Error).message}`
      );
      return EXIT_USAGE;
    }
  }
  const signal = parsed.signal ?? new AbortController().signal;
  const redact = parsed.redact ?? ((text: string) => text);
  return runEvents(platform, conn, parsed.events!, { base, signal, redact });
}

async function runVerb(
  platform: Platform,
  parsed: ParsedArgs,
  conn: McpConnection,
  redact: Redactor,
  onProgress?: (progress: number, total?: number, message?: string) => void,
  respondData?: Record<string, unknown>
): Promise<number> {
  switch (parsed.verb) {
    case 'events':
      return runEventsVerb(platform, parsed, conn);
    case 'info':
      return runInfo(platform, conn, parsed.jsonOutput);
    case 'tools':
      return runTools(platform, conn, parsed.jsonOutput);
    case 'call':
      return runCall(platform, conn, parsed.toolName!, parsed.dataArg, parsed.toolArgs, {
        json: parsed.jsonOutput,
        noValidate: parsed.noValidate,
        async: parsed.async,
        target: parsed.target,
        silent: parsed.silent,
        outputPath: parsed.outputPath,
        onProgress,
        inputResponses: respondData,
        redact,
      });
    case 'describe':
      return runDescribe(platform, conn, parsed.toolName, parsed.showSchema, parsed.jsonOutput);
    case 'resources':
      return runResources(platform, conn, parsed.jsonOutput);
    case 'read':
      return runRead(
        platform,
        conn,
        parsed.toolName!,
        parsed.jsonOutput,
        parsed.outputPath,
        redact
      );
    case 'prompts':
      return runPrompts(platform, conn, parsed.jsonOutput);
    case 'prompt':
      return runPrompt(
        platform,
        conn,
        parsed.toolName!,
        parsed.dataArg,
        parsed.toolArgs,
        parsed.jsonOutput
      );
    case 'complete':
      return runComplete(platform, conn, parsed.toolArgs, parsed.jsonOutput, redact);
    case 'task':
      return runTask(platform, conn, parsed.toolName!, parsed.toolArgs[0], {
        json: parsed.jsonOutput,
        silent: parsed.silent,
        outputPath: parsed.outputPath,
        redact,
      });
    default:
      await platform.write(2, `mcpcat: unknown command '${parsed.verb}'\n`);
      return EXIT_USAGE;
  }
}

async function probeServer(
  _name: string,
  config: McpServerConfig,
  platform: Platform
): Promise<string | undefined> {
  let secrets: string[] = [];
  try {
    const opts: Record<string, unknown> = { version: 'probe' };
    if ('url' in config && config.url) {
      opts.url = config.url;
      if ('headers' in config && config.headers) {
        const collected = expandAndCollect(config.headers, platform.env);
        secrets = collected.secrets;
        if (Object.keys(collected.expanded).length > 0) opts.headers = collected.expanded;
      }
    } else if ('command' in config && config.command) {
      opts.command = config.command;
      if ('args' in config) opts.args = config.args;
      if ('env' in config) opts.env = config.env;
      if ('cwd' in config) opts.cwd = config.cwd;
    } else {
      return undefined;
    }
    opts.redact = (text: string) => redactSecrets(text, secrets);
    const conn = await connect(platform, opts as Parameters<typeof connect>[1]);
    try {
      await conn.info();
    } finally {
      try {
        await conn.close();
      } catch {}
    }
    return undefined;
  } catch (err) {
    return redactSecrets((err as Error).message, secrets);
  }
}

async function dispatchConfigVerb(
  platform: Platform,
  verb: string,
  args: string[],
  version: string
): Promise<number> {
  const rest = args.slice(1);
  switch (verb) {
    case 'add':
      if (rest.includes('--bridge')) return runBridge(platform, rest, version);
      return runAdd(platform, rest, probeServer);
    case 'rm':
      return runRm(platform, rest);
    case 'list':
      return runList(platform, rest);
    case 'enable':
      return runEnable(platform, rest, true);
    case 'disable':
      return runEnable(platform, rest, false);
    case 'exposure':
      return runExposure(platform, rest);
    case 'import':
      return runImport(platform, rest);
    default:
      return 1;
  }
}

async function dispatchDiscoveryVerb(
  platform: Platform,
  parsed: ParsedArgs,
  args: string[]
): Promise<number | undefined> {
  if (parsed.verb === 'add' && args.includes('--from-discovery')) {
    return runFromDiscovery(platform, args.slice(1));
  }
  if (parsed.verb === 'add' && args.includes('--candidate')) {
    const rest = args.slice(1);
    const nameIdx = rest.findIndex((a) => !a.startsWith('-') && a !== '--candidate');
    const candidateIdx = rest.indexOf('--candidate');
    if (nameIdx < 0 || candidateIdx < 0 || candidateIdx + 1 >= rest.length) {
      await platform.write(2, 'mcpcat add --candidate: requires <name> --candidate <id>\n');
      return 2;
    }
    const name = rest[nameIdx];
    const candidateId = rest[candidateIdx + 1];
    const configIdx = rest.indexOf('--config');
    const configFile =
      configIdx >= 0 && configIdx + 1 < rest.length ? rest[configIdx + 1] : undefined;
    return runAddCandidate(platform, name, candidateId, configFile);
  }
  if (parsed.verb === 'discover') return runDiscover(platform, args.slice(1));
  if (parsed.verb === 'inbox') return runInbox(platform, args.slice(1));
  return undefined;
}

async function dispatchServeVerb(
  platform: Platform,
  args: string[],
  version: string,
  features: Set<string>
): Promise<number> {
  const serveArgs = args.slice(args.indexOf('serve') + 1);
  const serveOptions = parseServeFlags(serveArgs);
  const events = eventFlagsUsed(serveOptions);
  if (events && !features.has('events')) {
    await platform.write(
      2,
      'mcpcat serve: --event, --event-file and --webhook-allow need --experimental events\n'
    );
    return 2;
  }
  if (
    !serveOptions.annotations &&
    (serveOptions.annotationFrames.length > 0 || serveOptions.annotationExec !== undefined)
  ) {
    await platform.write(
      2,
      'mcpcat serve: --annotations-frame and --annotations-exec need --annotations\n'
    );
    return 2;
  }
  if (serveOptions.annotations && !features.has('annotations')) {
    await platform.write(2, 'mcpcat serve: --annotations needs --experimental annotations\n');
    return 2;
  }
  if (serveOptions.annotations && (serveOptions.proxy || serveOptions.webmcp || events)) {
    await platform.write(
      2,
      'mcpcat serve: --annotations does not combine with --proxy, --webmcp or --event\n'
    );
    return 2;
  }
  if (events && (serveOptions.proxy || serveOptions.webmcp)) {
    await platform.write(2, 'mcpcat serve: --event does not combine with --proxy or --webmcp\n');
    return 2;
  }
  if (
    !serveOptions.proxy &&
    !serveOptions.webmcp &&
    !serveOptions.annotations &&
    !events &&
    serveOptions.commands.length === 0 &&
    serveOptions.toolTemplates.length === 0
  ) {
    await platform.write(2, 'mcpcat serve: no commands or --tool templates given\n');
    return 2;
  }
  return runServe(platform, serveOptions, version);
}

async function connectTargets(
  platform: Platform,
  names: string[],
  config: Awaited<ReturnType<typeof MergedConfigSource.load>>,
  parsed: ParsedArgs,
  version: string,
  hidden: Set<string>,
  redact: Redactor
): Promise<{
  targets: { name: string; conn: McpConnection; instructions?: string }[];
  cleanup: () => Promise<void>;
}> {
  const conns: McpConnection[] = [];
  const targets: { name: string; conn: McpConnection; instructions?: string }[] = [];
  for (const name of names) {
    let resolved;
    try {
      resolved = await resolveTarget(name, undefined, config);
    } catch (err) {
      await platform.write(2, `mcpcat: ${(err as Error).message}\n`);
      continue;
    }
    try {
      const merged = { ...resolved.headers, ...parsed.headers };
      const { headers, secrets } = expandConfigHeaders(platform, merged);
      for (const s of secrets) hidden.add(s);
      const conn = await connect(platform, {
        ...resolved,
        headers,
        authProvider: await placeholderAuthProvider({
          platform,
          name: config.entry(name) ? name : undefined,
          url: resolved.url,
          headers: merged,
          timeoutMs: parsed.timeoutMs,
        }),
        protocolVersion: parsed.protocolVersion,
        version,
        redact,
      });
      conns.push(conn);
      const info = await conn.info();
      targets.push({ name, conn, instructions: info.instructions });
    } catch (err) {
      await writeErrRedacted(
        platform,
        false,
        'connection',
        `connection to ${name} failed: ${(err as Error).message}`,
        redact
      );
    }
  }
  return {
    targets,
    cleanup: async () => {
      for (const conn of conns) {
        try {
          await conn.close();
        } catch {}
      }
    },
  };
}

async function resolveTargetNames(platform: Platform, parsed: ParsedArgs): Promise<string[]> {
  if (parsed.serverTargets.length > 0) return parsed.serverTargets;

  const targets: string[] = [];
  if (parsed.target) targets.push(parsed.target);
  const positionalExtra = parsed.toolName;
  if (positionalExtra && parsed.verb !== 'call') targets.push(positionalExtra);
  if (targets.length > 0) return targets;

  return enabledNames(await MergedConfigSource.load(platform));
}

function enabledNames(config: MergedConfigSource): string[] {
  return config
    .list()
    .filter((e) => e.config.enabled !== false)
    .map((e) => e.name);
}

async function dispatchMultiTarget(
  platform: Platform,
  parsed: ParsedArgs,
  version: string
): Promise<number> {
  const { secrets, unset } = expandAndCollect(parsed.headers, platform.env, parsed.extra);
  if (unset.length > 0 && !isKernel(platform)) return refuseUnsetHeaders(platform, unset);
  const hidden = new Set(secrets);
  const redact = secretRedactor(hidden);
  return runMultiTarget(redactWrites(platform, redact), parsed, version, hidden, redact);
}

async function runMultiTarget(
  platform: Platform,
  parsed: ParsedArgs,
  version: string,
  hidden: Set<string>,
  redact: Redactor
): Promise<number> {
  let activeCleanup: (() => Promise<void>) | undefined;

  async function killTreeAndExit(exitCode: number): Promise<never> {
    if (activeCleanup) {
      try {
        await Promise.race([activeCleanup(), new Promise((r) => setTimeout(r, 3000))]);
      } catch {}
    }
    try {
      await Promise.race([killAllStdio(), new Promise((r) => setTimeout(r, 3000))]);
    } catch {}
    await releaseAllLocks().catch(() => {});
    platform.exit(exitCode);
  }

  await Promise.all([
    platform.onSignal?.('SIGTERM', () => void killTreeAndExit(143)),
    platform.onSignal?.('SIGHUP', () => void killTreeAndExit(129)),
  ]);
  const config = await MergedConfigSource.load(platform);

  if (parsed.verb === 'code') {
    let source: string;
    if (parsed.inlineSource) {
      source = parsed.inlineSource;
    } else if (parsed.target) {
      try {
        const data = await platform.fs.readFile(parsed.target);
        source = new TextDecoder().decode(data);
      } catch {
        await platform.write(2, `mcpcat: cannot read file: ${parsed.target}\n`);
        return 2;
      }
    } else {
      await platform.write(2, 'mcpcat: code requires -e <source> or a file\n');
      return 2;
    }

    const serverNames =
      parsed.serverTargets.length > 0 ? parsed.serverTargets : enabledNames(config);
    const { targets, cleanup } = await connectTargets(
      platform,
      serverNames,
      config,
      parsed,
      version,
      hidden,
      redact
    );
    activeCleanup = cleanup;
    try {
      return await runCode(targets, source, {
        json: parsed.jsonOutput,
        timeoutMs: parsed.timeoutMs,
        memoryLimitMiB: parsed.memoryLimitMiB,
        allowShell: parsed.allowShell,
        platform,
        redact,
      });
    } catch (err) {
      await platform.write(2, `mcpcat: ${(err as Error).message}\n`);
      return 5;
    } finally {
      await cleanup();
      await killAllStdio().catch(() => {});
    }
  }

  if (parsed.verb === 'grep') {
    const pattern = parsed.target;
    if (!pattern) {
      await platform.write(2, 'mcpcat: grep requires a pattern\n');
      return 2;
    }

    const serverNames = parsed.toolName ? [parsed.toolName] : enabledNames(config);
    const { targets, cleanup } = await connectTargets(
      platform,
      serverNames,
      config,
      parsed,
      version,
      hidden,
      redact
    );
    activeCleanup = cleanup;
    try {
      return await runGrep(platform, pattern, targets, {
        rank: parsed.rank,
        extended: parsed.extendedRegex,
      });
    } catch (err) {
      return await reportError(platform, parsed.jsonOutput, err, redact);
    } finally {
      await cleanup();
      await killAllStdio().catch(() => {});
    }
  }

  if (parsed.verb === 'describe' && parsed.showTs) {
    const serverNames = await resolveTargetNames(platform, parsed);
    const { targets, cleanup } = await connectTargets(
      platform,
      serverNames,
      config,
      parsed,
      version,
      hidden,
      redact
    );
    activeCleanup = cleanup;
    try {
      return await runDescribeTs(platform, targets, parsed.tsBudget, redact);
    } catch (err) {
      return await reportError(platform, parsed.jsonOutput, err, redact);
    } finally {
      await cleanup();
      await killAllStdio().catch(() => {});
    }
  }

  return 2;
}

export async function run(platform: Platform, version: string, args: string[]): Promise<number> {
  try {
    const upgrading = upgradeArgs(args);
    if (upgrading) return await upgrade(platform, version, upgrading);
    return await runInner(platform, version, args);
  } catch (err) {
    if (err instanceof McpcatError) {
      await platform.write(2, sanitizeTerminal(`mcpcat: ${err.message}\n`));
      return err.exitCode;
    }
    if ((err as NodeJS.ErrnoException).code === 'EACCES') {
      await platform.write(2, `mcpcat: ${(err as Error).message}\n`);
      return EXIT_USAGE;
    }
    throw err;
  }
}

declare const MCPCAT_SKILL: string | undefined;

function wantsServeHelp(args: string[]): boolean {
  if (args[0] === 'help') return args[1] === 'serve';
  return parseArgs(args).verb === 'serve';
}

const UPGRADE_VERBS = new Set(['upgrade', 'update']);

const LEADING_STOPS = new Set(['--', '--help', '-h', '--version', '-V']);

function takesValue(flag: string): boolean {
  return parseFlags([flag, 'value']).positional.length === 0;
}

function isGlobalFlag(flag: string): boolean {
  return JSON.stringify(parseFlags([flag])) !== JSON.stringify(parseFlags([]));
}

function upgradeArgs(args: string[]): string[] | undefined {
  const own: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (LEADING_STOPS.has(arg)) return undefined;
    if (!arg.startsWith('-')) {
      return UPGRADE_VERBS.has(arg) ? [arg, ...own, ...args.slice(i + 1)] : undefined;
    }
    if (args[i + 1] && takesValue(arg)) i++;
    else if (!isGlobalFlag(arg)) own.push(arg);
  }
  return undefined;
}

async function upgrade(platform: Platform, version: string, args: string[]): Promise<number> {
  const command = args[0];
  const parsed = parseUpgradeArgs(args.slice(1));
  if (parsed.kind === 'help') {
    await platform.write(1, upgradeUsage(command));
    return 0;
  }
  if (parsed.kind === 'error') {
    await platform.write(2, `mcpcat ${command}: ${parsed.message}\n\n${upgradeUsage(command)}`);
    return EXIT_USAGE;
  }
  if (!platform.upgrade) {
    await platform.write(
      2,
      `mcpcat ${command}: not available in the kernel build; the kernel updates it\n`
    );
    return 1;
  }
  return platform.upgrade({ command, version, check: parsed.check, force: parsed.force });
}

async function help(platform: Platform, version: string, args: string[]): Promise<number> {
  if (args[0] === 'help' && UPGRADE_VERBS.has(args[1])) {
    await platform.write(1, upgradeUsage(args[1]));
    return 0;
  }
  if (wantsServeHelp(args)) {
    await platform.write(1, serveHelpText(version));
    return 0;
  }
  const helpVerb = parseArgs(args).verb;
  if (await writeCallHelp(platform.write.bind(platform), version, args, helpVerb)) {
    return 0;
  }
  if (await writeLoginHelp(platform.write.bind(platform), version, args, helpVerb)) {
    return 0;
  }
  if (args[0] !== 'help' || !args.includes('--skill')) {
    await platform.write(1, helpText(version));
    return 0;
  }
  const skill = typeof MCPCAT_SKILL === 'string' ? MCPCAT_SKILL : undefined;
  if (!skill) {
    await platform.write(2, 'mcpcat help: this build has no skill\n');
    return EXIT_USAGE;
  }
  await platform.write(1, skill);
  return 0;
}

const NEEDS_NAME: Record<string, string> = {
  call: 'call requires a tool name',
  read: 'read requires a URI',
  prompt: 'prompt requires a name',
};

function missingClientArg(parsed: ParsedArgs): string | undefined {
  const verb = parsed.verb!;
  if (!parsed.toolName && Object.hasOwn(NEEDS_NAME, verb)) return NEEDS_NAME[verb];
  if (!parsed.target) return `${verb} requires a target`;
  return undefined;
}

function beforeSeparator(args: string[]): string[] {
  const end = args.indexOf('--');
  return end < 0 ? args : args.slice(0, end);
}

function eventsParsedArgs(ev: EventsArgs): ParsedArgs {
  return {
    verb: 'events',
    target: ev.target,
    toolName: undefined,
    toolArgs: [],
    dataArg: ev.dataArg,
    headers: ev.headers,
    protocolVersion: ev.protocolVersion,
    showSchema: false,
    showTs: false,
    tsBudget: undefined,
    jsonOutput: ev.json,
    rank: false,
    extendedRegex: false,
    inlineSource: undefined,
    serverTargets: [],
    allowShell: false,
    timeoutMs: ev.timeoutMs,
    memoryLimitMiB: undefined,
    verbose: ev.verbose,
    silent: ev.silent,
    noValidate: ev.noValidate,
    async: false,
    trailingCommand: undefined,
    respondArg: undefined,
    noInput: ev.noInput,
    roots: [],
    outputPath: undefined,
    events: ev,
    extra: ev.webhookSecret ? [ev.webhookSecret] : [],
  };
}

async function runEventsInvocation(
  platform: Platform,
  version: string,
  args: string[],
  features: Set<string>
): Promise<number> {
  if (!features.has('events')) {
    await platform.write(2, 'mcpcat: --list-events and --subscribe need --experimental events\n');
    return EXIT_USAGE;
  }
  const ev = parseEventsArgs(args);
  if (typeof ev === 'string') {
    await platform.write(2, sanitizeTerminal(`mcpcat: ${ev}\n${EVENTS_USAGE}\n`));
    return EXIT_USAGE;
  }
  if (ev.delivery === 'webhook' && !ev.webhookUnsubscribe) {
    try {
      ev.webhookSecret = await webhookSecret(platform, ev.webhookSecretFile);
    } catch (err) {
      await platform.write(2, sanitizeTerminal(`mcpcat: ${(err as Error).message}\n`));
      return EXIT_USAGE;
    }
  }
  return runClientVerb(platform, version, eventsParsedArgs(ev));
}

function ownArgsEnd(args: string[]): number {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return i;
    if (arg === '--experimental') i++;
    else if (arg.startsWith('-')) {
      if (args[i + 1] !== undefined && (EVENTS_VALUE_FLAGS.has(arg) || takesValue(arg))) i++;
    } else {
      positional.push(arg);
      if (positional[0] === 'serve') continue;
      if (positional.length >= resolveMaxPositional(positional)) return i + 1;
    }
  }
  return args.length;
}

const VERSION_FLAGS = new Set(['-V', '--version', '-v', '--verbose']);

async function printVersion(platform: Platform, version: string, lead: string[]): Promise<number> {
  await platform.write(1, `${version}\n`);
  const alone = lead.every((a) => VERSION_FLAGS.has(a));
  if (alone && (lead.includes('-v') || lead.includes('--verbose'))) {
    const names = Object.keys(EXPERIMENTAL_FEATURES);
    await platform.write(1, `experimental features (--experimental ${names.join(',')}):\n`);
    await platform.write(1, experimentalHelp(true));
  }
  return 0;
}

async function runInner(platform: Platform, version: string, argv: string[]): Promise<number> {
  const experimental = extractExperimental(argv, ownArgsEnd(argv));
  if (experimental.error) {
    await platform.write(2, sanitizeTerminal(`mcpcat: ${experimental.error}\n`));
    return EXIT_USAGE;
  }
  const args = experimental.args;
  const lead = beforeSeparator(args);
  if (lead.includes('--version') || lead.includes('-V')) {
    return printVersion(platform, version, lead);
  }

  if (lead.includes('--help') || lead.includes('-h') || args[0] === 'help') {
    return help(platform, version, args);
  }

  if (args.length === 0) {
    await platform.write(1, helpText(version));
    return 0;
  }

  if (isEventsInvocation(args, VERBS)) {
    return runEventsInvocation(platform, version, args, experimental.features);
  }

  const parsed = parseArgs(args);

  if (!parsed.verb) {
    await platform.write(2, 'mcpcat: no verb or target given\n');
    return 2;
  }

  if (parsed.verb in CONFIG_VERBS) {
    const disc = await dispatchDiscoveryVerb(platform, parsed, args);
    if (disc !== undefined) return disc;
    return dispatchConfigVerb(platform, parsed.verb, args, version);
  }

  const discResult = await dispatchDiscoveryVerb(platform, parsed, args);
  if (discResult !== undefined) return discResult;

  if (parsed.verb === 'login') {
    return runLogin(platform, withoutVerb(args, 'login'), parsed.timeoutMs, parsed.verbose);
  }

  if (parsed.verb === 'logout') {
    return runLogout(platform, withoutVerb(args, 'logout'), parsed.timeoutMs);
  }

  if (parsed.verb === 'serve') {
    return dispatchServeVerb(platform, args, version, experimental.features);
  }

  if (parsed.verb === 'task') return runTaskVerb(platform, version, parsed);

  if (
    parsed.verb === 'code' ||
    parsed.verb === 'grep' ||
    (parsed.verb === 'describe' && parsed.showTs)
  ) {
    return dispatchMultiTarget(platform, parsed, version);
  }
  if (!CLIENT_VERBS.has(parsed.verb)) {
    await platform.write(2, `mcpcat: unknown command '${parsed.verb}'\n`);
    return 2;
  }

  const missing = missingClientArg(parsed);
  if (missing) {
    await platform.write(2, `mcpcat: ${missing}\n`);
    return 2;
  }

  if (parsed.verb === 'complete' && !parseCompleteArgs(parsed.toolArgs)) {
    await writeErr(platform, parsed.jsonOutput, 'usage', COMPLETE_USAGE);
    return EXIT_USAGE;
  }

  return runClientVerb(platform, version, parsed);
}

async function runTaskVerb(
  platform: Platform,
  version: string,
  parsed: ParsedArgs
): Promise<number> {
  const sub = parsed.target;
  if ((sub !== 'get' && sub !== 'cancel') || parsed.toolArgs.length !== 2) {
    await writeErr(platform, parsed.jsonOutput, 'usage', TASK_USAGE);
    return EXIT_USAGE;
  }
  const [target, taskId] = parsed.toolArgs;
  return runClientVerb(platform, version, { ...parsed, target, toolName: sub, toolArgs: [taskId] });
}

function expandAndCollect(
  headers: Record<string, string>,
  env: Record<string, string | undefined>,
  extra: string[] = []
): { expanded: Record<string, string>; secrets: string[]; unset: string[] } {
  const secrets: string[] = [...extra];
  const result: Record<string, string> = {};
  const unset: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const missing = missingPlaceholders(v, env);
    if (missing.length > 0) {
      unset.push(...missing);
      continue;
    }
    result[k] = expandPlaceholders(v, env);
    secrets.push(...headerSecrets(k, v, env));
  }
  return { expanded: result, secrets, unset };
}

function classifyError(err: unknown): { code: number; kind: string; msg: string } {
  if (err instanceof InputRequiredError) {
    return { code: EXIT_INPUT_REQUIRED, kind: 'input_required', msg: err.requestJson };
  }
  if (err instanceof TransportRefusalError) {
    return { code: EXIT_CONNECTION, kind: 'connection', msg: err.reason };
  }
  if (err instanceof McpTimeoutError) {
    return { code: EXIT_TIMEOUT, kind: 'timeout', msg: err.message };
  }
  if (err instanceof McpAuthError) {
    return { code: EXIT_AUTH, kind: 'auth', msg: err.message };
  }
  if (err instanceof JerkSignInRequiredError || err instanceof JerkTimeoutError) {
    return { code: EXIT_AUTH, kind: 'auth', msg: err.message };
  }
  if (err instanceof JerkInvalidUrlError) {
    return { code: EXIT_USAGE, kind: 'error', msg: err.message };
  }
  if (err instanceof AuthStepUpError) {
    return { code: EXIT_AUTH, kind: 'auth', msg: err.report };
  }
  if (
    (err as Error).name === 'McpOAuthAuthorizationRequiredError' ||
    (err as Error).name === 'McpAuthRequiredError'
  ) {
    return { code: EXIT_AUTH, kind: 'auth', msg: (err as Error).message };
  }
  if (err instanceof McpcatError) {
    return { code: err.exitCode, kind: 'error', msg: err.message };
  }
  const msg = (err as Error).message ?? String(err);
  const name = (err as Error).name ?? '';
  if (
    name === 'McpTimeoutError' ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('Timeout')
  ) {
    return { code: EXIT_TIMEOUT, kind: 'timeout', msg };
  }
  return { code: EXIT_RPC_ERROR, kind: 'rpc_error', msg };
}

export async function resolveAuthProvider(
  platform: Platform,
  hasAuthHeader: boolean,
  url: string | undefined,
  target: string,
  config: MergedConfigSource,
  headers: Record<string, string>,
  timeoutMs: number | undefined,
  onCredentialObtained?: (secret: string) => void
): Promise<{ provider: AuthProvider | undefined; credentialSecrets: string[] } | undefined> {
  if (hasAuthHeader || !url) return undefined;
  const entry = config.entry(target);
  const oauth =
    entry && 'url' in entry.config ? (entry.config as { oauth?: McpOAuthConfig }).oauth : undefined;
  const name = entry ? target : `url:${new URL(url).origin}${new URL(url).pathname}`;
  const source = await createTokenSource(platform, name, timeoutMs);
  const inner = createMcpAuthProvider({
    name,
    serverUrl: url,
    source,
    oauth,
    platform,
    onCredentialObtained,
  });
  const provider = await placeholderAuthProvider({
    platform,
    name: entry ? target : undefined,
    url,
    headers,
    timeoutMs,
    inner,
    onCredentialObtained,
  });
  const credentialSecrets: string[] = [];
  const piStore = piStoreForSecrets(source);
  if (piStore) {
    const state = await piStore.loadWithoutLock(name, url);
    if (state?.tokens?.access_token) credentialSecrets.push(state.tokens.access_token);
    if (state?.tokens?.refresh_token) credentialSecrets.push(state.tokens.refresh_token);
    if (
      state?.clientInformation &&
      'client_secret' in state.clientInformation &&
      state.clientInformation.client_secret
    ) {
      credentialSecrets.push(state.clientInformation.client_secret as string);
    }
  }
  return { provider, credentialSecrets };
}

function classifyConnectionError(
  err: unknown,
  target: string,
  interrupted: boolean,
  platform: Pick<Platform, 'kind' | 'fetchMarksTransport'>,
  url: string | undefined
): { code: number; kind: string; msg: string } {
  if (err instanceof TransportRefusalError) {
    const hint =
      "in seven, reach the host via http://host.slicc.internal:<port>; in tests, enable the transport's hostLoopback";
    return {
      code: EXIT_CONNECTION,
      kind: 'connection',
      msg: `${err.reason} (${hint})`,
    };
  }
  if (
    err instanceof McpAuthError ||
    err instanceof AuthStepUpError ||
    err instanceof JerkSignInRequiredError ||
    err instanceof JerkTimeoutError ||
    err instanceof JerkInvalidUrlError ||
    err instanceof McpcatError
  ) {
    return classifyError(err);
  }
  if (
    (err as Error).name === 'McpOAuthAuthorizationRequiredError' ||
    (err as Error).name === 'McpAuthRequiredError'
  ) {
    return { code: EXIT_AUTH, kind: 'auth', msg: `unauthorized. Run: mcpcat login ${target}` };
  }
  if (interrupted) {
    return { code: EXIT_INTERRUPTED, kind: 'interrupted', msg: 'interrupted' };
  }
  const kernel =
    platform.kind === 'kernel'
      ? { url, marksTransport: platform.fetchMarksTransport === true }
      : undefined;
  const msg = transportHint(err, kernel) ?? `connection failed: ${(err as Error).message}`;
  return { code: EXIT_CONNECTION, kind: 'connection', msg };
}

function buildRoots(
  rootArgs: string[],
  isStdio: boolean,
  cwd: string
): { uri: string; name?: string }[] | undefined {
  const roots = rootArgs.map((r) => ({
    uri: r.startsWith('file://') ? r : `file://${r}`,
  }));
  if (roots.length === 0 && isStdio) {
    roots.push({ uri: `file://${cwd}` });
  }
  return roots.length > 0 ? roots : undefined;
}

async function loadRespondData(
  platform: Platform,
  respondArg: string | undefined,
  json: boolean
): Promise<{ data: Record<string, unknown> | undefined } | { exitCode: number }> {
  if (!respondArg) return { data: undefined };
  try {
    return { data: await readDataArg(platform, respondArg) };
  } catch (err) {
    await writeErr(
      platform,
      json,
      'usage',
      `invalid --respond argument: ${(err as Error).message}`
    );
    return { exitCode: EXIT_USAGE };
  }
}

async function handleInputRequired(
  platform: Platform,
  conn: McpConnection,
  err: InputRequiredError,
  respondData: Record<string, unknown> | undefined,
  json: boolean,
  redact: Redactor,
  noInput: boolean
): Promise<number> {
  const parsed2 = JSON.parse(err.requestJson) as Record<string, unknown>;
  const requestOut = sanitizeJson(JSON.stringify(redactDeep(parsed2, redact), null, 2));
  const inputReq = parseInputRequest((parsed2.result as Record<string, unknown>) ?? parsed2);
  if (!inputReq) {
    await platform.write(2, `${requestOut}\n`);
    return EXIT_INPUT_REQUIRED;
  }
  const isTty = !noInput && platform.kind === 'host' && platform.isatty(0) && platform.isatty(2);
  const elicitResult = await handleElicitation(platform, inputReq, isTty, respondData);
  if ('exitCode' in elicitResult) {
    await platform.write(2, `${requestOut}\n`);
    return EXIT_INPUT_REQUIRED;
  }
  try {
    const retryResult = await conn.callTool(
      parsed2.name as string,
      parsed2.arguments as Record<string, unknown>,
      { inputResponses: elicitResult.answers }
    );
    return renderCallResult(platform, retryResult, { json, redact });
  } catch (retryErr) {
    const e2 = classifyError(retryErr);
    await writeErrRedacted(platform, json, e2.kind, e2.msg, redact);
    return e2.code;
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: client dispatch with auth, redaction and error classification
async function runClientVerb(
  platform: Platform,
  version: string,
  parsed: ParsedArgs
): Promise<number> {
  const { expanded, secrets, unset } = expandAndCollect(parsed.headers, platform.env, parsed.extra);
  if (unset.length > 0) return refuseUnsetHeaders(platform, unset);
  const verbose = createVerboseLogger(platform, parsed.verbose);
  for (const s of secrets) verbose.secrets.add(s);
  const allSecrets = new Set(secrets);
  const redact = secretRedactor(allSecrets);
  const output = redactWrites(platform, redact);

  const timeoutMs = parsed.timeoutMs;
  const sigintController = new AbortController();
  let interrupted = false;
  let termExitCode = EXIT_INTERRUPTED;
  let activeConn: McpConnection | undefined;

  async function killTreeAndExit(exitCode: number): Promise<never> {
    interrupted = true;
    termExitCode = exitCode;
    sigintController.abort();
    if (activeConn) {
      try {
        await Promise.race([activeConn.close(), new Promise((r) => setTimeout(r, 3000))]);
      } catch {}
    }
    try {
      await Promise.race([killAllStdio(), new Promise((r) => setTimeout(r, 3000))]);
    } catch {}
    await releaseAllLocks().catch(() => {});
    platform.exit(exitCode);
  }

  await Promise.all([
    platform.onSignal?.('SIGINT', () => {
      interrupted = true;
      sigintController.abort();
    }),
    platform.onSignal?.('SIGTERM', () => void killTreeAndExit(143)),
    platform.onSignal?.('SIGHUP', () => void killTreeAndExit(129)),
  ]);

  const showProgress = !parsed.silent && (parsed.verbose || platform.isatty(2));
  const onProgress = (progress: number, total?: number, message?: string) => {
    if (!showProgress) return;
    const pct = total ? ` ${Math.round((progress / total) * 100)}%` : '';
    const msg = message ? ` ${message}` : '';
    output.write(2, sanitizeTerminal(`* progress:${pct}${msg}\n`)).catch(() => {});
  };

  const config = await MergedConfigSource.load(platform, { quiet: parsed.jsonOutput });
  const target = parsed.target === '__trailing__' ? '' : parsed.target!;
  let resolved;
  try {
    resolved = await resolveTarget(target, parsed.trailingCommand, config);
  } catch (err) {
    await writeErr(platform, parsed.jsonOutput, 'usage', (err as Error).message);
    return EXIT_USAGE;
  }

  const { headers: configHeaders, secrets: configSecrets } = expandConfigHeaders(
    platform,
    resolved.headers
  );
  for (const s of configSecrets) {
    allSecrets.add(s);
    verbose.secrets.add(s);
  }

  const mergedHeaders = { ...configHeaders, ...expanded };
  const hasAuthHeader = 'Authorization' in mergedHeaders;
  const authResolved = await resolveAuthProvider(
    platform,
    hasAuthHeader,
    resolved.url,
    target,
    config,
    { ...resolved.headers, ...mergedHeaders },
    timeoutMs,
    (secret) => {
      allSecrets.add(secret);
      verbose.secrets.add(secret);
    }
  );
  const authProvider = authResolved?.provider;
  if (authResolved?.credentialSecrets) {
    for (const s of authResolved.credentialSecrets) {
      allSecrets.add(s);
      verbose.secrets.add(s);
    }
  }

  const roots = buildRoots(parsed.roots, !!resolved.command, platform.cwd);

  let respondData: Record<string, unknown> | undefined;
  if (parsed.respondArg) {
    const loaded = await loadRespondData(platform, parsed.respondArg, parsed.jsonOutput);
    if ('exitCode' in loaded) return loaded.exitCode;
    respondData = loaded.data;
  }
  const isTty =
    !parsed.noInput && platform.kind === 'host' && platform.isatty(0) && platform.isatty(2);
  const onElicit = (params: Record<string, unknown>) =>
    answerElicitationRequest(output, params, isTty, respondData);

  let conn: McpConnection;
  try {
    conn = await connect(platform, {
      ...resolved,
      headers: mergedHeaders,
      protocolVersion: parsed.protocolVersion,
      version,
      timeoutMs,
      signal: sigintController.signal,
      verbose,
      authProvider,
      roots,
      redact,
      onElicit,
    });
    activeConn = conn;
  } catch (err) {
    if (resolved.command && isSpawnNotFound(err)) {
      await writeErrRedacted(
        platform,
        parsed.jsonOutput,
        'connection',
        `command not found: ${resolved.command}`,
        redact
      );
      return EXIT_CONNECTION;
    }
    const e = classifyConnectionError(err, target, interrupted, platform, resolved.url);
    if (e.code === EXIT_INTERRUPTED) {
      await platform.write(2, 'mcpcat: interrupted\n');
      return termExitCode;
    }
    await writeErrRedacted(platform, parsed.jsonOutput, e.kind, e.msg, redact);
    return e.code;
  }

  try {
    Object.assign(parsed, { signal: sigintController.signal, redact });
    const code = await runVerb(output, parsed, conn, redact, onProgress, respondData);
    if (interrupted) {
      await platform.write(2, 'mcpcat: interrupted\n');
      return termExitCode;
    }
    return code;
  } catch (err) {
    if (interrupted) {
      await platform.write(2, 'mcpcat: interrupted\n');
      return termExitCode;
    }
    if (err instanceof InputRequiredError) {
      return await handleInputRequired(
        output,
        conn,
        err,
        respondData,
        parsed.jsonOutput,
        redact,
        parsed.noInput
      );
    }
    if (err instanceof ElicitationRequiredError) {
      const out = sanitizeJson(JSON.stringify(redactDeep(err.request, redact), null, 2));
      await platform.write(2, `${out}\n`);
      return EXIT_INPUT_REQUIRED;
    }
    return await reportError(platform, parsed.jsonOutput, err, redact);
  } finally {
    await closeAndKillStdio(conn);
  }
}

async function closeAndKillStdio(conn: McpConnection): Promise<void> {
  try {
    await conn.close();
  } catch {}
  try {
    await killAllStdio();
  } catch {}
  await releaseAllLocks().catch(() => {});
}

async function writeErr(p: Platform, json: boolean, kind: string, msg: string): Promise<void> {
  if (json) await renderErrorJson(p, kind, msg);
  else await p.write(2, sanitizeTerminal(`mcpcat: ${msg}\n`));
}

async function writeErrRedacted(
  p: Platform,
  json: boolean,
  kind: string,
  msg: string,
  redact: Redactor
): Promise<void> {
  if (json) await renderErrorJson(p, kind, msg, undefined, undefined, redact);
  else await p.write(2, sanitizeTerminal(`mcpcat: ${redact(msg)}\n`));
}

async function reportError(
  platform: Platform,
  json: boolean,
  err: unknown,
  redact: Redactor
): Promise<number> {
  const e = classifyError(err);
  await writeErrRedacted(platform, json, e.kind, e.msg, redact);
  return e.code;
}

async function refuseUnsetHeaders(platform: Platform, unset: string[]): Promise<number> {
  await platform.write(
    2,
    `mcpcat: unset variable${unset.length > 1 ? 's' : ''} in -H: ${unset.join(', ')}\n`
  );
  return EXIT_USAGE;
}

function expandConfigHeaders(
  platform: Platform,
  headers: Record<string, string> | undefined
): { headers: Record<string, string> | undefined; secrets: string[] } {
  const warn = (msg: string) => void platform.write(2, `mcpcat: warning: ${msg}\n`).catch(() => {});
  return {
    headers: expandHeaders(headers, platform.env, warn),
    secrets: Object.entries(headers ?? {}).flatMap(([k, v]) => headerSecrets(k, v, platform.env)),
  };
}

function isSpawnNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'EACCES') return true;
  const msg = err.message;
  return msg.includes('ENOENT') || msg.includes('EACCES');
}
