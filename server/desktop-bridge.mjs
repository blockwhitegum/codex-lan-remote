import { EventEmitter } from 'node:events';
import { DesktopIpcClient } from './desktop-ipc.mjs';
import { ThreadState, getTurns, summarizeThread, activeTurn } from './thread-state.mjs';
import { pendingQuestions, validateAnswers } from './user-questions.mjs';
import { randomUUID } from 'node:crypto';

export class DesktopBridge extends EventEmitter {
  constructor(threads, { clientFactory = options => new DesktopIpcClient(options), fallbackClientFactory, historyReader,backgroundHistoryReader=historyReader, allowSelectedChats = false,chatCreator } = {}) {
    super();
    this.entries = new Map(threads.map(thread => [thread.id, this.makeEntry(thread, true)]));
    this.historyReader = historyReader;
    this.backgroundHistoryReader=backgroundHistoryReader;
    this.allowSelectedChats = allowSelectedChats;
    this.chatCreator=chatCreator;
    this.pendingCreations = 0;
    this.catalogRows = threads;
    this.configuredIds = new Set(threads.map(row => row.id));
    this.clientFactory = clientFactory;
    this.fallbackClientFactory = fallbackClientFactory;
    this.generation = 0;
    this.closed = false;
    this.refreshTimer = setInterval(() => {
      if (!this.closed && this.client?.initialized) for (const entry of this.entries.values()) if (!entry.ready) void this.hydrate(entry, this.generation);
    }, 10000);
    this.refreshTimer.unref();
  }
  async connect() {
    if (this.closed) return;
    const generation = ++this.generation;
    this.client?.close();
    for (const entry of this.entries.values()) {
      entry.ready = false;
      entry.queueAvailable = entry.queueVerified = false;
      delete entry.writerHeldFor;
    }
    const options = {
      controlThreadIds: [...this.entries.values()].filter(entry => entry.writable).map(entry => entry.id),
      timeoutMs: 30000,
    };
    let client = this.clientFactory(options);
    try {
      try {
        await client.connect();
      } catch (error) {
        if (error.code !== 'ENOENT' || !this.fallbackClientFactory) throw error;
        client.close();
        client = this.fallbackClientFactory(options);
        await client.connect();
      }
    } catch {
      client.close();
      this.scheduleReconnect();
      return;
    }
    if (this.closed || generation !== this.generation) {
      client.close();
      return;
    }
    this.client = client;
    for (const entry of this.entries.values()) {
      if (entry.writable && !options.controlThreadIds.includes(entry.id)) client.enableThreadControl?.(entry.id);
    }
    client.on('runChanged', () => { if (generation === this.generation && !this.closed) this.emit('changed'); });
    client.on('savedState', ({ conversationId, turns, cwd, ready, revision, syncStatus, desktopActivity, queueVerified }) => {
      const entry = this.entries.get(conversationId);
      if (!entry || generation !== this.generation) return;
      entry.history = turns;
      entry.queueVerified = queueVerified === true;
      if (entry.writerHeldFor !== (turns.at(-1)?.id || '')) delete entry.writerHeldFor;
      entry.desktopActivity = desktopActivity;
      entry.syncStatus = syncStatus ?? (ready ? 'ready' : 'desktopBusy');
      entry.historyReady = true;
      entry.historyError = false;
      entry.ready = ready;
      entry.store.apply({
        type: 'snapshot', revision,
        conversationState: { id: conversationId, cwd, threadRuntimeStatus: { type: ready ? 'idle' : entry.syncStatus === 'desktopBusy' ? 'active' : 'unavailable' } },
      });
      this.emit('changed');
    });
    client.on('savedStateUnavailable', conversationId => {
      const entry = this.entries.get(conversationId);
      if (!entry || generation !== this.generation) return;
      entry.ready = false;
      entry.syncStatus = 'unavailable';
      entry.queueVerified = false;
      entry.desktopActivity = undefined;
      this.emit('changed');
    });
    client.on('desktopQueue', ({ conversationId, available, messages }) => {
      const entry = this.entries.get(conversationId);
      if (generation !== this.generation || !entry?.writable || !client.isAppServer) return;
      entry.queueAvailable = available;
      entry.desktopQueue = messages;
      this.emit('changed');
    });
    client.on('queuedMessages',({conversationId,messages})=>{if(generation!==this.generation)return;const entry=this.entries.get(conversationId);if(!entry)return;entry.nativeQueue=messages;entry.queueEpoch=(entry.queueEpoch||0)+1;this.emit('changed');});
    client.on('threadState', ({ conversationId, change }) => {
      if (generation !== this.generation) return;
      const entry = this.entries.get(conversationId);
      if (!entry) return;
      if (client.isAppServer) entry.queueVerified = false;
      try { entry.store.apply(change); entry.ready = true; entry.syncStatus = 'ready'; entry.desktopActivity = undefined; this.emit('changed'); }
      catch { this.repairEntry(entry, generation); }
    });
    client.on('disconnected', () => {
      if (generation !== this.generation || this.closed) return;
      for (const entry of this.entries.values()) entry.ready = false;
      this.emit('changed'); this.scheduleReconnect();
    });
    client.on('protocolMismatch', ({ conversationId } = {}) => {
      if(generation!==this.generation||this.closed)return;
      const entry=this.entries.get(conversationId);
      if(entry)this.repairEntry(entry,generation);
    });
    await Promise.allSettled([...this.entries.values()].map(entry => this.hydrate(entry, generation)));
  }
  async catalog({ force = false } = {}) {
    if (this.historyReader && (force || !this.catalogAt || Date.now() - this.catalogAt > 15000)) {
      // A phone can refresh the drawer while several history reads are pending.
      // Share a single desktop enumeration instead of racing multiple pages.
      this.catalogRequest ??= this.historyReader.list().then(rows => {
        this.catalogRows = rows;
        this.catalogAt = Date.now();
      }).finally(() => { this.catalogRequest = null; });
      try { await this.catalogRequest; }
      catch { if (force) throw Error('电脑会话列表刷新失败，请稍后重试'); }
    }
    const rows = new Map(this.catalogRows.map(row => [row.id, row]));
    for (const entry of this.entries.values()) {
      const row = rows.get(entry.id);
      if (row?.name && !this.configuredIds.has(entry.id)) entry.name = row.name;
      rows.set(entry.id, { ...row, id: entry.id, name: entry.name || row?.name });
    }
    return [...rows.values()];
  }
  async usage() {
    return this.historyReader?.usage ? this.historyReader.usage() : {available:false,primary:null,secondary:null,updatedAt:null,stale:true};
  }
  async createThread({ baseThreadId, name, fork = false }) {
    if (!this.allowSelectedChats || !this.chatCreator) throw Error('请先在电脑允许手机选择和新建会话');
    const base = (await this.catalog()).find(row => row.id === baseThreadId);
    if (!base) throw Error('请先选择一个已有会话作为新会话的项目');
    const entry = this.entries.get(baseThreadId);
    if (fork && (!this.client?.isAppServer || !entry?.writable || !entry.historyReady ||
      !['ready', 'historyOnly'].includes(entry.syncStatus) || activeTurn(entry.store.state) || this.client.runs?.has(baseThreadId))) {
      throw Error('请等待原会话同步或执行完成后再新建分支');
    }
    const cwd = entry?.store.state?.cwd || this.historyReader?.threadDirectories?.get(baseThreadId);
    if (!cwd) throw Error('当前会话工作目录未就绪，请选择其他项目');
    const title = (fork ? '分支 · ' + base.name : typeof name === 'string' ? name.trim() : '').slice(0, 80);
    this.reserveSlot();
    // Keep this slot reserved while the creator is waiting on the desktop.
    // Another phone may select or create a chat before that RPC finishes.
    this.pendingCreations++;
    let created;
    try {
      created = await this.chatCreator.create({ cwd, name: title, model: entry?.store.state?.latestModel,
        ...(fork ? { forkFrom: baseThreadId } : {}) });
    } finally {
      this.pendingCreations--;
    }
    const pinned = base.groupId === 'pinned';
    const row = { id: created.id, name: created.name, groupId: pinned ? 'chats' : base.groupId,
      groupName: pinned ? '其他会话' : base.groupName, groupOrder: base.groupOrder, updatedAt: Date.now() / 1000 };
    this.catalogRows.push(row);
    this.entries.set(created.id, this.makeEntry(row, true));
    this.client?.enableThreadControl(created.id);
    this.catalogAt = 0;
    this.emit('changed');
    // Opening the desktop window acquires the only writer, making the very
    // first mobile send fail. Native IPC, unlike standalone app-server, needs it.
    if (!this.client?.isAppServer) {
      try { await this.chatCreator.show(created.id); } catch { /* Already created; do not duplicate. */ }
    }
    await this.openThread(created.id);
    return { id: created.id, name: created.name };
  }
  reserveSlot() {
    if (this.entries.size + this.pendingCreations >= 24) {
      const idle = [...this.entries.values()].find(entry => !this.configuredIds.has(entry.id) &&
        !activeTurn(entry.store.state) && !this.client?.runs?.has(entry.id) && !entry.queueOperation && !entry.loadingGeneration);
      if(!idle)throw Error('多个聊天正在加载，请稍后再切换');
      this.client?.unfollowThread?.(idle.id);this.entries.delete(idle.id);clearTimeout(idle.repairTimer);
    }
  }
  makeEntry(row, writable) {
    return { ...row, writable, history: [], store: new ThreadState(), ready: false, consumed: new Set() };
  }
  async history(threadId) {
    const row=(await this.catalog()).find(row=>row.id===threadId);
    if(!row || !this.historyReader)throw Error('聊天不在可同步列表中');
    // Background history reads never acquire desktop writer ownership or load media.
    return {...row,ready:false,writable:false,historyReady:true,historyUpdatedAt:row.updatedAt??0,
      turns:await this.backgroundHistoryReader.turns(threadId,{limit:10}),questions:[],approvals:[],activeTurnId:''};
  }
  async openThread(id) {
    if (this.entries.has(id)) {
      // Unchanged saved snapshots do not emit another event. Keep the good
      // history visible and marked ready while followThread checks for updates.
      const entry = this.entries.get(id);
      this.entries.delete(id);this.entries.set(id,entry);
      void this.hydrate(entry, this.generation); return;
    }
    let row = (await this.catalog()).find(row => row.id === id);
    if (!row && this.historyReader) row = (await this.catalog({ force: true })).find(row => row.id === id);
    if (!row) {const error=Error('聊天已不存在于本机列表中');error.code='THREAD_NOT_FOUND';throw error;}
    // Another overlapping selection can finish while the catalog is loading.
    if (this.entries.has(id)) return this.openThread(id);
    this.reserveSlot();
    const entry = this.makeEntry(row, this.allowSelectedChats);
    this.entries.set(id, entry);
    if (entry.writable) this.client?.enableThreadControl(id);
    this.emit('changed');
    void this.hydrate(entry, this.generation);
  }
  async hydrate(entry, generation) {
    if (this.closed || entry.loadingGeneration === generation) return;
    entry.loadingGeneration = generation;
    entry.repairPending = false;
    const persisted = async () => {
      if (!this.historyReader || entry.historyReady || this.client?.isAppServer) return;
      try {
        const history = await this.historyReader.turns(entry.id);
        if (generation !== this.generation) return;
        entry.history = history; entry.historyReady = true; this.emit('changed');
      } catch { entry.historyError = true; }
    };
    const live = async () => {
      try {
        const client = this.client;
        const owner = await client.discoverOwner(entry.id);
        if (generation !== this.generation) return;
        entry.owner = owner;
        if(entry.resubscribe){client.unfollowThread?.(entry.id);entry.resubscribe=false;}
        await client.followThread(entry.id, owner);
        if (client.isAppServer) return;
        if(entry.nativeQueue===undefined&&this.historyReader?.queuedMessages){const epoch=entry.queueEpoch||0;const queue=await this.historyReader.queuedMessages(entry.id);if(generation===this.generation&&(entry.queueEpoch||0)===epoch)entry.nativeQueue=queue;}
        const [history]=await Promise.allSettled([
          client.loadHistory(entry.id, owner),
          client.readModelSettings ? client.readModelSettings(entry.id,owner).then(value=>{if(generation===this.generation)entry.modelSettings=value;}) : Promise.resolve(),
        ]);
        if (generation === this.generation) { if(history.status==='fulfilled')entry.historyReady = true; this.emit('changed'); }
      } catch { /* Stored history remains viewable without a live desktop owner. */ }
    };
    try { await Promise.allSettled([persisted(), live()]); }
    finally {
      if(entry.loadingGeneration===generation)entry.loadingGeneration=null;
      if(entry.repairPending&&!this.closed&&generation===this.generation){entry.repairTimer=setTimeout(()=>void this.hydrate(entry,generation),250);entry.repairTimer.unref();}
    }
  }
  repairEntry(entry,generation){
    entry.ready=false;entry.resubscribe=true;entry.repairPending=true;this.emit('changed');
    if(entry.loadingGeneration!==generation)void this.hydrate(entry,generation);
  }
  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; void this.connect(); }, 3000);
    this.reconnectTimer.unref();
  }
  fileRoot(threadId) { return this.entries.get(threadId)?.store.state?.cwd; }
  canQueueDesktop(entry) {
    return !!(this.client?.isAppServer && this.client.initialized && entry.writable && entry.historyReady &&
      entry.queueVerified && entry.queueAvailable && !this.client.runs?.has(entry.id) && !activeTurn(entry.store.state) &&
      ((entry.ready && entry.syncStatus === 'ready') || (entry.syncStatus === 'desktopBusy' && entry.history.at(-1)?.id)));
  }
  snapshot() {
    return [...this.entries.values()].map(entry => {
      const state = entry.store.state;
      const liveTurn=entry.ready?activeTurn(state):null;
      const run = this.client?.isAppServer && this.client.runs?.get(entry.id);
      const sharedTurn = !!(liveTurn && run?.turn?.id === liveTurn.turnId && run.turn.status === 'inProgress');
      const summary = summarizeThread(state);
      const turns = new Map((entry.history || []).map(turn => [turn.id, turn]));
      for (const turn of summary.turns) {
        const previous = turns.get(turn.id);
        // Replacing a Map value preserves its old insertion position. Reinsert
        // live turns in canonical order so late history hydration cannot leave
        // an ancient turn at the tail and trim a recent one from the window.
        turns.delete(turn.id);
        turns.set(turn.id, { ...turn, input: turn.input || previous?.input,
          agentMessages: turn.agentMessages?.length ? turn.agentMessages : previous?.agentMessages || [],
          timeline: turn.timeline?.length ? turn.timeline : previous?.timeline || [],
          toolResults: turn.toolResults?.length ? turn.toolResults : previous?.toolResults || [] });
      }
      const queue = this.client?.isAppServer ? entry.desktopQueue : entry.nativeQueue;
      const queueUnknown = this.client?.isAppServer && !entry.queueAvailable;
      return { id: entry.id, name: entry.name || '桌面聊天', ready: entry.ready,
        queueSupported:!this.client?.isAppServer&&!!this.historyReader?.queuedMessages,
        canQueueDesktop: this.canQueueDesktop(entry),
        queuedMessages: (queue || []).slice(0, 100).map(message => ({ id: message.id,
          text: String(message.prompt || message.context?.prompt || '').slice(0, 16000),
          status: queueUnknown ? 'outcome-unknown' : message.submission?.status || 'queued' })),
        model: state?.latestThreadSettings?.model || state?.latestModel || entry.modelSettings?.model || '', reasoningEffort:state?.latestReasoningEffort || state?.latestThreadSettings?.effort || entry.modelSettings?.reasoningEffort || '',
        serviceTier:state?.latestThreadSettings?.serviceTier??entry.modelSettings?.serviceTier??'default',
        activity: entry.ready ? summary.activity : undefined,
        syncStatus: entry.syncStatus,
        desktopActivity: entry.ready ? undefined : entry.desktopActivity,
        canFork: !!(this.allowSelectedChats && this.chatCreator && this.client?.isAppServer && entry.writable &&
          entry.historyReady && !liveTurn && !this.client.runs?.has(entry.id) && ['ready', 'historyOnly'].includes(entry.syncStatus)),
        writable: !!entry.writable, historyReady: !!entry.historyReady,
        // Only the live owner can identify the current turn; cached history may
        // still contain an inProgress status captured before a disconnection.
        // Use an empty string on the wire: Android JSONObject.optString coerces
        // JSON null into the nonempty string "null" (unlike JSON-java on the JVM).
        activeTurnId: liveTurn?.turnId ?? '',
        sharedTurn, interruptPending: sharedTurn && !!run.stopping,
        runTransition: !!run && !sharedTurn,
        revision: entry.store.revision, runtimeStatus: summary.runtimeStatus || 'unavailable',
        turns: [...turns.values()].slice(-50),
        questions: entry.ready ? pendingQuestions(state).map(q => ({ ...q, submitting: entry.consumed.has(JSON.stringify(['question', q.turnId, q.id])) })) : [],
        approvals: (liveTurn ? state?.requests || [] : []).flatMap(request => {
          const type = String(request.type || request.method || '');
          const kind = /command/i.test(type) ? 'command' : /file/i.test(type) ? 'file' : null;
          if (!kind) return [];
          const id = request.id ?? request.requestId;
          const params = request.params || {};
          if(params.turnId&&params.turnId!==liveTurn.turnId)return [];
          if(params.itemId&&!(liveTurn.items||[]).some(item=>item.id===params.itemId))return [];
          const items = getTurns(state).flatMap(turn => turn.items || []);
          const item = items.find(item => item.id === params.itemId);
          return [{ id, kind, turnId: getTurns(state).at(-1)?.turnId, decisions: (params.availableDecisions || ['accept', 'cancel']).filter(value => ['accept', 'decline', 'cancel'].includes(value)),
            command: params.command ?? item?.command ?? null, cwd: params.cwd ?? null,
            reason: params.reason ?? null, changes: kind === 'file' ? (item?.changes || []) : [],
            submitting: entry.consumed.has(JSON.stringify([getTurns(state).at(-1)?.turnId, id])) }];
        }) };
    });
  }
  async command(threadId, command, serialized = false) {
    if(!serialized&&['queue','queue-remove'].includes(command.op)){
      const entry=this.entries.get(threadId);if(!entry)throw Error('聊天尚未就绪，请等待重新连接');
      const operation=(entry.queueOperation||Promise.resolve()).catch(()=>{}).then(()=>this.command(threadId,command,true));entry.queueOperation=operation;
      try{return await operation;}finally{if(entry.queueOperation===operation)delete entry.queueOperation;}
    }
    const entry = this.entries.get(threadId);
    if (!entry || !this.client?.initialized) throw new Error('聊天尚未就绪，请等待重新连接');
    if (!this.client.isAppServer && command.queueTarget === 'desktop') throw Error('连接模式已变化，请重新同步');
    if (this.client.isAppServer && ['queue', 'queue-remove'].includes(command.op)) {
      if (command.queueTarget !== 'desktop' || !this.canQueueDesktop(entry)) throw Error('此会话暂不支持原会话排队，请重新同步');
      if (command.op === 'queue') {
        if (command.expectedLastTurnId !== (entry.history.at(-1)?.id || '')) throw Error('原会话已变化，请同步核对后再排队');
        if (entry.syncStatus !== 'desktopBusy' && !entry.desktopQueue?.length && entry.writerHeldFor !== command.expectedLastTurnId) {
          throw Error('电脑已结束这一轮，请核对最新回复后正常发送');
        }
      }
      return this.client.changeDesktopQueue(threadId, command);
    }
    if (!entry.ready) {
      if (this.client.isAppServer && entry.store.state?.threadRuntimeStatus?.type === 'active') {
        throw Error('电脑上的这一轮还在执行，请等它完成后再从手机续发');
      }
      throw Error('聊天尚未就绪，请等待重新连接');
    }
    if (!entry.writable) throw new Error('此聊天仅允许读取，请在电脑授权后操作');
    const state = entry.store.state;
    const active = activeTurn(state);
    if (command.op === 'model') {
      const {models}=await this.modelOptions(threadId);
      const model=models.find(row=>row.model===command.model);
      if(!model || !model.efforts.includes(command.effort))throw Error('模型或思考强度不在电脑可用列表中，请刷新后选择');
      if(command.serviceTier!==undefined && command.serviceTier!=='default' && !(model.serviceTiers||[]).some(tier=>tier.id===command.serviceTier&&tier.id==='priority'))throw Error('此模型未提供所选速度');
      const result=await this.client.updateModelSettings(threadId,command.model,command.effort,{ownerId:entry.owner,serviceTier:command.serviceTier});
      if(!result?.applied)throw Error('电脑未应用模型设置，请刷新重试');
      entry.modelSettings=await this.client.readModelSettings(threadId,entry.owner);
      if(entry.modelSettings?.model!==command.model || entry.modelSettings?.reasoningEffort!==command.effort)throw Error('模型设置回执尚未确认，请刷新后核对');
      if(command.serviceTier!==undefined){
        for(let i=0;i<20&&(entry.store.state?.latestThreadSettings?.serviceTier??entry.modelSettings?.serviceTier??'default')!==command.serviceTier;i++)await new Promise(resolve=>setTimeout(resolve,50));
        if((entry.store.state?.latestThreadSettings?.serviceTier??entry.modelSettings?.serviceTier??'default')!==command.serviceTier)throw Error('电脑速度设置尚未确认，请刷新后核对');
      }
      this.emit('changed');
    } else if(command.op==='queue'){
      if(this.client.isAppServer||!this.historyReader?.queuedMessages)throw Error('桌面排队状态暂不可读，请更新电脑插件');
      const epoch=entry.queueEpoch||0,stored=await this.historyReader.queuedMessages(threadId);if((entry.queueEpoch||0)===epoch)entry.nativeQueue=stored;
      if((entry.nativeQueue||[]).length>=100)throw Error('此会话已有 100 条排队消息');
      const id=randomUUID(),message={id,prompt:command.text,createdAt:Date.now(),cwd:state.cwd,submissionIntent:'queue',
        context:{prompt:command.text,addedFiles:[],fileAttachments:[],imageAttachments:[],commentAttachments:[],ideContext:null,messageThreadId:randomUUID()},
        submission:{hostId:'local',status:'queued',queueModeOverride:'queue'}};
      await this.client.setQueuedFollowUps(threadId,[...(entry.nativeQueue||[]),message],{ownerId:entry.owner});this.emit('changed');return {accepted:true,queued:true,messageId:id};
    } else if(command.op==='queue-remove'){
      if(this.client.isAppServer)throw Error('此连接不支持桌面排队');
      if(!(entry.nativeQueue||[]).some(row=>row.id===command.messageId))throw Error('排队消息已变化，请刷新');
      await this.client.removeQueuedMessage(threadId,command.messageId,entry.owner);this.emit('changed');
    } else if (command.op === 'start') {
      if (active) throw new Error('聊天正在执行，请等待完成或使用追加指令');
      if (this.client.isAppServer && entry.desktopQueue?.length) throw Error('原会话有消息正在排队，请先核对队列');
      try {
        await this.client.startTurn(threadId, command.text, { ownerId: entry.owner, expectedLastTurnId: command.expectedLastTurnId });
        delete entry.writerHeldFor;
      } catch (error) {
        if (this.client.isAppServer && error.code === 'WRITER_HELD') entry.writerHeldFor = command.expectedLastTurnId;
        throw error;
      }
    } else if (command.op === 'steer') {
      if (!active) throw new Error('没有正在执行的任务');
      if (!command.turnId || command.turnId !== active.turnId) throw Error('任务已变化，请核对后重新发送');
      await this.client.steerTurn(threadId, command.text, { ownerId: entry.owner, cwd: state.cwd, expectedTurnId: command.turnId });
    } else if (command.op === 'interrupt') {
      if (!active || command.turnId !== active.turnId) throw new Error('任务已变化，请刷新后重试');
      await this.client.interruptTurn(threadId, active.turnId, entry.owner);
    } else if (command.op === 'answer') {
      const request = pendingQuestions(state).find(q => q.id === command.requestId && q.turnId === command.turnId);
      if (!request) throw Error('问题已处理或任务已变化，请刷新');
      const answers = validateAnswers(request, command.answers);
      const key = JSON.stringify(['question', request.turnId, request.id]);
      if (entry.consumed.has(key)) throw Error('回答已提交，请等待电脑确认');
      entry.consumed.add(key);
      if (entry.consumed.size > 1000) entry.consumed.delete(entry.consumed.values().next().value);
      if (request.kind === 'native') await this.client.replyUserInput(threadId, request.id, answers, entry.owner);
      else {
        const replies = request.questions.map(q => ({ questionItemId: q.id, question: q.title, answer: answers[q.id].answers[0] }));
        await this.client.steerTurn(threadId, '<send_user_message_question_reply>\n' + JSON.stringify(replies) + '\n</send_user_message_question_reply>', { ownerId: entry.owner, cwd: state.cwd, expectedTurnId: request.turnId });
      }
      this.emit('changed');
    } else if (command.op === 'approve') {
      if (command.turnId && command.turnId !== active?.turnId) throw new Error('审批轮次已变化，请刷新后操作');
      const request = state.requests?.find(value => (value.id ?? value.requestId) === command.requestId);
      if (!request) throw new Error('审批已失效');
      const key = JSON.stringify([getTurns(state).at(-1)?.turnId, command.requestId]);
      if (entry.consumed.has(key)) throw new Error('审批已提交，请等待桌面确认');
      const available = request.params?.availableDecisions || ['accept', 'cancel'];
      if (!['accept', 'decline', 'cancel'].includes(command.decision) || !available.includes(command.decision)) throw new Error('不支持该审批选项');
      const type = String(request.type || request.method || '');
      const method = /command/i.test(type) ? 'replyCommandApproval' : /file/i.test(type) ? 'replyFileApproval' : null;
      if (!method) throw new Error('此请求需在桌面处理');
      // A timeout is uncertain: never automatically replay an approval with a new ID.
      entry.consumed.add(key);
      if (entry.consumed.size > 1000) entry.consumed.delete(entry.consumed.values().next().value);
      await this.client[method](threadId, command.requestId, command.decision, entry.owner);
    } else throw new Error('不支持的操作');
    return { accepted: true };
  }
  async modelOptions(threadId){
    const entry=this.entries.get(threadId);
    if(!entry?.ready)throw Error('桌面聊天尚未就绪');
    if(!this.modelCatalog || Date.now()-this.modelCatalogAt>60000){
      if(!this.historyReader?.models)throw Error('当前桌面版本不支持模型列表');
      this.modelCatalog=await this.historyReader.models();this.modelCatalogAt=Date.now();
    }
    entry.modelSettings=await this.client.readModelSettings(threadId,entry.owner);
    return {models:this.modelCatalog,current:{model:entry.modelSettings?.model||'',effort:entry.modelSettings?.reasoningEffort||'',serviceTier:entry.store.state?.latestThreadSettings?.serviceTier??entry.modelSettings?.serviceTier??'default'}};
  }
  close() { this.closed = true; ++this.generation; clearTimeout(this.reconnectTimer); clearInterval(this.refreshTimer);for(const entry of this.entries.values())clearTimeout(entry.repairTimer);this.client?.close(); this.historyReader?.close();if(this.backgroundHistoryReader!==this.historyReader)this.backgroundHistoryReader?.close(); }
}
