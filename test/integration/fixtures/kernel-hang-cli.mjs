export default async function main(ctx) {
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) await ctx.signals.on(sig, () => {});
  if (ctx.argv[1]) await ctx.fs.writeFile(ctx.argv[1], `${ctx.pid}\n`);
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  return 0;
}
