import './helpers/isolate.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'node:test';
import { download } from './helpers/download.mjs';

async function start(t, answers) {
  const requests = [];
  const server = createServer((request, response) => {
    const answer = answers[requests.length] ?? answers.at(-1);
    requests.push(request.url);
    if (answer === 'stall') return;
    response.writeHead(answer.status, { 'content-type': 'application/octet-stream' });
    response.end(answer.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { requests, url: `http://127.0.0.1:${server.address().port}/playwright-cli` };
}

it('abandons a stalled first attempt at its own timeout and retries within the deadline', async (t) => {
  const bytes = Buffer.from('pinned playwright-cli bytes');
  const { requests, url } = await start(t, ['stall', { status: 200, body: bytes }]);
  const started = Date.now();
  const got = await download(url, { deadline: 4000, timeout: 300, backoff: 50 });
  assert.deepEqual(got, bytes);
  assert.equal(requests.length, 2);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

it('reports how many attempts failed and why once every attempt is used up', async (t) => {
  const { requests, url } = await start(t, ['stall', { status: 503, body: 'busy' }]);
  await assert.rejects(
    download(url, { deadline: 4000, timeout: 300, attempts: 3, backoff: 50 }),
    (error) => {
      assert.equal(
        error.message,
        `downloading ${url} failed after 3 attempts: The operation was aborted due to timeout; HTTP 503; HTTP 503`
      );
      return true;
    }
  );
  assert.equal(requests.length, 3);
});
