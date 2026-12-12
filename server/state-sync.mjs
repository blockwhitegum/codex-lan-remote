import { createHash } from 'node:crypto';
export function prioritizeThreads(threads, selectedId) {
  const selected = selectedId || threads[0]?.id;
  return [...threads].sort((a, b) => Number(b.id === selected) - Number(a.id === selected)).map(thread => {
    if (thread.id === selected) return { ...thread, metadataOnly: false };
    // A queued draft is also private message content, even when the current
    // queue read has failed or the thread is temporarily unavailable.
    return { ...thread, metadataOnly: true, canQueueDesktop: false, queuedMessages: [],
      turns: (thread.turns || []).slice(-1).map(({ id, status, startedAtMs, failureReason }) =>
        ({ id, status, startedAtMs, failureReason })) };
  });
}

// Android caps a decoded HTTP response at 8 MiB. Budget the transcript in
// UTF-8, leaving space for controls, approvals and metadata about other chats.
const transcriptBudget = 5 * 1024 * 1024;
function previewTurn({ id, status, startedAtMs, failureReason, input, agentMessages }) {
  const last = agentMessages?.at(-1);
  return { id, status, startedAtMs, failureReason, previewOnly: true,
    input: typeof input === 'string' ? input.slice(0, 16000) : '',
    agentMessages: typeof last === 'string' ? [last.slice(-24000)] : [] };
}

// Keep only digests per authorized session, never copies of chat bodies.
export function mobileStateWindow(threads, previous, version, after) {
  const delta = !!previous && String(previous.version) === after;
  const signatures = new Map();
  const rows = threads.map(thread => {
    const turns = [], order = [], source = thread.turns || [];
    let remaining = transcriptBudget, limited = false;
    for (let i = source.length - 1; i >= 0; i--) {
      let turn = source[i], json = JSON.stringify(turn);
      remaining -= Buffer.byteLength(json);
      if (remaining < 0) {
        limited = true;
        if (order.length) break;
        // A single very large turn should not strand the entire conversation.
        turn = previewTurn(turn);
        json = JSON.stringify(turn);
      }
      const key = JSON.stringify([thread.id, turn.id]);
      const digest = createHash('sha256').update(json).digest('hex');
      signatures.set(key, digest);
      order.push(turn.id);
      if (!delta || previous.signatures.get(key) !== digest) turns.push(turn);
      if (limited) break;
    }
    return { ...thread, turns: turns.reverse(), ...(limited ? { historyLimited: true } : {}),
      ...(thread.metadataOnly ? {} : { turnOrder: order.reverse() }) };
  });
  return { payload: { sync: delta ? 'delta' : 'full', ...(delta ? { baseVersion: previous.version } : {}), threads: rows }, baseline: { version, signatures } };
}
