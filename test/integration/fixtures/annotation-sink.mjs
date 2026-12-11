import { appendFileSync, readFileSync } from 'node:fs';

const input = readFileSync(0, 'utf8');
appendFileSync(
  process.env.ANNOTATION_SINK_LOG,
  `${JSON.stringify({
    argv: process.argv.slice(2),
    id: process.env.MCPCAT_EVENT_ID,
    name: process.env.MCPCAT_EVENT_NAME,
    input,
    env: Object.keys(process.env).sort(),
  })}\n`
);
if (process.env.ANNOTATION_SINK_STDERR) process.stderr.write(process.env.ANNOTATION_SINK_STDERR);
if (process.env.ANNOTATION_SINK_HANG) setTimeout(() => {}, 60_000);
else process.exit(Number(process.env.ANNOTATION_SINK_EXIT ?? 0));
