import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerClient } from '../server/app-server-client.mjs';
import { DesktopBridge } from '../server/desktop-bridge.mjs';
import { HistoryReader } from '../server/history-reader.mjs';
import { ChatCreator } from '../server/chat-creator.mjs';

async function until(check, label) {
  const deadline = Date.now() + 14000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(80);
  }
  throw Error('Timed out: ' + label);
}

// Hold the model response open until the peer has steered. A second model
// request containing the marker proves delivery beyond the RPC acknowledgement.
function modelServer(inputs, releases) {
  return createServer(async (req, res) => {
    if (req.url.endsWith('/models')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const n = inputs.push(JSON.parse(body).input);
    const response = { id: `resp_${n}`, object: 'response', model: 'gpt-5.4', created_at: Math.floor(Date.now() / 1000), error: null };
    const msg = { id: `msg_${n}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Test marker', annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    emit('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    const item = { ...msg, status: 'in_progress', content: [] };
    emit('response.output_item.added', { item, output_index: 0 });
    emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'Test marker' });
    await new Promise(resolve => { releases.push(resolve); res.once('close', resolve); });
    if (res.destroyed) return;
    emit('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: 'Test marker' });
    emit('response.output_item.done', { item: msg, output_index: 0 });
    emit('response.completed', { response: { ...response, status: 'completed', output: [msg], usage: {
      input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
    } } });
    res.end();
  });
}

export async function verifySharedControl(t, fixture) {
  const binary = process.env.CODEX_LAN_TEST_BINARY;
  const parent = resolve(tmpdir());
  const home = await mkdtemp(join(parent, 'lan-shared-control-'));
  const workspace = join(home, 'test-workspace');
  const oldHome = process.env.CODEX_HOME;
  const inputs = [], releases = [];
  const server = modelServer(inputs, releases);
  let bridge;
  t.after(async () => {
    bridge?.close();
    for (const release of releases) release();
    server.closeAllConnections(); server.close();
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    assert.equal(dirname(resolve(home)), parent);
    assert.ok(home.startsWith(join(parent, 'lan-shared-control-')));
    // Windows can keep a temporary CLI plugin cache open after the worker
    // exits. Avoid recursive retries for each locked descendant.
    await delay(750);
    try { await rm(home, { recursive: true, force: true }); }
    catch (error) {
      if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
      t.diagnostic('Temporary desktop cache still in use; OS temp cleanup will reclaim it.');
    }
  });
  await mkdir(workspace);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  await writeFile(join(home, 'config.toml'), `model = "gpt-5.4"
model_provider = "isolated_test"
[features]
plugins = false
[model_providers.isolated_test]
name = "Local fixture"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
`);
  process.env.CODEX_HOME = home;
  const reader = new HistoryReader(binary, { sidebarReader: async () => ({}) });
  const chatCreator = new ChatCreator(binary);
  const base = await chatCreator.create({ cwd: workspace, name: 'Shared fixture' });
  bridge = new DesktopBridge([base], { historyReader: reader, allowSelectedChats: true, chatCreator,
    clientFactory: options => new AppServerClient({ ...options, binary, reader }) });
  await bridge.connect();
  assert.ok(bridge.client?.initialized);
  const { pc, mobile, mobileState, request, auth } = await fixture(t, bridge);
  const catalog = await pc('catalog');
  assert.equal(catalog.status, 200); assert.equal(catalog.data.canCreate, true);
  assert.equal((await pc('select', { threadId: base.id })).status, 200);
  const created = await pc('new', { baseThreadId: base.id, name: 'Bidirectional test' });
  assert.equal(created.status, 200, created.data.error);
  const threadId = created.data.id;
  assert.notEqual(threadId, base.id);
  const state = async () => (await pc('state', { threadId })).data.thread;
  assert.equal((await pc('select', { threadId })).status, 200);
  assert.equal((await request('POST', '/v1/select', { threadId }, auth)).status, 200);
  let expectedLastTurnId = '';
  const desktop = payload => pc('command', payload);
  for (const [start, control, marker] of [[desktop, mobile, 'from-phone'], [mobile, desktop, 'from-PC']]) {
    const previous = expectedLastTurnId, offset = inputs.length;
    await until(async () => {
      const row = await state();
      return row.ready && !row.runTransition && !row.activeTurnId && (row.turns.at(-1)?.id || '') === previous;
    }, 'idle shared chat');
    const started = await start({ threadId, op: 'start', expectedLastTurnId, text: 'Start isolated test' });
    assert.equal(started.status, 200, started.data.error);
    const turnId = await until(async () => {
      if (inputs.length === offset) return;
      const row = await mobileState(threadId);
      return row.sharedTurn && row.activeTurnId;
    }, 'stream on phone');
    assert.equal((await state()).activeTurnId, turnId);
    if (previous) assert.equal((await control({ threadId, turnId: previous, op: 'interrupt' })).status, 409);
    const receipt = await control({ threadId, turnId, op: 'steer', text: marker });
    assert.equal(receipt.status, 200, receipt.data.error);
    releases[offset]();
    await until(() => inputs.length >= offset + 2, 'steered model request');
    assert.ok(JSON.stringify(inputs[offset + 1]).includes(marker));
    const live = await state();
    assert.equal(live.activeTurnId, turnId);
    assert.equal(live.turns.length, previous ? 2 : 1);
    assert.ok(live.turns.at(-1).timeline.some(item => item.type === 'user' && item.text === marker));
    const stopped = await control({ threadId, turnId, op: 'interrupt' });
    assert.equal(stopped.status, 200, stopped.data.error);
    await until(async () => (await state()).turns.at(-1)?.status === 'interrupted', 'interrupted on PC');
    await until(async () => (await mobileState(threadId)).turns.at(-1)?.status === 'interrupted', 'interrupted on phone');
    await until(() => !bridge.client.runs.size, 'writer released');
    assert.equal(inputs.length, offset + 2);
    expectedLastTurnId = turnId;
  }
}
