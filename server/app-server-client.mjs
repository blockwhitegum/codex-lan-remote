import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { resolveDesktopBinary } from './desktop-binary.mjs';

const approvalMethods = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
]);
const lifecycleEvents = new Set(['task_started', 'task_complete', 'turn_aborted']);
const lifecycle = /"type"\s*:\s*"(task_started|task_complete|turn_aborted)"/;
const readBlockSize = 64 * 1024;
const maxLifecycleScan = 16 * 1024 * 1024;
const busyMessage = '电脑上的这一轮还在执行，请等它完成后再从手机续发';
const maxSummaryParts = 32;
const maxSummaryLength = 2400;

function input(text) {
  return [{ type: 'text', text, text_elements: [] }];
}

function recordItem(items, item) {
  if (item.type !== 'reasoning') {
    items.set(item.id, item);
    return;
  }
  const summary = Array.isArray(item.summary)
    ? item.summary.slice(0, maxSummaryParts).map(part => typeof part === 'string' ? part.slice(0, maxSummaryLength) : '')
    : [];
  // Some snapshots omit a summary that the server has already streamed.
  items.set(item.id, {
    id: item.id,
    type: 'reasoning',
    summary: summary.some(Boolean) ? summary : items.get(item.id)?.summary ?? [],
  });
}

function appendReasoningSummary(items, { itemId, summaryIndex, delta }) {
  if (typeof itemId !== 'string' || !itemId || !Number.isInteger(summaryIndex) || summaryIndex < 0 || summaryIndex >= maxSummaryParts
    || typeof delta !== 'string' || !delta) return false;
  const item = items.get(itemId);
  if (item && item.type !== 'reasoning') return false;
  const summary = item?.summary.slice() ?? [];
  const previous = summary[summaryIndex] ?? '';
  const additional = delta.slice(0, maxSummaryLength - previous.length);
  if (!additional) return false;
  summary[summaryIndex] = previous + additional;
  items.set(itemId, { id: itemId, type: 'reasoning', summary });
  return true;
}

function classifyHistoryLine(line) {
  if (!lifecycle.test(line)) return null;
  try {
    const { type, payload } = JSON.parse(line);
    if (type !== 'event_msg' || !lifecycleEvents.has(payload?.type)) return null;
    return { type: payload.type, turnId: typeof payload.turn_id === 'string' ? payload.turn_id : undefined };
  } catch {
    return null;
  }
}

// The read-only server can reconstruct another process's unfinished turn as
// interrupted. Check the persisted lifecycle too, so it cannot be resumed early.
export async function savedTurnBusy(path, size) {
  return (await savedLifecycle(path, size))?.type === 'task_started';
}

async function savedLifecycle(path, size) {
  const file = await open(path, 'r');
  try {
    const end = Math.max(0, size - maxLifecycleScan);
    let suffix = Buffer.alloc(0);
    for (let cursor = size; cursor > end;) {
      const position = Math.max(end, cursor - readBlockSize);
      const buffer = Buffer.alloc(cursor - position);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (bytesRead !== buffer.length) throw Error('会话历史正在更新，请稍后再试');
      if (cursor === size && buffer.at(-1) !== 10) throw Error('会话历史正在更新，请稍后再试');
      const bytes = Buffer.concat([buffer, suffix]);
      let lineEnd = bytes.length;
      for (let i = bytes.length - 1; i >= 0; i--) {
        if (bytes[i] !== 10) continue;
        const event = classifyHistoryLine(bytes.toString('utf8', i + 1, lineEnd));
        if (event) return event;
        lineEnd = i;
      }
      suffix = bytes.subarray(0, lineEnd);
      cursor = position;
    }
    if (end > 0) throw Error('暂时无法确认上一轮是否已结束');
    return classifyHistoryLine(suffix.toString('utf8'));
  } finally {
    await file.close();
  }
}

async function assertUnprivileged() {
  if (process.platform !== 'win32') throw Error('此手机连接后端仅支持 Windows');
  const script = '[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)';
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', script,
  ], { windowsHide: true, timeout: 5000 });
  if (stdout.trim() !== 'False') throw Error('App Server 手机后端需要以普通用户权限运行');
}

class AppServerRun extends EventEmitter {
  constructor(binary) {
    super();
    this.sequence = 0;
    this.pending = new Map();
    this.child = spawn(binary, ['app-server', '--listen', 'stdio://'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child.stdin.on('error', () => {});
    this.child.once('error', () => this.finish(Error('无法启动 Codex 进程，请检查桌面版是否正在更新')));
    this.child.once('exit', () => this.finish());
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      try {
        const row = JSON.parse(line);
        if (row.method) {
          this.emit('message', row);
          return;
        }
        const pending = this.pending.get(row.id);
        if (!pending) return;
        this.pending.delete(row.id);
        clearTimeout(pending.timer);
        if (row.error) {
          // Map the writer conflict without exposing provider URLs or input.
          const writerHeld = pending.method === 'thread/resume'
            && /already has (an active|a live local) writer/i.test(row.error.message || '');
          pending.reject(writerHeld
            ? Object.assign(Error('桌面仍占用这个聊天，请选择原会话排队、等待释放或新建分支'), { code: 'WRITER_HELD' })
            : Error('Codex App Server 未接受 ' + pending.method + ' 请求，请检查电脑端的模型配置和权限'));
        } else {
          pending.resolve(row.result);
        }
      } catch {
        // Ignore non-protocol output and keep the stream available.
      }
    });
  }

  async connect() {
    await this.request('initialize', {
      clientInfo: { name: 'codex_lan_app_server', version: '0.5.0' },
      capabilities: { experimentalApi: true },
    });
    this.write({ method: 'initialized' });
  }

  write(value) {
    if (this.ended || !this.child.stdin.writable) throw Error('App Server 连接已断开');
    this.child.stdin.write(JSON.stringify(value) + '\n');
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error('App Server 确认超时，请刷新状态后再试'));
      }, 20000);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  finish(error = Error('App Server 连接已断开')) {
    if (this.ended) return;
    this.ended = true;
    this.lines?.close();
    this.child.stdin.end();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.emit('ended');
  }

  close() {
    this.finish();
    const timer = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    }, 1500);
    timer.unref();
  }
}

export class AppServerClient extends EventEmitter {
  isAppServer = true;
  initialized = false;

  constructor({ binary, reader, controlThreadIds, resolveBinary = resolveDesktopBinary,
    queueClient = binary => new AppServerRun(binary) }) {
    super();
    this.resolveBinary = resolveBinary;
    this.queueClient = queueClient;
    this.queueWrites = new Map();
    this.binary = binary;
    this.reader = reader;
    this.controlThreadIds = new Set(controlThreadIds);
    this.watched = new Map();
    this.runs = new Map();
    this.settings = new Map();
    this.revision = 0;
  }

  async connect() {
    await assertUnprivileged();
    this.binary = await this.resolveBinary(this.binary);
    await this.reader.connect();
    this.initialized = true;
    this.timer = setInterval(() => {
      for (const [id, entry] of this.watched) {
        if (!entry.loading && !this.runs.has(id)) void this.refresh(id, entry).catch(() => {});
      }
    }, 3000);
    this.timer.unref();
  }

  enableThreadControl(id) {
    this.controlThreadIds.add(id);
  }

  async discoverOwner() {
    if (!this.initialized) throw Error('App Server 尚未就绪');
    return 'local-app-server';
  }

  async followThread(id) {
    if (!this.watched.has(id)) this.watched.set(id, {});
    const entry = this.watched.get(id);
    entry.queueCheckedAt = 0;
    await this.refresh(id, entry);
  }

  unfollowThread(id) {
    this.watched.delete(id);
    if (!this.runs.has(id)) this.settings.delete(id);
  }

  async readSaved(id, { allowHistoryOnly = false } = {}) {
    const thread = await this.reader.savedThread(id);
    if (thread?.path?.endsWith('.jsonl')) {
      try {
        const info = await stat(thread.path);
        return { thread, info, key: info.mtimeMs + ':' + info.size };
      } catch (error) {
        if (error.code !== 'ENOENT') throw Error('无法核实本地会话状态，请稍后重试');
      }
    }
    // The current desktop can serve turns from its own storage even when a
    // legacy rollout path no longer exists. Never infer write access from that.
    if (allowHistoryOnly && thread) return { thread };
    throw Error('无法确认本地会话状态，请先重新同步');
  }

  async refreshQueue(id, entry, force = false) {
    if (!this.initialized || !this.reader.desktopQueue || !this.controlThreadIds.has(id) ||
      this.watched.get(id) !== entry || this.runs.has(id)) return;
    // Queue state is independent of rollout changes (including a phone reconnect).
    if (!force && !entry.queueMessages?.length && !entry.busy && Date.now() - entry.queueCheckedAt < 30000) return;
    entry.queueCheckedAt = Date.now();
    const sequence = entry.queueVersion = (entry.queueVersion || 0) + 1;
    let queue;
    try { queue = await this.reader.desktopQueue(id); }
    catch { /* Older versions can still synchronize and start ordinary turns. */ }
    if (this.watched.get(id) !== entry || this.runs.has(id) || sequence !== entry.queueVersion) return;
    this.publishQueue(id, entry, Array.isArray(queue?.messages), queue?.messages ?? entry.queueMessages ?? []);
  }

  publishQueue(id, entry, available, messages) {
    if (this.watched.get(id) !== entry) return;
    if (entry.queueAvailable === available && JSON.stringify(entry.queueMessages) === JSON.stringify(messages)) return;
    entry.queueAvailable = available;
    entry.queueMessages = messages;
    this.emit('desktopQueue', { conversationId: id, available, messages });
  }

  // Append to the supported persistent queue, never take over the desktop's
  // turn. In particular do NOT resume, start, steer or retry on a lost receipt.
  async changeDesktopQueue(id, command) {
    const entry = this.watched.get(id);
    if (!this.initialized || !this.controlThreadIds.has(id) || !entry?.queueAvailable || !entry.queueVerified || this.runs.has(id)) {
      throw Error('此会话暂不支持原会话排队，请重新同步');
    }
    if (this.queueWrites.has(id)) throw Error('正在更新队列，请稍后再试');
    const add = command.op === 'queue';
    if (!add && command.op !== 'queue-remove') throw Error('无效的排队操作');
    if (add && (typeof command.text !== 'string' || !command.text.trim() || command.text.length > 16000)) throw Error('消息应为 1–16000 字符');
    this.queueWrites.set(id, null);
    let rpc, awaitingReceipt = false;
    try {
      const binary = await this.resolveBinary(this.binary);
      if (!this.initialized) throw Error('手机连接已停止');
      rpc = this.queueClient(binary);
      this.queueWrites.set(id, rpc);
      await rpc.connect();
      const queue = await this.reader.desktopQueue(id);
      if (add) {
        if (queue.full) throw Error('原会话队列已满，请等待或移出部分消息');
        const { thread, info } = await this.readSaved(id);
        const lifecycle = await savedLifecycle(thread.path, info.size);
        const last = await this.reader.latestSavedTurnId(id) || '';
        if (command.expectedLastTurnId !== last || (lifecycle?.type === 'task_started' && lifecycle.turnId && lifecycle.turnId !== last)) {
          throw Error('原会话已有新消息，请同步核对后再排队');
        }
      } else if (!queue.messages.some(message => message.id === command.messageId)) {
        throw Error('消息已开始执行或已移出队列，请同步核对');
      }
      if (!this.initialized || this.watched.get(id) !== entry || this.runs.has(id) || !entry.queueVerified || !entry.queueAvailable) {
        throw Error('会话状态已变化，请同步核对');
      }
      awaitingReceipt = true;
      if (!add) {
        const result = await rpc.request('thread/queue/delete', { threadId: id, queuedSubmissionId: command.messageId });
        awaitingReceipt = false;
        if (result?.deleted !== true) throw Error('消息未移出，可能已经开始执行');
        entry.queueVersion++;
        this.publishQueue(id, entry, true, queue.messages.filter(item => item.id !== command.messageId));
        return { accepted: true };
      }
      const clientUserMessageId = 'lan-' + randomUUID();
      const result = await rpc.request('thread/queue/add', {
        threadId: id, clientUserMessageId, input: input(command.text),
      });
      const queuedSubmission = result?.queuedSubmission;
      if (!queuedSubmission?.id || queuedSubmission.clientUserMessageId !== clientUserMessageId) throw Error('排队回执不完整');
      awaitingReceipt = false;
      // Publish the acknowledged draft before releasing the command lock. A
      // subsequent normal send must not jump ahead of a slow list refresh.
      entry.queueVersion++;
      this.publishQueue(id, entry, true, [...queue.messages, { id: queuedSubmission.id, prompt: command.text }]);
      return { accepted: true, queued: true, messageId: queuedSubmission.id };
    } catch (error) {
      if (awaitingReceipt) throw Error('未收到完整的队列回执，请先同步核对队列和对话，避免重复提交');
      throw error;
    } finally {
      rpc?.close();
      this.queueWrites.delete(id);
      void this.refreshQueue(id, entry, true);
    }
  }

  async refresh(id, entry) {
    if (entry.loading || this.runs.has(id)) return;
    entry.loading = true;
    try {
      const { thread, info, key } = await this.readSaved(id, { allowHistoryOnly: true });
      const active = thread.status?.type === 'active';
      if (info && key === entry.key && active === entry.active) return;
      let lifecycle, verified = false;
      if (info) {
        try { lifecycle = await savedLifecycle(thread.path, info.size); verified = true; }
        catch { /* A partial record or a large tail must not hide the saved transcript. */ }
      }
      const busy = active || lifecycle?.type === 'task_started';
      const progress = busy ? { turnId: lifecycle?.type === 'task_started' ? lifecycle.turnId : undefined } : undefined;
      const turns = await this.reader.turns(id, { progress });
      const after = info && await stat(thread.path);
      if (this.watched.get(id) !== entry || this.runs.has(id)) return;
      const changing = info && (after.size !== info.size || after.mtimeMs !== info.mtimeMs);
      // Publish a useful read-only window even during sustained writes. Retry
      // on the next tick, never mark a changing/unknown snapshot writable.
      const syncStatus = busy ? 'desktopBusy' : changing ? 'syncing' : !verified ? 'historyOnly' : 'ready';
      if (!verified) {
        const digest = createHash('sha256').update(JSON.stringify([syncStatus, turns, progress])).digest('hex');
        if (entry.key === digest) return;
        entry.key = digest;
      } else entry.key = changing ? undefined : key;
      entry.active = active;
      entry.busy = busy;
      entry.failed = false;
      // A queue/list response alone does not verify the selected turn. Never
      // permit an older history window to target a newly started task.
      entry.queueVerified = verified && (syncStatus === 'ready' || (busy && !!turns.at(-1)?.id &&
        (!progress.turnId || progress.turnId === turns.at(-1).id)));
      this.emit('savedState', { conversationId: id, turns, cwd: thread.cwd, ready: syncStatus === 'ready',
        queueVerified: entry.queueVerified, syncStatus, desktopActivity: busy ? { label: '电脑正在处理 · 已保存的进度', summary: progress.summary || '' } : undefined,
        revision: ++this.revision });
    } catch (error) {
      entry.key = undefined;
      if (!entry.failed && this.watched.get(id) === entry && !this.runs.has(id)) {
        entry.failed = true;
        entry.queueVerified = false;
        this.emit('savedStateUnavailable', id);
      }
      throw error;
    } finally {
      entry.loading = false;
      if (!entry.failed) await this.refreshQueue(id, entry);
    }
  }

  async assertIdle(id) {
    const { thread, info, key } = await this.readSaved(id);
    if (thread.status?.type === 'active' || await savedTurnBusy(thread.path, info.size)) throw Error(busyMessage);
    const after = await stat(thread.path);
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      throw Error('桌面聊天刚更新，请刷新后再续发');
    }
    return { thread, key };
  }

  publish(run) {
    this.emit('threadState', {
      conversationId: run.id,
      change: {
        type: 'snapshot',
        revision: ++this.revision,
        conversationState: {
          id: run.id,
          cwd: run.cwd,
          latestThreadSettings: run.settings,
          threadRuntimeStatus: { type: run.turn?.status === 'inProgress' ? 'active' : 'idle' },
          turns: run.turn ? [{ ...run.turn, turnId: run.turn.id,
            turnStartedAtMs: run.turn.startedAt ? run.turn.startedAt * 1000 : run.startedAt,
            items: [...run.items.values()] }] : [],
          requests: [...run.approvals.values()],
        },
      },
    });
  }

  onMessage(run, message) {
    const { method, params = {}, id } = message;
    if (id !== undefined) {
      if (approvalMethods.has(method) && params.threadId === run.id && typeof params.turnId === 'string') {
        // The first item notification may follow the approval request.
        if (params.itemId && !run.items.has(params.itemId)) {
          const type = method.includes('commandExecution') ? 'commandExecution'
            : method.includes('fileChange') ? 'fileChange' : 'userInput';
          run.items.set(params.itemId, { id: params.itemId, type, status: 'inProgress' });
        }
        run.approvals.set(String(id), { id: String(id), rpcId: id, method, params });
        this.publish(run);
      } else {
        run.rpc.write({ id, error: { code: -32601, message: 'Request unsupported by the mobile client' } });
      }
      return;
    }
    if (params.threadId !== run.id) return;
    if (method === 'turn/started' || method === 'turn/completed') {
      if (!params.turn?.id || run.turn && run.turn.id !== params.turn.id) return;
      run.turn = params.turn;
      for (const item of run.turn.items || []) recordItem(run.items, item);
      if (method === 'turn/completed') {
        clearTimeout(run.stopTimer);
        run.approvals.clear();
        // Finished history is persisted by the server. Let the next refresh
        // reload it from disk before another run can start.
        run.finishTimer = setTimeout(() => run.rpc.close(), 600);
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      recordItem(run.items, params.item);
    } else if (method === 'item/reasoning/summaryTextDelta') {
      if (run.turn?.status !== 'inProgress' || params.turnId !== run.turn.id
        || !appendReasoningSummary(run.items, params)) return;
    } else if (method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta') {
      const agent = method === 'item/agentMessage/delta';
      const field = agent ? 'text' : 'aggregatedOutput';
      const item = run.items.get(params.itemId) || { id: params.itemId, type: agent ? 'agentMessage' : 'commandExecution' };
      run.items.set(params.itemId, { ...item, [field]: ((item[field] || '') + params.delta).slice(0, 64000) });
    } else if (method === 'serverRequest/resolved') {
      run.approvals.delete(String(params.requestId));
    } else {
      return;
    }
    this.publish(run);
  }

  async startTurn(id, text, { expectedLastTurnId } = {}) {
    if (!this.initialized || !this.controlThreadIds.has(id)) throw Error('此聊天未授权续发');
    if (this.runs.has(id) || this.queueWrites.has(id)) throw Error('这一轮尚未结束，请稍后重试');
    if (this.runs.size >= 3) throw Error('当前有多个共享任务正在运行，请稍后重试');

    const run = { id, items: new Map(), approvals: new Map(), startedAt: Date.now() };
    this.runs.set(id, run);
    this.emit('runChanged');
    let startedRequest = false;
    try {
      const { thread, key } = await this.assertIdle(id);
      const latestTurnId = await this.reader.latestSavedTurnId(id);
      if (expectedLastTurnId !== undefined && expectedLastTurnId !== (latestTurnId || '')) {
        throw Error('电脑上已有新消息，请刷新后核对再发送');
      }
      if (!this.initialized) throw Error('手机连接已停止');
      // The Store may replace Codex while this long-lived gateway and its
      // read-only child still work. Revalidate at spawn, BEFORE any mutation.
      this.binary = await this.resolveBinary(this.binary);
      if (!this.initialized) throw Error('手机连接已停止');
      run.rpc = new AppServerRun(this.binary);
      run.rpc.on('message', message => this.onMessage(run, message));
      run.rpc.once('ended', () => this.finishRun(run));
      await run.rpc.connect();
      const resumed = await run.rpc.request('thread/resume', {
        threadId: id,
        excludeTurns: true,
        modelProvider: thread.modelProvider || undefined,
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
      });
      if (resumed.thread?.id !== id) throw Error('App Server 未恢复选中的会话');
      run.cwd = resumed.cwd;
      const selection = this.settings.get(id);
      run.settings = {
        model: selection?.model ?? resumed.model,
        effort: selection?.reasoningEffort ?? resumed.reasoningEffort,
        serviceTier: selection?.serviceTier ?? resumed.serviceTier ?? 'default',
      };
      // Refresh after resume. Resume may append its own metadata, so compare
      // lifecycle again rather than rejecting its harmless metadata writes.
      const current = await this.assertIdle(id);
      if (current.key !== key && await this.reader.latestSavedTurnId(id) !== latestTurnId) {
        throw Error('桌面刚完成了新的一轮，请刷新后再续发');
      }
      if (!this.initialized) throw Error('手机连接已停止');
      startedRequest = true;
      const { turn } = await run.rpc.request('turn/start', {
        threadId: id, input: input(text), model: selection?.model,
        effort: selection?.reasoningEffort,
        serviceTier: selection?.serviceTier === 'priority' ? 'priority' : undefined,
      });
      if (!run.turn) {
        run.turn = turn;
        for (const item of turn.items || []) recordItem(run.items, item);
        this.publish(run);
      }
    } catch (error) {
      if (startedRequest && String(error.message).includes('确认超时')) {
        // A late turn/started still belongs to us. Never replay the command.
        if (!run.turn) {
          run.startTimer = setTimeout(() => { if (!run.turn) run.rpc.close(); }, 30000);
          run.startTimer.unref();
        }
      } else {
        if (run.rpc) run.rpc.close();
        else this.finishRun(run);
      }
      throw error;
    }
  }

  finishRun(run) {
    clearTimeout(run.startTimer);
    clearTimeout(run.stopTimer);
    clearTimeout(run.finishTimer);
    if (this.runs.get(run.id) !== run) return;
    this.runs.delete(run.id);
    this.emit('runChanged');
    const entry = this.watched.get(run.id);
    if (!entry || !this.initialized) return;
    entry.key = undefined;
    if (run.turn?.status === 'inProgress') this.emit('savedStateUnavailable', run.id);
    void this.refresh(run.id, entry).catch(() => {});
  }


  async readModelSettings(id) {
    const selection = this.settings.get(id);
    if (selection) return selection;
    const run = this.runs.get(id);
    return run?.settings ? { model: run.settings.model, reasoningEffort: run.settings.effort, serviceTier: run.settings.serviceTier } : null;
  }

  async updateModelSettings(id, model, reasoningEffort, { serviceTier } = {}) {
    if (this.runs.has(id)) throw Error('请在这一轮结束后切换模型');
    this.settings.set(id, { model, reasoningEffort, serviceTier });
    return { applied: true };
  }

  liveRun(id, turnId) {
    const run = this.runs.get(id);
    if (!turnId || run?.turn?.status !== 'inProgress' || run.turn.id !== turnId) throw Error('任务已变化，请刷新后再操作');
    if (run.stopping) throw Error('已请求停止，请等待当前任务结束');
    return run;
  }

  async steerTurn(id, text, { expectedTurnId } = {}) {
    const run = this.liveRun(id, expectedTurnId);
    const receipt = await run.rpc.request('turn/steer', { threadId: id, expectedTurnId, input: input(text) });
    if (receipt?.turnId !== expectedTurnId) throw Error('插话回执与当前任务不符，请同步核对，不要重复发送');
    return receipt;
  }

  async interruptTurn(id, turnId) {
    const run = this.liveRun(id, turnId);
    // RPC acceptance is not a terminal status. Only turn/completed or the
    // subsequently verified history can tell either UI that it stopped.
    run.stopping = true;
    this.emit('runChanged');
    const release = () => {
      if (this.runs.get(id) === run && run.turn.status === 'inProgress') {
        run.stopping = false;
        this.emit('runChanged');
      }
    };
    try {
      await run.rpc.request('turn/interrupt', { threadId: id, turnId });
      if (this.runs.get(id) === run && run.turn.status === 'inProgress') {
        // If a terminal event never arrives, let the user retry explicitly.
        run.stopTimer = setTimeout(release, 15000);
        run.stopTimer.unref();
      }
    } catch (error) { release(); throw error; }
  }

  replyApproval(id, requestId, method, result) {
    const run = this.runs.get(id);
    const approval = run?.approvals.get(String(requestId));
    if (!approval || approval.method !== method) throw Error('请求已失效，请刷新');
    run.rpc.write({ id: approval.rpcId, result });
  }

  replyCommandApproval(id, requestId, decision) {
    this.replyApproval(id, requestId, 'item/commandExecution/requestApproval', { decision });
  }

  replyFileApproval(id, requestId, decision) {
    this.replyApproval(id, requestId, 'item/fileChange/requestApproval', { decision });
  }

  replyUserInput(id, requestId, answers) {
    this.replyApproval(id, requestId, 'item/tool/requestUserInput', { answers });
  }

  close() {
    this.initialized = false;
    clearInterval(this.timer);
    this.watched.clear();
    for (const rpc of this.queueWrites.values()) rpc?.close();
    for (const run of this.runs.values()) run.rpc?.close();
  }
}
