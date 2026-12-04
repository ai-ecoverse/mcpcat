import assert from 'node:assert/strict';

export async function download(
  url,
  { deadline = 60000, timeout = 20000, attempts = 5, backoff = 500 } = {}
) {
  const end = Date.now() + deadline;
  const failures = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, backoff * 2 ** attempt));
    const left = end - Date.now();
    if (left <= 0) break;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(Math.min(left, timeout)) });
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
