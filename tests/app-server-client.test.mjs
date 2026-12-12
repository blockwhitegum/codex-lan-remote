import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppServerClient, savedTurnBusy } from '../server/app-server-client.mjs';
import { HistoryReader } from '../server/history-reader.mjs';
import { DesktopBridge } from '../server/desktop-bridge.mjs';
import { summarizeThread } from '../server/thread-state.mjs';

const event = type => JSON.stringify({ type: 'event_msg', payload: { type } }) + '\n';

test('mobile turns show visible reasoning summaries before the item finishes', t => {
  const client = new AppServerClient({ controlThreadIds: [] });
  const run = { id: 'chat', items: new Map(), approvals: new Map(), rpc: { close() {} } };
  t.after(() => clearTimeout(run.finishTimer));
  let state;
  let updates = 0;
  client.on('threadState', ({ change }) => { state = change.conversationState; updates++; });
  const notify = (method, fields) => client.onMessage(run, {
    method, params: { threadId: 'chat', turnId: 'turn', ...fields },
  });
  const delta = (summaryIndex, text, fields = {}) => notify('item/reasoning/summaryTextDelta', {
    itemId: 'reasoning', summaryIndex, delta: text, ...fields,
  });

  notify('turn/started', { turn: { id: 'turn', status: 'inProgress', items: [] } });
  notify('item/started', { item: { id: 'reasoning', type: 'reasoning', summary: [], content: ['private'] } });
  delta(0, 'Checking');
  assert.equal(summarizeThread(state).activity.summary, 'Checking');
  delta(0, ' inputs');
  delta(1, 'Running checks');
  assert.equal(summarizeThread(state).activity.summary, 'Checking inputs\nRunning checks');

  const beforeIgnored = updates;
  delta(0, 'stale', { turnId: 'previous' });
  delta(2 ** 31, 'invalid index');
  notify('item/reasoning/textDelta', { itemId: 'reasoning', delta: 'private' });
  assert.equal(updates, beforeIgnored);

  notify('item/completed', { item: { id: 'reasoning', type: 'reasoning', summary: [], content: ['private'] } });
  assert.equal(summarizeThread(state).activity.summary, 'Checking inputs\nRunning checks');
  assert.doesNotMatch(JSON.stringify(state), /private/);
  notify('turn/completed', { turn: { id: 'turn', status: 'completed', items: [] } });
  assert.equal(summarizeThread(state).activity, undefined);
});

test('persisted turn checks ignore unrelated records and require a terminal lifecycle event', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-lan-turn-test-'));
  t.after(() => rm(directory, { recursive: true }));
  const file = join(directory, 'session.jsonl');
  const longItem = JSON.stringify({
    type: 'response_item',
    payload: { type: 'task_complete', text: 'large'.repeat(40000) },
  }) + '\n';
  const busy = event('task_complete') + event('task_started') + longItem;
  await writeFile(file, busy);
  assert.equal(await savedTurnBusy(file, Buffer.byteLength(busy)), true);

  const stopped = busy + event('turn_aborted');
  await writeFile(file, stopped);
  assert.equal(await savedTurnBusy(file, Buffer.byteLength(stopped)), false);

  const partial = stopped + '{"type":"event_msg"';
  await writeFile(file, partial);
  await assert.rejects(savedTurnBusy(file, Buffer.byteLength(partial)), /正在更新/);
});

test('a missing desktop pipe enables saved history sync without enabling writes for a running desktop turn', async t => {
  class FallbackClient extends EventEmitter {
    isAppServer = true;
    async connect() { this.initialized = true; }
    async discoverOwner() { return 'app-server'; }
    async followThread() {}
    close() {}
  }
  const fallback = new FallbackClient();
  let legacyClosed = false;
  const bridge = new DesktopBridge([{ id: 'local-chat' }], {
    clientFactory: () => ({
      async connect() { throw Object.assign(Error('Pipe missing'), { code: 'ENOENT' }); },
      close() { legacyClosed = true; },
    }),
    fallbackClientFactory: () => fallback,
  });
  t.after(() => bridge.close());
  await bridge.connect();
  assert.equal(legacyClosed, true);

  fallback.emit('savedState', {
    conversationId: 'local-chat', turns: [{ id: 'first', status: 'inProgress' }],
    ready: false, revision: 1,
  });
  assert.equal(bridge.snapshot()[0].historyReady, true);
  assert.equal(bridge.snapshot()[0].ready, false);
  await assert.rejects(bridge.command('local-chat', { op: 'start', text: 'next' }), /还在执行/);

  fallback.emit('savedState', {
    conversationId: 'local-chat', turns: [{ id: 'first', status: 'completed', agentMessages: ['done'] }],
    ready: true, revision: 2,
  });
  assert.equal(bridge.snapshot()[0].ready, true);
  assert.deepEqual(bridge.snapshot()[0].turns[0].agentMessages, ['done']);
  assert.equal(bridge.snapshot()[0].queueSupported, false);
});


test('an updated Store installation is resolved immediately before a new writer is spawned', async () => {
  const seen = [];
  const client = new AppServerClient({ controlThreadIds: ['test'], binary: 'removed',
    reader: { latestSavedTurnId: async () => 'last' },
    resolveBinary: async old => { seen.push(old); throw Error('resolver reached'); },
  });
  client.initialized = true;
  client.assertIdle = async () => ({ thread: {}, key: 'old' });
  await assert.rejects(client.startTurn('test', 'no send', { expectedLastTurnId: 'older' }), /新消息/);
  assert.deepEqual(seen, []);
  await assert.rejects(client.startTurn('test', 'no send', { expectedLastTurnId: 'last' }), /resolver reached/);
  assert.deepEqual(seen, ['removed']);
  assert.equal(client.runs.size, 0);
});

test('missing legacy files retain app-server history without granting write access or flooding polls', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mobile-saved-'));
  t.after(() => rm(directory, { recursive: true }));
  const reader = { savedThread: async () => ({ path: join(directory, 'gone.jsonl') }),
    turns: async () => [{id:'turn', agentMessages:['persisted']}], close() {} };
  const client = new AppServerClient({ reader, controlThreadIds: ['test'] });
  client.connect = async () => { client.initialized = true; };
  const bridge = new DesktopBridge([{ id: 'test' }], { clientFactory: () => client, historyReader: reader });
  t.after(() => bridge.close());
  await bridge.connect();
  const row = bridge.snapshot()[0];
  assert.equal(row.syncStatus, 'historyOnly');
  assert.equal(row.ready, false);
  assert.deepEqual(row.turns[0].agentMessages, ['persisted']);
  await assert.rejects(client.assertIdle('test'), /无法确认/);
  await bridge.openThread('test');
  await client.followThread('test');
  assert.equal(bridge.snapshot()[0].historyReady, true);
  assert.equal(bridge.snapshot()[0].revision, row.revision);
});

test('a saved desktop summary is read-only, belongs to this turn and disappears after completion', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mobile-progress-'));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, 'test.jsonl');
  const started = JSON.stringify({type:'event_msg',payload:{type:'task_started',turn_id:'turn'}}) + '\n';
  await writeFile(path, started);
  const reader = new HistoryReader();
  reader.connect = async () => {};
  reader.savedThread = async () => ({ path });
  let turnId = 'old';
  reader.request = async () => ({ data: [{ id: turnId, status: 'interrupted', items: [
    { type: 'reasoning', summary: ['verified progress'], content: ['private'] },
  ] }] });
  const client = new AppServerClient({ reader, controlThreadIds: ['test'] });
  client.connect = async () => { client.initialized = true; };
  const bridge = new DesktopBridge([{ id: 'test' }], { clientFactory: () => client, historyReader: reader });
  t.after(() => bridge.close());
  await bridge.connect();
  assert.equal(bridge.snapshot()[0].desktopActivity.summary, '');
  assert.equal(bridge.snapshot()[0].turns[0].status, 'interrupted');
  turnId = 'turn';
  await writeFile(path, started + '{}\n');
  await client.followThread('test');
  const row = bridge.snapshot()[0];
  assert.equal(row.syncStatus, 'desktopBusy');
  assert.equal(row.desktopActivity.summary, 'verified progress');
  assert.equal(row.turns[0].status, 'inProgress');
  assert.equal(row.ready, false);
  assert.equal(row.activeTurnId, '');
  assert.doesNotMatch(JSON.stringify(row), /private/);
  await assert.rejects(bridge.command('test', {op:'interrupt'}), /还在执行/);
  await writeFile(path, started + event('task_complete'));
  await client.followThread('test');
  assert.equal(bridge.snapshot()[0].desktopActivity, undefined);
  assert.equal(bridge.snapshot()[0].ready, true);
  await bridge.openThread('test');
  assert.equal(bridge.snapshot()[0].historyReady, true);
});

test('an incomplete local record preserves history but blocks a new turn until the file is stable', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mobile-tail-'));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, 'test.jsonl');
  await writeFile(path, event('task_complete') + '{');
  const reader = { savedThread: async () => ({ path }), turns: async () => [{id:'retained'}] };
  const client = new AppServerClient({ reader, controlThreadIds: ['test'] });
  t.after(() => client.close());
  const updates = [];
  client.on('savedState', state => updates.push(state));
  await client.followThread('test');
  await client.followThread('test');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].turns[0].id, 'retained');
  assert.equal(updates[0].ready, false);
  await assert.rejects(client.assertIdle('test'), /正在更新/);
  await writeFile(path, event('task_complete'));
  await client.followThread('test');
  assert.equal(updates.at(-1).ready, true);
});
