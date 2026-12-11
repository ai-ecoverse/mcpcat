export default async function main(ctx) {
  const decoder = new TextDecoder();
  const reader = ctx.stdin.getReader();
  let input = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    input += decoder.decode(value, { stream: true });
  }
  const record = { argv: ctx.argv.slice(1), id: ctx.env.MCPCAT_EVENT_ID, input };
  await ctx.fs.writeFile(
    '/tmp/annotation-sink.json',
    new TextEncoder().encode(JSON.stringify(record))
  );
  return 0;
}
