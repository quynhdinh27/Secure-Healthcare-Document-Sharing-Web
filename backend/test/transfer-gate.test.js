const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { createTransferGate } = require('../src/transfer-gate');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startServer(t, options, handler) {
  const gate = createTransferGate(options);
  const app = express();
  app.use((request, _response, next) => {
    request.user = { id: request.get('x-user') ?? '1' };
    next();
  });
  app.get('/file', gate.enter, gate.hold(handler));
  app.use((_error, _request, response, _next) => response.status(500).end());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const get = (user = '1', init = {}) => fetch(`http://127.0.0.1:${server.address().port}/file`, {
    ...init, headers: { 'x-user': user },
  });
  return { gate, get };
}

async function untilIdle(gate) {
  for (let attempt = 0; attempt < 100 && gate.stats().active + gate.stats().waiting; attempt += 1) await wait(10);
  assert.deepEqual(gate.stats(), { active: 0, waiting: 0, users: 0 });
}

test('a burst waits in line and never runs more transfers than allowed', async (t) => {
  let running = 0;
  let peak = 0;
  const { gate, get } = await startServer(t, { maxActive: 3 }, async (_request, response) => {
    running += 1;
    peak = Math.max(peak, running);
    await wait(15);
    running -= 1;
    response.send('ok');
  });
  const responses = await Promise.all(Array.from({ length: 15 }, () => get()));
  assert.deepEqual(new Set(responses.map(({ status }) => status)), new Set([200]));
  assert.equal(peak, 3);
  await untilIdle(gate);
});

test('one account cannot take the whole line', async (t) => {
  let finish;
  const blocked = new Promise((resolve) => { finish = resolve; });
  const { gate, get } = await startServer(t, { maxActive: 1, maxPerUser: 2 }, async (_request, response) => {
    await blocked;
    response.send('ok');
  });
  const first = [get('1'), get('1')];
  while (gate.stats().active + gate.stats().waiting < 2) await wait(5);
  const refused = await get('1');
  assert.equal(refused.status, 429);
  assert.deepEqual(await refused.json(), { code: 'TOO_MANY_CONCURRENT_TRANSFERS' });
  const other = get('2');
  finish();
  assert.deepEqual((await Promise.all([...first, other])).map(({ status }) => status), [200, 200, 200]);
  await untilIdle(gate);
});

test('a full or slow line answers 503 with Retry-After', async (t) => {
  let finish;
  const blocked = new Promise((resolve) => { finish = resolve; });
  const { gate, get } = await startServer(t, { maxActive: 1, maxWaiting: 1, waitMs: 40 }, async (_request, response) => {
    await blocked;
    response.send('ok');
  });
  const running = get();
  while (gate.stats().active < 1) await wait(5);
  const queued = get();
  while (gate.stats().waiting < 1) await wait(2);
  const full = await get();
  assert.equal(full.status, 503);
  assert.equal(full.headers.get('retry-after'), '5');
  assert.deepEqual(await full.json(), { code: 'TRANSFERS_BUSY' });
  assert.equal((await queued).status, 503);
  finish();
  assert.equal((await running).status, 200);
  await untilIdle(gate);
});

test('a client that leaves keeps the slot until the handler has let go of the file', async (t) => {
  let finish;
  const blocked = new Promise((resolve) => { finish = resolve; });
  const { gate, get } = await startServer(t, { maxActive: 1 }, async (_request, response) => {
    await blocked;
    if (!response.destroyed) response.send('ok');
  });
  const running = new AbortController();
  const queued = new AbortController();
  const first = assert.rejects(get('1', { signal: running.signal }), { name: 'AbortError' });
  while (gate.stats().active < 1) await wait(5);
  const second = assert.rejects(get('1', { signal: queued.signal }), { name: 'AbortError' });
  while (gate.stats().waiting < 1) await wait(5);
  queued.abort();
  while (gate.stats().waiting > 0) await wait(5);
  running.abort();
  await Promise.all([first, second]);
  await wait(30);
  assert.equal(gate.stats().active, 1);
  finish();
  await untilIdle(gate);
});

test('a failing handler releases its slot', async (t) => {
  const { gate, get } = await startServer(t, { maxActive: 1 }, async () => { throw new Error('storage down'); });
  assert.equal((await get()).status, 500);
  assert.equal((await get()).status, 500);
  await untilIdle(gate);
});
