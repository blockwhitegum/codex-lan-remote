import https from 'node:https';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mobileStateWindow,prioritizeThreads } from './state-sync.mjs';
import { findChatFile, readChatFile } from './chat-files.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function fail(status, message) { return Object.assign(new Error(message), { status }); }
async function body(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw fail(415, '需要 JSON 请求');
  let size = 0; const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65536) throw fail(413, '请求过大');
    chunks.push(chunk);
  }
  try { const value = JSON.parse(Buffer.concat(chunks)); if (!value || Array.isArray(value) || typeof value !== 'object') throw 0; return value; }
  catch { throw fail(400, '无效 JSON'); }
}
function reply(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  let bytes = Buffer.from(JSON.stringify(value));
  const acceptsGzip = String(response.req?.headers['accept-encoding'] || '').split(',').some(part => {
    const [encoding, ...params] = part.trim().split(';');
    return encoding === 'gzip' && !params.some(p => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(p));
  });
  const compressed = acceptsGzip && bytes.length >= 2048;
  if (compressed) bytes = gzipSync(bytes, { level: 1 });
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    vary: 'Accept-Encoding', 'content-length': bytes.length, ...(compressed ? { 'content-encoding': 'gzip' } : {}) });
  response.end(bytes);
}

// No generic RPC proxy. Only explicitly configured chats and supported operations.
export function createGateway({ tls, bridge, desktopVersion = '', deviceName = 'Codex 电脑', deviceId, connectionAddresses = {}, devices = [], saveDevices = async () => {}, pairingCode = randomBytes(16).toString('hex'), pairingTtlMs = 600000, now = Date.now }) {
  const sessions = new Map(devices.map(device => [device.tokenHash, device]));
  const syncWindows = new Map();
  const consoleWindows = new Map();
  const selections=new Map();
  let pairingUntil = now() + pairingTtlMs;
  const attempts = new Map(); const idempotency = new Map(); const locks = new Map();
  let persistence = Promise.resolve();
  const mutateSessions = change => {
    const operation = persistence.catch(() => {}).then(async () => {
      const previous = new Map(sessions);
      try { change(); await saveDevices([...sessions.values()]); }
      catch (error) { sessions.clear(); for (const [key, value] of previous) sessions.set(key, value); throw error; }
    });
    persistence = operation;
    return operation;
  };
  let version = 0, fileReads = 0, historyReads = 0;
  const waiters = new Set();
  let publishTimer;
  // Full mobile snapshots are coalesced; never resend the last 50 turns per token.
  const changed = () => {
    if (publishTimer) return;
    publishTimer = setTimeout(() => {
      publishTimer = null; version++;
      for (const wake of [...waiters]) wake();
    }, 250);
    publishTimer.unref();
  };
  bridge.on('changed', changed);
  function waitForChange(response) {
    if (waiters.size >= 32) throw fail(429, '连接过多');
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); waiters.delete(done); response.off('close', done); resolve(); };
      const timer = setTimeout(done, 20000); waiters.add(done); response.once('close', done);
    });
  }

  // Only the authenticated loopback manager can supply the local principal.
  // Both transports serialize mutations on the SAME thread and re-check the
  // caller after acquiring the lock. A lost receipt never causes a replay.
  const local = Symbol('local');
  async function submit(principal, kind, input, id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(id)) throw fail(400, '缺少有效操作编号');
    if (kind === 'new') {
      if (input.fork !== undefined && typeof input.fork !== 'boolean') throw fail(400, '无效分支请求');
      if (typeof input.baseThreadId !== 'string' || input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 80)) throw fail(400, '请选择项目，会话名称最多 80 字符');
    } else {
      const allowed = principal === local ? ['start', 'steer', 'interrupt'] : ['start', 'steer', 'queue', 'queue-remove', 'interrupt', 'approve', 'model', 'answer'];
      if (typeof input.threadId !== 'string' || !allowed.includes(input.op)) throw fail(400, '不支持的操作');
      if (['start', 'steer', 'queue'].includes(input.op) && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 16000)) throw fail(400, '消息应为 1–16000 字符');
      if (['steer', 'interrupt'].includes(input.op) && (typeof input.turnId !== 'string' || !input.turnId)) throw fail(400, '请指定当前任务');
      if (principal === local && input.op === 'start' && typeof input.expectedLastTurnId !== 'string') throw fail(400, '请核对最新轮次');
      if (!bridge.snapshot().some(thread => thread.id === input.threadId)) throw fail(403, '聊天不在授权范围内');
    }
    const key = `${principal === local ? 'desktop' : principal}:${id}`;
    const payloadHash = hash(JSON.stringify([kind, input]));
    let operation = idempotency.get(key);
    if (operation && operation.payloadHash !== payloadHash) throw fail(409, '操作编号已被其他请求使用');
    if (!operation) {
      if (idempotency.size >= 2000) throw fail(429, '操作缓存已满，请重启服务');
      const threadId = kind === 'new' ? input.baseThreadId : input.threadId;
      const prior = locks.get(threadId) || Promise.resolve();
      const promise = prior.catch(() => {}).then(async () => {
        if (bridge.closed) throw fail(409, '连接已重新启动，请重新同步');
        if (principal !== local && !sessions.has(principal)) throw fail(401, '设备授权已撤销');
        if (principal === local && (!bridge.client?.initialized || !bridge.client.isAppServer)) throw fail(409, '请使用 App Server 兼容模式');
        if (kind === 'new') return bridge.createThread(input);
        const action = { at: new Date().toISOString(), deviceName: principal === local ? '本机共享会话' : sessions.get(principal)?.name,
          threadId, op: input.op, requestId: input.requestId, decision: input.decision };
        try {
          const result = await bridge.command(threadId, input);
          server.emit('controlAction', { ...action, ok: true }); return result;
        } catch (error) {
          const code = error.code === 'WRITER_HELD' ? 'WRITER_HELD' : 'COMMAND_FAILED';
          server.emit('controlAction', { ...action, ok: false, code }); throw error;
        }
      }).finally(() => { if (locks.get(threadId) === promise) locks.delete(threadId); });
      operation = { payloadHash, promise };
      idempotency.set(key, operation);
      locks.set(threadId, promise);
    }
    try { return await operation.promise; }
    catch (error) { error.status ??= 409; throw error; }
  }

  const server = https.createServer({ ...tls, minVersion: 'TLSv1.2', maxHeaderSize: 8192 }, async (request, response) => {
    try {
      // Native client only. Prevent browser-origin requests and CSRF pairing.
      if (request.headers.origin || request.headers['sec-fetch-site']) throw fail(403, '仅允许已配对客户端');
      const url = new URL(request.url, 'https://localhost');
      if (request.method === 'GET' && url.pathname === '/v1/info') {
        reply(response, 200, { protocol: 1, desktopVersion, deviceName, deviceId, pairingOpen: now() < pairingUntil }); return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/pair') {
        if (now() >= pairingUntil) throw fail(403, '配对码已过期，请重启连接服务生成新码');
        const ip = request.socket.remoteAddress;
        let rate = attempts.get(ip);
        if (!rate || now() - rate.start > 60000) {
          rate = { start: now(), count: 0 };
          if (attempts.size >= 256) attempts.delete(attempts.keys().next().value);
          attempts.set(ip, rate);
        }
        if (++rate.count > 5) throw fail(429, '配对尝试过多，请一分钟后重试');
        const input = await body(request);
        if (typeof input.code !== 'string' || !timingSafeEqual(Buffer.from(hash(input.code)), Buffer.from(hash(pairingCode)))) throw fail(403, '配对码不正确');
        const token = randomBytes(32).toString('hex');
        const device = { tokenHash: hash(token), name: String(input.name || 'Android').slice(0, 60), createdAt: now() };
        // Persist hashes only. Never log tokens or put them in URLs.
        try { await mutateSessions(() => {
          if (sessions.size >= 16) throw fail(409, '设备数量已达上限，请在电脑清理授权');
          sessions.set(device.tokenHash, device);
        }); } catch (error) { throw error.status ? error : fail(500, '保存配对失败'); }
        reply(response, 200, { token, deviceId, deviceName, protocol: 1 }); return;
      }
      const token = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      const sessionHash = token && hash(token);
      if (!sessionHash || !sessions.has(sessionHash)) throw fail(401, '请先配对');
      sessions.get(sessionHash).lastSeen = now();
      if (request.method === 'GET' && url.pathname === '/v1/file') {
        const thread=bridge.snapshot().find(thread=>thread.id===url.searchParams.get('threadId'));
        if(!thread)throw fail(403,'聊天不在授权范围内');
        const reference=findChatFile(thread,url.searchParams.get('id'));
        if(fileReads>=2)throw fail(429,'文件正在读取，请稍后重试');
        fileReads++;
        try{
          const bytes=await readChatFile(reference,bridge.fileRoot?.(thread.id));
          if(!sessions.has(sessionHash))throw fail(401,'设备授权已撤销');
          if(response.destroyed)return;
          response.writeHead(200,{'content-type':'application/octet-stream','cache-control':'no-store','x-content-type-options':'nosniff','content-length':bytes.length});response.end(bytes);return;
        }finally{fileReads--;}
      }
      if (request.method === 'DELETE' && url.pathname === '/v1/session') {
        try { await mutateSessions(() => sessions.delete(sessionHash)); } catch { throw fail(500, '撤销失败'); }
        syncWindows.delete(sessionHash);selections.delete(sessionHash);
        changed(); reply(response, 200, { revoked: true }); return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/threads') {
        const threads = await bridge.catalog({ force: url.searchParams.get('refresh') === '1' });
        reply(response, 200, { threads, canCreateThreads: !!bridge.allowSelectedChats && !!bridge.chatCreator }); return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/threads/new') {
        const created = await submit(sessionHash, 'new', await body(request), request.headers['idempotency-key']);
        selections.set(sessionHash, created.id);
        reply(response, 200, created); return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/history') {
        if(historyReads>=2)throw fail(429,'历史正在同步，请稍后重试');historyReads++;
        try { const thread=await bridge.history(url.searchParams.get('threadId'));if(!sessions.has(sessionHash))throw fail(401,'设备授权已撤销');reply(response,200,{thread}); }
        catch(error){throw fail(error.status||403,error.message);}finally{historyReads--;}return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/usage') {
        reply(response, 200, await bridge.usage()); return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/models') {
        const threadId=url.searchParams.get('threadId');
        if(!bridge.snapshot().some(thread=>thread.id===threadId))throw fail(403,'聊天不在授权范围内');
        try{reply(response,200,await bridge.modelOptions(threadId));}catch(error){throw fail(400,error.message);}return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/select') {
        const input = await body(request);
        if (typeof input.threadId !== 'string') throw fail(400, '需要聊天 ID');
        try { await bridge.openThread(input.threadId); } catch (error) { throw fail(error.code==='THREAD_NOT_FOUND'?404:403, error.message); }
        selections.set(sessionHash,input.threadId);
        changed(); reply(response, 200, { selected: input.threadId }); return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/state') {
        // Pin each poll to its intended chat. A cancelled /select may complete
        // late and change the device's legacy default after another selection.
        const selectedId = url.searchParams.get('threadId') || selections.get(sessionHash);
        // 0.5 clients remember an open subscription across a server restart.
        // Ask them to renegotiate once instead of silently returning no chat.
        if (!selectedId && !url.searchParams.has('threadId') && url.searchParams.has('after') &&
            url.searchParams.get('delta') === '1' && !syncWindows.has(sessionHash)) {
          throw fail(409, '服务已重启，请重新同步会话');
        }
        if (url.searchParams.get('after') === String(version) && (url.searchParams.get('delta') !== '1' || syncWindows.has(sessionHash))) {
          await waitForChange(response);
        }
        if (!sessions.has(sessionHash)) throw fail(401, '设备授权已撤销');
        if (url.searchParams.get('delta') === '1') {
          const result = mobileStateWindow(prioritizeThreads(bridge.snapshot(),selectedId), syncWindows.get(sessionHash), version, url.searchParams.get('after'));
          syncWindows.set(sessionHash, result.baseline);
          reply(response, 200, { version, desktopVersion, deviceId, connectionAddresses, ...result.payload });
        } else reply(response, 200, { version, desktopVersion, deviceId, connectionAddresses, threads: prioritizeThreads(bridge.snapshot(),selectedId) });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/command') {
        try { reply(response, 200, await submit(sessionHash, 'command', await body(request), request.headers['idempotency-key'])); }
        catch (error) {
          if (error.code === 'WRITER_HELD') { reply(response, 409, { error: error.message, code: error.code }); return; }
          throw error;
        }
        return;
      }
      throw fail(404, '接口不存在');
    } catch (error) { reply(response, error.status || 500, { error: error.status ? error.message : '服务请求失败' }); }
  });
  server.requestTimeout = 30000; server.headersTimeout = 10000; server.maxConnections = 40;
  server.on('close', () => { clearTimeout(publishTimer); bridge.off('changed', changed); for (const wake of [...waiters]) wake(); });
  return {
    // In-process only. The HTTPS listener never accepts a local identity.
    shared: {
      instance: randomBytes(16).toString('hex'),
      command: (input, id) => submit(local, 'command', input, id),
      create: (input, id) => submit(local, 'new', input, id),
      async state(threadId, after, response, view) {
        if (after === version) await waitForChange(response);
        if (bridge.closed) throw fail(409, '连接已重新启动，请重新同步');
        const rows = bridge.snapshot();
        const live = rows.filter(row => row.sharedTurn).map(({ id, name }) => ({ id, name }));
        if (!threadId) return { version, live };
        const selected = rows.find(row => row.id === threadId);
        if (!selected) throw fail(409, '会话未订阅，请重新选择');
        // One read cursor per tab/selection. An evicted baseline falls back
        // to a full window, and cannot affect a phone's independent cursor.
        const key = typeof view === 'string' && /^[a-f0-9-]{36}$/.test(view) ? view : null;
        const prior = key && consoleWindows.get(key);
        const { payload, baseline } = mobileStateWindow([selected], prior, version, String(after));
        if (key) {
          consoleWindows.delete(key);
          if (consoleWindows.size >= 24) consoleWindows.delete(consoleWindows.keys().next().value);
          consoleWindows.set(key, baseline);
        }
        return { version, live, sync: payload.sync, baseVersion: payload.baseVersion, thread: payload.threads[0] };
      },
    },
    createListener() { return https.createServer({ ...tls, minVersion: 'TLSv1.2', maxHeaderSize: 8192 }, server.listeners('request')[0]); },
    server,
    get pairingCode() { return pairingCode; },
    get pairingUntil() { return pairingUntil; },
    rotatePairing() { pairingCode = randomBytes(16).toString('hex'); pairingUntil = now() + pairingTtlMs; attempts.clear(); return { code: pairingCode, expiresAt: pairingUntil }; },
    listDevices() { return [...sessions.values()].map(device => ({ id: device.tokenHash.slice(0, 24), name: device.name, createdAt: device.createdAt, lastSeen: device.lastSeen, recentlyOnline: !!device.lastSeen && now() - device.lastSeen < 45000 })); },
    async revokeDevice(id) {
      const key = [...sessions.keys()].find(key => key.slice(0, 24) === id);
      if (!key) throw fail(404, '设备不存在');
      await mutateSessions(() => sessions.delete(key)); syncWindows.delete(key);selections.delete(key); changed(); return { revoked: true };
    },
  };
}
