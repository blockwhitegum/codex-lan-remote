import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { ConfigStore, addresses, validateConfig } from './config.mjs';
import { GatewayRuntime } from './runtime.mjs';
import { EasyTierManager } from './easytier.mjs';
import { pairingInfo } from './pairing.mjs';
import { desktopVersion } from './version.mjs';
const fail = (status, message) => Object.assign(Error(message), { status });
const safeEqual = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export async function createManager({ root, assets, binDir, port = 19547, runtime = new GatewayRuntime(root), easytier = new EasyTierManager(binDir, { dataDir: join(root, 'easytier') }), store = new ConfigStore(root), token = randomBytes(32).toString('hex'), onShutdown = () => {}, syncAutoStart = async () => {}, restoreDelays = [1000, 3000, 10000, 30000] }) {
  let mutation = Promise.resolve(); const events = [];
  let restoreTimer, restoreGeneration = 0, closed = false;
  let recovery = { state: 'idle', attempts: 0, nextRetryAt: null };
  const cancelRestore = () => { ++restoreGeneration; clearTimeout(restoreTimer); restoreTimer = null; recovery = { state: 'idle', attempts: 0, nextRetryAt: null }; };
  const enqueue = operation => { const pending = mutation.catch(() => {}).then(operation); mutation = pending; return pending; };
  const record = message => { events.push({ at: new Date().toISOString(), message }); if (events.length > 50) events.shift(); };
  const status = async () => ({ kind: 'codex-lan-manager', version: desktopVersion, config: await store.public(), addresses: addresses(), gateway: runtime.status(), easytier: easytier.status(), recovery: { ...recovery }, events });
  const startConfigured = async () => {
    const saved = await store.load(); if (!saved) throw Error('请先保存连接配置');
    const config = { ...validateConfig(saved), secretCipher: saved.secretCipher };
    if (config.mode === 'bundled') {
      const wasRunning = !!easytier.child;
      await easytier.start(config);
      try {
        const deadline = Date.now() + 20000;
        while (!addresses().some(row => row.address === config.host)) {
          if (!easytier.child || Date.now() > deadline) throw Error('内置 EasyTier 未创建虚拟网卡；首次使用可能需要管理员权限，请检查组网参数');
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        await runtime.start(config); easytier.state = '虚拟网卡已建立';
      } catch (error) { if (!wasRunning) await easytier.stop(); throw error; }
    } else {
      if (easytier.child && runtime.active?.config.mode === 'bundled' && runtime.active.config.host === config.host) throw Error('已有网络不能使用即将停止的内置虚拟地址，请选择其他本机网卡');
      await runtime.start(config); await easytier.stop();
    }
    record('手机连接服务已启动'); return status();
  };
  const start = async () => {
    try { return await startConfigured(); }
    catch (error) { record('连接启动失败：' + error.message); throw error; }
  };
  const restoreAttempt = generation => enqueue(async () => {
    if (closed || generation !== restoreGeneration) return;
    recovery = { state: 'starting', attempts: recovery.attempts + 1, nextRetryAt: null };
    try {
      const saved = await store.load();
      if (saved?.autoStart !== true) { cancelRestore(); return; }
      if (runtime.status().running) { recovery = { ...recovery, state: 'ready', nextRetryAt: null }; return; }
      await start();
      if (closed || generation !== restoreGeneration) return;
      recovery = { ...recovery, state: 'ready', nextRetryAt: null };
    } catch {
      if (closed || generation !== restoreGeneration) return;
      const delay = restoreDelays[Math.min(recovery.attempts - 1, restoreDelays.length - 1)] ?? 30000;
      recovery = { ...recovery, state: 'waiting', nextRetryAt: new Date(Date.now() + delay).toISOString() };
      restoreTimer = setTimeout(() => { restoreTimer = null; void restoreAttempt(generation).catch(() => {}); }, delay);
      restoreTimer.unref();
    }
  });
  const restore = () => { cancelRestore(); return restoreAttempt(restoreGeneration); };
  const server = http.createServer(async (request, response) => {
    const reply = (code, body, type = 'application/json; charset=utf-8') => {
      response.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'" });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)) throw fail(403, '仅允许本机设置页面');
      const url = new URL(request.url, origin);
      if (request.method === 'GET' && ['/', '/app.js', '/style.css', '/qrcode.js', '/chat.html', '/chat.js', '/chat.css'].includes(url.pathname)) {
        const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        reply(200, await readFile(join(assets, name), 'utf8'), name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8'); return;
      }
      if (!safeEqual(request.headers.authorization || '', 'Bearer ' + token)) throw fail(401, '请通过插件入口重新打开设置页面');
      if (request.method === 'GET' && url.pathname === '/api/status') { reply(200, await status()); return; }
      if (request.method !== 'POST') throw fail(404, '接口不存在');
      if (!request.headers['content-type']?.startsWith('application/json')) throw fail(415, '需要 JSON 请求');
      let size = 0; const chunks = [];
      for await (const chunk of request) { size += chunk.length; if (size > 65536) throw fail(413, '配置过大'); chunks.push(chunk); }
      let input; try { input = JSON.parse(Buffer.concat(chunks)); } catch { throw fail(400, '配置格式无效'); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, '配置格式无效');
      // A transcript long poll must not hold the settings mutation queue, or
      // block a stop command. Commands share the phone's per-chat dispatcher.
      if (url.pathname.startsWith('/api/shared/')) {
        const active = runtime.active;
        if (!active) throw fail(409, '请先在连接设置中启用手机连接');
        const { bridge, gateway: { shared } } = active;
        if (!bridge.client?.initialized) throw fail(409, '正在连接 Codex，请稍后刷新');
        if (!bridge.client.isAppServer) throw fail(409, '原生桌面接口已连接，请直接在 Codex 和手机上操作');
        const route = url.pathname.slice('/api/shared/'.length);
        if (route !== 'catalog' && input.instance !== shared.instance) throw fail(409, '连接已变化，请刷新会话列表');
        const { threadId, after, baseThreadId, name, fork, op, text, turnId, expectedLastTurnId } = input;
        const key = request.headers['idempotency-key'];
        let result;
        if (route === 'catalog') {
          const rows = await bridge.catalog({ force: input.refresh === true });
          result = { instance: shared.instance, canCreate: !!bridge.allowSelectedChats && !!bridge.chatCreator,
            threads: rows.map(({ id, name, groupName }) => ({ id, name, groupName })),
            activeIds: bridge.snapshot().filter(row => row.sharedTurn).map(row => row.id) };
        } else if (route === 'new') {
          result = await shared.create({ baseThreadId, name, fork }, key);
        } else if (route === 'command') {
          result = await shared.command({ threadId, op, text, turnId, expectedLastTurnId }, key);
        } else if (route === 'activity') {
          result = await shared.state(null, after, response);
        } else if (route === 'select' || route === 'state') {
          if (!threadId || typeof threadId !== 'string') throw fail(400, '请选择会话');
          if (route === 'select') await bridge.openThread(threadId);
          result = await shared.state(threadId, route === 'state' ? after : undefined, response, input.view);
        } else throw fail(404, '接口不存在');
        if (active !== runtime.active) throw fail(409, '连接已变化，请刷新会话列表');
        if (!response.destroyed) reply(200, result);
        return;
      }
      const operation = mutation.catch(() => {}).then(async () => {
        if (url.pathname === '/api/config') { const value = await store.save(input); cancelRestore(); await syncAutoStart(root); record('连接配置已保存，点击应用并启动后生效'); return value; }
        if (url.pathname === '/api/start') { cancelRestore(); return start(); }
        if (url.pathname === '/api/stop') { cancelRestore(); await runtime.stop(); await easytier.stop(); record('手机连接服务已停止'); return status(); }
        if (url.pathname === '/api/pairing') {
          if (input.apply === true) {
            const draft = validateConfig(input.config);
            if (draft.mode !== input.mode) throw Error('配对方式与准备启用的连接方式不一致');
            // Reject invalid mobile network settings before writing config or changing a live connection.
            await pairingInfo({ address:`https://${draft.host}:${draft.port}`, fingerprint:'0'.repeat(64), code:'preflight', expiresAt:new Date(Date.now()+600000).toISOString() }, draft, input);
            await store.save(input.config);
            cancelRestore();
            await syncAutoStart(root);
            await start();
          }
          if (!runtime.active) throw Error('请先启动手机连接服务');
          const active = runtime.active.config;
          const saved = await store.load();
          if (!saved) throw Error('请先保存连接配置');
          if (JSON.stringify(active) !== JSON.stringify({ ...validateConfig(saved), secretCipher: saved.secretCipher })) throw Error('已保存配置尚未应用，请先应用并启动');
          // Validate credentials and mobile address before rotating a working pairing code.
          const info = await pairingInfo(runtime.pairing(false), active, input);
          return { ...info, ...runtime.pairing(input.rotate === true) };
        }
        if (url.pathname === '/api/revoke') { if (!runtime.active) throw Error('服务尚未运行'); const value = await runtime.active.gateway.revokeDevice(input.id); record('已撤销一台手机的授权'); return value; }
        if (url.pathname === '/api/easytier-stop') { cancelRestore(); if (runtime.active?.config.mode === 'bundled') await runtime.stop(); await easytier.stop(); record('受管 EasyTier 已停止'); return status(); }
        if (url.pathname === '/api/shutdown') { runtime.assertIdle?.(); cancelRestore(); setTimeout(onShutdown, 100); return { stopping: true }; }
        if (url.pathname === '/api/elevate') {
          const script = fileURLToPath(new URL('../scripts/start-desktop-plugin.ps1', import.meta.url));
          const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Administrator', '-DataDirectory', root], { windowsHide: true, stdio: 'ignore' });
          child.on('error', () => {}); child.unref(); return { requested: true };
        }
        throw fail(404, '接口不存在');
      });
      mutation = operation; reply(200, await operation);
    } catch (error) { if (!response.destroyed) reply(error.status || 400, { error: error.message, ...(error.code === 'WRITER_HELD' ? { code: error.code } : {}) }); }
  });
  server.maxConnections = 20; server.requestTimeout = 30000; server.headersTimeout = 10000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}/#${token}`;
  return { server, token, url, status, start, restore, async close() { closed = true; cancelRestore(); await mutation.catch(() => {}); await runtime.stop(); await easytier.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
