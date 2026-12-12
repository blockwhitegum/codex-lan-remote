'use strict';
const $ = id => document.getElementById(id);
const token = sessionStorage.getItem('codex-lan-admin');
const drafts = new Map(); // Memory only, scoped by chat. Never store message bodies in Web Storage.
let instance, catalog = [], active = new Set(), canCreate = false;
let selected = '', row, watcher, busy = false, online = false;
const terminal = { interrupted: '本轮已停止', cancelled: '本轮已取消', failed: '本轮失败' };
const current = () => catalog.find(item => item.id === selected);
const lastId = () => row?.turns.at(-1)?.id || '';
const target = () => row?.activeTurnId ? 'steer:' + row.activeTurnId : 'start:' + lastId();
function feedback(message = '', error = false) {
  $('feedback').textContent = message;
  $('feedback').className = error ? 'error' : '';
}
async function post(route, data = {}, signal) {
  const write = route === 'command' || route === 'new';
  const timeout = AbortSignal.timeout(write ? 90000 : 30000);
  let result, response;
  try {
    response = await fetch('/api/shared/' + route, {
      method: 'POST', body: JSON.stringify({ ...data, instance }),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        ...(write ? { 'idempotency-key': crypto.randomUUID() } : {}) },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    result = await response.json();
  } catch {
    throw Error(write ? '未收到确认，请先核对最新会话与消息，避免重复提交。' : '本机连接中断，请检查手机连接服务。');
  }
  if (!response.ok) throw Object.assign(Error(result.error || '请求未完成'), { status: response.status, code: result.code });
  return result;
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}
function list() {
  const query = $('filter').value.trim().toLowerCase();
  const matches = catalog.filter(item => `${item.name} ${item.groupName || ''}`.toLowerCase().includes(query));
  matches.sort((a, b) => Number(active.has(b.id)) - Number(active.has(a.id)));
  const nodes = matches.map(item => {
    const live = active.has(item.id);
    const button = element('button', live ? 'live' : '', '');
    button.setAttribute('aria-current', String(selected === item.id));
    const name = item.name || '未命名会话';
    button.title = name;
    button.append(element('span', '', name), element('small', '', (live ? '● 共享中 · ' : '') + (item.groupName || '本机会话')));
    button.onclick = () => { if (!busy) select(item.id); };
    return button;
  });
  $('threads').replaceChildren(...(nodes.length ? nodes : [element('small', '', query ? '没有匹配的会话' : '暂无可用会话')]));
}
function controls() {
  const live = !!row?.sharedTurn && !!row.activeTurnId;
  const waiting = row?.interruptPending || row?.runTransition;
  const writable = online && row?.ready && row.writable && !waiting;
  const canStart = writable && !row.activeTurnId && !row.queuedMessages?.length;
  const canControl = writable && live;
  $('refresh').disabled = busy;
  $('create').hidden = !selected || !canCreate;
  $('create').disabled = busy || !online;
  $('fork').hidden = !row?.canFork;
  $('fork').disabled = busy || !online;
  $('stop').hidden = !live;
  $('stop').disabled = busy || !canControl;
  $('stop').textContent = row?.interruptPending ? '正在停止…' : '停止任务';
  $('draft').disabled = !selected;
  $('draft').placeholder = !selected ? '先选择会话' : live ? '补充指令，送入当前任务' : '输入要交给 Codex 的任务';
  $('send').textContent = live ? '即时插话' : '发送';
  $('send').disabled = busy || !(canStart || canControl) || !$('draft').value.trim();
  let status = '选择左侧会话开始';
  if (selected) {
    if (!online) status = '等待同步 · 草稿已保留';
    else if (row.interruptPending) status = '等待停止确认';
    else if (row.runTransition) status = '正在同步任务状态…';
    else if (row.syncStatus === 'desktopBusy') status = '原版桌面执行中 · 手机可查看进度' + (row.canQueueDesktop ? '或排队' : '');
    else if (!row.writable) status = '此会话仅允许读取';
    else if (row.syncStatus === 'historyOnly') status = '仅可查看历史 · 可另建会话';
    else if (!row.ready) status = '正在等待会话就绪';
    else if (live) status = row.approvals?.length || row.questions?.length ? '等待手机审批或回答' : '● 共享中 · 手机可插话和停止';
    else if (row.queuedMessages?.length) status = '原会话有排队消息，请先在手机核对';
    else if (!canStart) status = '此任务不可接管';
    else status = '在这里发送，手机可实时控制';
  }
  $('status').className = canControl ? 'live' : '';
  $('status').textContent = busy ? '正在提交…' : status;
}
function renderTurn(turn) {
  const block = document.createElement('article');
  const items = turn.timeline || [];
  if (turn.input && !items.some(item => item.type === 'user')) block.append(element('div', 'bubble user', turn.input));
  const message = text => block.append(element('div', 'source', 'Codex'), element('div', 'bubble', text));
  for (const item of items) {
    if (item.type === 'user') block.append(element('div', 'bubble user', item.text));
    if (item.type === 'message') message(item.text);
    if (item.type === 'tool') block.append(element('div', 'tool', '↳ ' + item.title));
  }
  if (!items.some(item => item.type === 'message')) for (const text of turn.agentMessages || []) message(text);
  if (turn.previewOnly) block.append(element('small', '', '本轮过长，仅显示文字预览'));
  if (terminal[turn.status]) block.append(element('div', turn.status === 'failed' ? 'error' : 'notice', terminal[turn.status]));
  return block;
}
function render(state, after) {
  const first = after === undefined;
  const live = state.live;
  if (live.length !== active.size || live.some(item => !active.has(item.id))) {
    active = new Set(live.map(item => item.id));
    for (const item of live) if (!catalog.some(chat => chat.id === item.id)) catalog.unshift(item);
    list();
  }
  if (!state.thread) return;
  const incoming = state.thread;
  if (state.sync === 'delta') {
    if (after !== state.baseVersion || row?.id !== incoming.id) throw Error('会话版本已变化，正在重新同步。');
    const turns = new Map(row.turns.map(turn => [turn.id, turn]));
    for (const turn of incoming.turns) turns.set(turn.id, turn);
    incoming.turns = incoming.turnOrder.map(id => turns.get(id));
    if (incoming.turns.some(turn => !turn)) throw Error('缺少会话记录，正在重新同步。');
  }
  row = incoming;
  online = true;
  const view = $('timeline'), transcript = $('messages');
  const follow = first || view.scrollHeight - view.clientHeight - view.scrollTop < 80;
  const activity = row.activity || row.desktopActivity;
  $('progress').textContent = [activity?.label, activity?.summary].filter(Boolean).join(' · ');
  $('progress').hidden = !$('progress').textContent;
  // Keep completed bubbles (and text selections) stable while the tail streams.
  const nodes = [];
  if (row.historyLimited) nodes.push(element('small', '', '较早的部分记录已省略'));
  if (!row.turns.length) nodes.push(element('small', '', row.ready ? '新会话 · 发送第一条任务即可开始共享' : '等待会话记录…'));
  for (const turn of row.turns) {
    const previous = transcript.children[nodes.length];
    const node = previous?.turn === turn ? previous : renderTurn(turn);
    node.turn = turn;
    nodes.push(node);
  }
  nodes.forEach((node, i) => {
    const old = transcript.children[i];
    if (!old) transcript.append(node);
    else if (old !== node) old.replaceWith(node);
  });
  while (transcript.childElementCount > nodes.length) transcript.lastChild.remove();
  controls();
  if (follow) view.scrollTop = view.scrollHeight;
}
async function watch(threadId, signal) {
  let after;
  const view = crypto.randomUUID();
  while (!signal.aborted) {
    try {
      const route = !threadId ? 'activity' : after === undefined ? 'select' : 'state';
      const state = await post(route, { threadId, view, after }, signal);
      if (signal.aborted || selected !== threadId) return;
      if (!online) feedback();
      if (state.version !== after) render(state, after);
      after = state.version;
    } catch (error) {
      if (signal.aborted) return;
      online = false;
      controls(); feedback(error.message, true);
      if (error.status && error.status < 500 && error.status !== 429) return;
      after = undefined;
      await new Promise(resolve => setTimeout(resolve, 2500));
    }
  }
}
function select(id) {
  watcher?.abort();
  selected = id; row = null; online = false;
  $('draft').value = drafts.get(id)?.text || '';
  $('messages').replaceChildren(); $('progress').hidden = true;
  $('welcome').hidden = !!id;
  $('project').textContent = current()?.groupName || '本机控制台';
  $('title').textContent = id ? current()?.name || '未命名会话' : '选择会话';
  feedback(); list(); controls();
  watcher = new AbortController();
  void watch(id, watcher.signal);
}
async function refresh() {
  if (busy) return;
  busy = true; controls();
  try {
    const state = await post('catalog', { refresh: true });
    instance = state.instance; catalog = state.threads; canCreate = state.canCreate; active = new Set(state.activeIds);
    select(current() ? selected : '');
  } catch (error) { feedback(error.message, true); }
  finally { busy = false; controls(); }
}
function confirmAction(title, body, label, name = false, danger = false) {
  const dialog = $('confirm');
  $('promptTitle').textContent = title; $('promptBody').textContent = body;
  $('newName').hidden = !name; $('newName').value = '';
  $('ok').textContent = label; $('ok').className = danger ? 'danger' : 'primary';
  dialog.returnValue = 'cancel'; dialog.showModal();
  if (name) $('newName').focus();
  return new Promise(resolve => dialog.onclose = () => resolve(dialog.returnValue === 'ok'));
}
async function create(fork) {
  if (busy || !online || !selected) return;
  const baseThreadId = selected, previous = lastId();
  if (!await confirmAction(fork ? '新建独立分支？' : '新建共享会话',
    `以「${current().name}」所在项目为工作目录。` + (fork ? '复制已保存历史，不影响原会话。' : '不复制历史，不会自动发送消息。'), '创建', !fork)) return;
  if (busy || !online || selected !== baseThreadId || fork && (!row.canFork || lastId() !== previous)) return feedback('会话已变化，请重新核对。', true);
  busy = true; controls();
  try {
    const created = await post('new', { baseThreadId, fork, name: $('newName').value.trim() || '共享会话' });
    catalog.unshift({ ...created, groupName: current().groupName });
    $('filter').value = ''; select(created.id);
  } catch (error) { feedback(error.message, true); }
  finally { busy = false; controls(); }
}
async function send(stop) {
  if (busy || !online || (stop ? $('stop').disabled : $('send').disabled)) return;
  const threadId = selected, turnId = row.activeTurnId, expectedLastTurnId = lastId(), context = target();
  const op = stop ? 'interrupt' : turnId ? 'steer' : 'start';
  const text = stop ? undefined : $('draft').value;
  if (stop && !await confirmAction('停止当前任务？', `仅中断「${current().name}」的当前轮次。不会关闭 Codex，不会撤回已执行的操作。草稿会保留。`, '停止任务', false, true)) return;
  if (!stop && drafts.get(threadId)?.context !== context && !await confirmAction('会话进度已变化',
    turnId ? '要把这份草稿插入现在正在执行的任务吗？' : '现在发送将开启新一轮任务，请先核对最新回复。', turnId ? '即时插话' : '开始新一轮')) return;
  if (!online || busy || threadId !== selected || context !== target() || (stop ? $('stop').disabled : $('send').disabled)) return feedback('任务已变化，操作已取消，请重新核对。', true);
  busy = true; controls(); feedback();
  try {
    await post('command', { threadId, op, turnId, expectedLastTurnId, text });
    if (!stop && $('draft').value === text) { drafts.delete(threadId); $('draft').value = ''; }
    feedback(stop ? '停止请求已提交，以本轮最终状态为准。' : op === 'steer' ? '当前轮次已收到插话请求。' : '任务已提交，在手机 LAN+ 打开同名会话即可。');
  } catch (error) {
    feedback(error.code === 'WRITER_HELD' ? '原版桌面占用中。可在此新建会话或分支，或回到手机排队。草稿未发送。' : error.message, true);
  } finally { busy = false; controls(); }
}
$('filter').oninput = list;
$('refresh').onclick = refresh;
$('create').onclick = () => create(false);
$('fork').onclick = () => create(true);
$('send').onclick = () => send(false);
$('stop').onclick = () => send(true);
$('draft').oninput = () => {
  const text = $('draft').value;
  if (text) drafts.set(selected, { text, context: drafts.get(selected)?.context || target() });
  else drafts.delete(selected);
  controls();
};
$('draft').onkeydown = event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !event.repeat) {
    event.preventDefault(); void send(false);
  }
};
void refresh();
