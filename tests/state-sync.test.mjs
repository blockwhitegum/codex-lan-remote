import test from 'node:test';
import assert from 'node:assert/strict';
import { mobileStateWindow } from '../server/state-sync.mjs';

const chat = turns => [{ id: 'test', turns }];

test('oversized multibyte history keeps the newest whole turns and renews their delta baseline', () => {
  const first = { id: 'a', input: '界'.repeat(1000000) };
  const second = { id: 'b', input: '界'.repeat(1000000) };
  const last = { id: 'c', input: 'last' };
  const { payload, baseline } = mobileStateWindow(chat([first, second, last]), null, 1, null);
  const row = payload.threads[0];
  assert.equal(row.historyLimited, true);
  assert.deepEqual(row.turnOrder, ['b','c']);
  assert.deepEqual(row.turns.map(t => t.id), row.turnOrder);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 8 * 1024 * 1024);
  const delta = mobileStateWindow(chat([first, last]), baseline, 2, '1').payload.threads[0];
  assert.deepEqual(delta.turnOrder, ['a','c']);
  assert.deepEqual(delta.turns.map(t => t.id), ['a']);
  assert.equal(delta.historyLimited, undefined);
});

test('one enormous turn gets a marked text preview without changing original data or control fields', () => {
  const turn = { id: 'latest', status: 'inProgress', input: 'test', agentMessages: ['visible'],
    timeline: [{ type: 'tool', output: 'x'.repeat(6 * 1024 * 1024) }] };
  const rows = chat([turn]);
  rows[0].activeTurnId = 'latest';
  const { payload, baseline } = mobileStateWindow(rows, null, 5, null);
  const row = payload.threads[0];
  assert.equal(row.historyLimited, true);
  assert.equal(row.turns[0].previewOnly, true);
  assert.equal(row.turns[0].timeline, undefined);
  assert.equal(row.activeTurnId, 'latest');
  assert.deepEqual(row.turns[0].agentMessages, ['visible']);
  assert.equal(turn.timeline.length, 1);
  assert.equal(mobileStateWindow(rows, baseline, 6, '5').payload.threads[0].turns.length, 0);
});
