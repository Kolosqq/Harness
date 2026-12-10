import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createGpuGate, startInferenceGateway } from '../lib/ollama-gateway.mjs';
import { createResourceSampler, parseNvidiaResources } from '../lib/pc-resources.mjs';

test('samples CPU deltas and handles missing NVIDIA metrics without guessing', async () => {
  let clock = 1000;
  let cpu = { idle: 500, total: 900 };
  let queryCount = 0;
  const sampler = createResourceSampler({
    now: () => clock,
    readCpu: () => cpu,
    readGpu: async () => {
      queryCount++;
      return parseNvidiaResources('31, 24576, 32607\r\n');
    },
  });
  cpu = { idle: 525, total: 1000 };
  const [first, second] = await Promise.all([sampler(), sampler()]);
  assert.equal(first, second);
  assert.equal(first.cpu, 75);
  assert.equal(first.gpu.percent, 31);
  assert.equal(first.gpu.usedBytes, 24 * 1024 ** 3);
  assert.equal(parseNvidiaResources('[N/A], 2048, 4096'), undefined);
  assert.equal(await sampler(), first);
  assert.equal(queryCount, 1);
  clock += 1900;
  await sampler();
  assert.equal(queryCount, 2);
});

test('keeps image work and model changes exclusive against inference', () => {
  const gate = createGpuGate();
  const first = gate.acquire('llama');
  const second = gate.acquire('llama');
  assert.equal(gate.acquire('llama', true), undefined);
  assert.equal(gate.acquire('image', true), undefined);
  assert.equal(gate.acquire('ollama'), undefined);
  first();
  assert.equal(gate.active('llama'), true);
  second();
  second();
  const image = gate.acquire('image', true);
  assert.equal(gate.acquire('llama'), undefined);
  image();
  const unload = gate.acquire('llama', true);
  assert.ok(unload);
  unload();
});

test('keeps temperature optional and prefers NVIDIA over other monitors', async () => {
  let clock = 2000;
  let count = 0;
  const sample = createResourceSampler({
    now: () => clock, readCpu: () => ({ idle: 0, total: 100 }),
    readGpu: async () => parseNvidiaResources('19, 1024, 32607, 42, [N/A]'),
    readTemperatures: async () => { count++; return { cpu: 63.3, gpu: 55, vram: 68, ram: 0 }; },
  });
  const first = await sample();
  assert.equal(first.cpuTemperature, 63);
  assert.equal(first.gpu.temperature, 42);
  assert.equal(first.gpu.memoryTemperature, 68);
  assert.equal(first.ram.temperature, undefined);
  assert.equal(parseNvidiaResources('19, 1024, 32607, 43').temperature, 43);
  clock += 2100;
  await sample();
  assert.equal(count, 1);
  clock += 10_000;
  await sample();
  assert.equal(count, 2);
});

test('gateway authenticates requests, streams output and releases the inference lease', async (t) => {
  const token = 'a'.repeat(64);
  const gate = createGpuGate();
  let activity = 0;
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer private-engine');
    assert.equal(req.url, '/v1/chat/completions');
    for await (const _chunk of req) { /* Consume the prompt before sending output. */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: first\n\n');
    setTimeout(() => res.end('data: [DONE]\n\n'), 100);
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const server = await startInferenceGateway({
    port: 0, token, gate, kind: 'llama',
    runtime: { port: upstream.address().port, apiKey: 'private-engine' },
    beforeText: () => { activity++; }, ensureReady: () => {},
  });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(origin + '/api/tags')).status, 401);
  assert.equal((await fetch(origin + '/api/tags', { headers: { ...headers, Origin: 'https://example.test' } })).status, 401);
  assert.equal((await fetch(origin + '/api/pull', { method: 'POST', headers })).status, 404);
  const release = gate.acquire('image', true);
  const send = () => fetch(origin + '/v1/chat/completions', { method: 'POST', headers, body: '{}' });
  assert.equal((await send()).status, 409);
  release();
  const stream = await send();
  assert.equal(gate.active('llama'), true);
  assert.equal(gate.acquire('image', true), undefined);
  assert.equal(await stream.text(), 'data: first\n\ndata: [DONE]\n\n');
  assert.equal(activity, 1);
  assert.equal(gate.active('llama'), false);
});

test('the llama gateway never starts GPU work for inventory requests', async (t) => {
  const token = 'f'.repeat(64);
  const gate = createGpuGate();
  let starts = 0;
  const gateway = await startInferenceGateway({
    port: 0, token, gate, kind: 'llama', runtime: { port: 1 }, allowDiscovery: false,
    beforeText: () => {}, ensureReady: () => { starts++; },
  });
  t.after(() => gateway.close());
  const release = gate.acquire('image', true);
  try {
    const result = await fetch(`http://127.0.0.1:${gateway.port}/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(result.status, 404);
    assert.equal(starts, 0);
  } finally { release(); }
});

test('disconnecting the only caller cancels cold model startup', async (t) => {
  const token = 'e'.repeat(64);
  const gate = createGpuGate();
  const controller = new AbortController();
  let observeStart;
  let observeCancel;
  const started = new Promise((resolve) => { observeStart = resolve; });
  const cancelled = new Promise((resolve) => { observeCancel = resolve; });
  const gateway = await startInferenceGateway({
    port: 0, token, gate, kind: 'llama', runtime: { port: 1 }, beforeText: () => {},
    ensureReady: (signal) => new Promise((_resolve, reject) => {
      observeStart();
      signal.addEventListener('abort', () => { observeCancel(); reject(signal.reason); }, { once: true });
    }),
  });
  t.after(() => gateway.close());
  const pending = fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}', signal: controller.signal,
  });
  pending.catch(() => {});
  await started;
  assert.equal(gate.active('llama'), true);
  controller.abort();
  await assert.rejects(pending, (reason) => reason.name === 'AbortError');
  await cancelled;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.active('llama'), false);
});
