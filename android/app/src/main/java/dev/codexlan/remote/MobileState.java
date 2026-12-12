package dev.codexlan.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.LinkedHashMap;
import java.util.Iterator;

/** Merge wire snapshots without erasing locally retained history on a reconnect. */
final class MobileState {
    static JSONObject findThread(JSONObject state, String id) {
        JSONArray rows = state == null ? null : state.optJSONArray("threads");
        if (rows != null) for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row != null && row.optString("id").equals(id)) return row;
        }
        return null;
    }
    static boolean needsSelection(JSONObject snapshot, String id) {
        if (id == null || id.isEmpty()) return false;
        JSONObject row = findThread(snapshot, id);
        return row == null || row.optBoolean("metadataOnly");
    }
    static boolean canApplyDelta(JSONObject previous, JSONObject incoming) {
        return !"delta".equals(incoming.optString("sync")) || (previous != null &&
            incoming.optLong("baseVersion", -1) == previous.optLong("version", -2));
    }
    static String lastTurnId(JSONObject thread) {
        JSONArray turns = thread == null ? null : thread.optJSONArray("turns");
        JSONObject last = turns == null || turns.length() == 0 ? null : turns.optJSONObject(turns.length()-1);
        return last == null ? "" : last.optString("id");
    }
    // A queue accepted by the desktop is not permission to steer, stop, answer
    // or approve anything in the desktop-owned turn.
    static boolean canQueueDesktop(JSONObject state, JSONObject thread) {
        if (state == null || !state.optBoolean("online") || thread == null || !thread.optBoolean("canQueueDesktop")
            || !thread.optBoolean("writable") || !thread.optBoolean("historyReady") || thread.optBoolean("metadataOnly")
            || thread.optString("id").isEmpty() || !thread.optString("id").equals(state.optString("selectedThreadId"))
            || !activeTurnId(thread).isEmpty()) return false;
        if (thread.optBoolean("ready")) return "ready".equals(thread.optString("syncStatus"));
        return "desktopBusy".equals(thread.optString("syncStatus")) && !lastTurnId(thread).isEmpty();
    }
    static boolean desktopQueueMode(JSONObject state, JSONObject thread) {
        if (!canQueueDesktop(state,thread)) return false;
        JSONArray pending = thread.optJSONArray("queuedMessages");
        return "desktopBusy".equals(thread.optString("syncStatus")) || pending != null && pending.length() > 0;
    }
    static String effectiveSendMode(JSONObject thread, String preferred) {
        // Shared turns use steer; the desktop queue is a separate action.
        return thread != null && thread.optBoolean("queueSupported") ? preferred : "steer";
    }
    static String replacementSelection(JSONArray catalog,String missing){
        if(catalog!=null)for(int i=0;i<catalog.length();i++){JSONObject row=catalog.optJSONObject(i);if(row!=null&&!row.optString("id").isEmpty()&&!row.optString("id").equals(missing))return row.optString("id");}return "";
    }
    static JSONObject mergeHistory(JSONObject previous,JSONObject history) throws Exception {
        JSONObject result=copyFields(previous);JSONArray before=previous.optJSONArray("threads"),after=new JSONArray();boolean found=false;
        if(before!=null)for(int i=0;i<before.length();i++){
            JSONObject row=before.getJSONObject(i);
            if(row.optString("id").equals(history.optString("id"))){found=true;
                if((row.optBoolean("ready")||row.has("syncStatus"))&&!row.optBoolean("metadataOnly"))row=copyFields(row);
                else{
                    JSONObject live=row;
                    LinkedHashMap<String,JSONObject> turns=new LinkedHashMap<>();for(JSONObject source:new JSONObject[]{row,history}){JSONArray items=source.optJSONArray("turns");if(items!=null)for(int j=0;j<items.length();j++){JSONObject turn=items.getJSONObject(j);String id=turn.getString("id");turns.remove(id);turns.put(id,turn);}}
                    // Stored content fills the cache; the latest live status always wins.
                    JSONArray liveTurns=live.optJSONArray("turns");if(live.optBoolean("ready")&&liveTurns!=null)for(int j=0;j<liveTurns.length();j++){JSONObject current=liveTurns.getJSONObject(j),cached=turns.get(current.optString("id"));if(cached!=null){cached=copyFields(cached);for(String field:new String[]{"status","failureReason","startedAtMs"})if(current.has(field))cached.put(field,current.get(field));turns.put(current.optString("id"),cached);}}
                    while(turns.size()>50)turns.remove(turns.keySet().iterator().next());row=copyFields(history).put("turns",new JSONArray(turns.values()));
                    if(live.optBoolean("ready")||live.has("syncStatus"))for(String field:new String[]{"syncStatus","desktopActivity","canFork","canQueueDesktop","ready","writable","activeTurnId","sharedTurn","interruptPending","runTransition","approvals","questions","queueSupported","queuedMessages","metadataOnly","model","reasoningEffort","serviceTier","revision","runtimeStatus","activity"})if(live.has(field))row.put(field,live.get(field));
                }
                row.put("historyUpdatedAt",history.optLong("historyUpdatedAt"));}
            after.put(row);
        }
        if(!found)after.put(history);result.put("threads",after);return result;
    }
    static boolean viewportAtBottom(int count,int lastVisible,int lastBottom,int height,int paddingBottom,int tolerance){
        return count==0||(lastVisible>=count-1&&lastBottom<=height-paddingBottom+tolerance);
    }
    static boolean pollObsolete(long started,long current,String requested,String selected,boolean sameClient){
        return started!=current || !sameClient || !java.util.Objects.equals(requested,selected);
    }
    static String connectionAddress(String value) throws Exception {
        String input=value.trim();if(!input.contains("://"))input="https://"+input;
        java.net.URI uri=new java.net.URI(input);int port=uri.getPort()==-1?9443:uri.getPort();
        if(!"https".equals(uri.getScheme()) || uri.getHost()==null || uri.getRawUserInfo()!=null || uri.getRawQuery()!=null || uri.getRawFragment()!=null || (uri.getPath()!=null&&!uri.getPath().isEmpty()&&!"/".equals(uri.getPath())) || port<1 || port>65535)throw new Exception("请输入电脑 IP:端口，仅支持 HTTPS 连接");
        return new java.net.URI("https",null,uri.getHost(),port,null,null,null).toASCIIString();
    }
    static String composerAction(JSONObject state, JSONObject thread, boolean sending, String draft) {
        return composerAction(state,thread,sending,draft,"auto");
    }
    static String composerAction(JSONObject state, JSONObject thread, boolean sending, String draft,String mode) {
        if (!unavailableReason(state,thread,sending).isEmpty()) return "none";
        boolean active=!activeTurnId(thread).isEmpty(), hasText=draft!=null && !draft.trim().isEmpty();
        if (desktopQueueMode(state, thread)) return hasText ? "queue" : "none";
        if(active&&hasText&&"steer".equals(mode))return "steer";
        if(active&&hasText&&"queue".equals(mode)&&!thread.optBoolean("queueSupported"))return "none";
        boolean queued=thread.optBoolean("queueSupported")&&(active||thread.optJSONArray("queuedMessages")!=null&&thread.optJSONArray("queuedMessages").length()>0);
        return hasText ? (queued?"queue":active ? "steer" : "start") : active ? "interrupt" : "none";
    }
    static JSONArray timeline(JSONObject turn) throws Exception {
        JSONArray ordered=turn.optJSONArray("timeline");
        if(ordered!=null && ordered.length()>0){
            boolean hasUser=false;for(int i=0;i<ordered.length();i++)if("user".equals(ordered.getJSONObject(i).optString("type")))hasUser=true;
            if(hasUser || turn.optString("input").isEmpty())return ordered;
            JSONArray result=new JSONArray().put(new JSONObject().put("id","legacy-input").put("type","user").put("text",turn.optString("input")));
            for(int i=0;i<ordered.length();i++)result.put(ordered.get(i));return result;
        }
        JSONArray result=new JSONArray(), replies=turn.optJSONArray("agentMessages"), tools=turn.optJSONArray("toolResults"), types=turn.optJSONArray("itemTypes");
        if(!turn.optString("input").isEmpty())result.put(new JSONObject().put("type","user").put("text",turn.optString("input")));
        int reply=0;java.util.HashSet<Integer> used=new java.util.HashSet<>();
        if(types!=null)for(int i=0;i<types.length();i++){
            String type=types.optString(i);
            if("agentMessage".equals(type) && replies!=null && reply<replies.length())result.put(new JSONObject().put("type","message").put("text",replies.getString(reply++)));
            else if(tools!=null)for(int j=0;j<tools.length();j++)if(!used.contains(j) && type.equals(tools.getJSONObject(j).optString("type"))){JSONObject tool=new JSONObject(tools.getJSONObject(j).toString());tool.put("toolType",type).put("type","tool");result.put(tool);used.add(j);break;}
        }
        if(replies!=null)while(reply<replies.length())result.put(new JSONObject().put("type","message").put("text",replies.getString(reply++)));
        if(tools!=null)for(int j=0;j<tools.length();j++)if(!used.contains(j)){JSONObject tool=new JSONObject(tools.getJSONObject(j).toString());tool.put("toolType",tool.optString("type")).put("type","tool");result.put(tool);}
        return result;
    }
    static boolean canQuickApprove(JSONObject request, String details) {
        if (details == null || details.trim().isEmpty() || details.length() > 1200 || request.optBoolean("truncated")) return false;
        if ("command".equals(request.optString("kind"))) {
            Object command = request.opt("command");
            return command instanceof String && !((String) command).trim().isEmpty();
        }
        if (!"file".equals(request.optString("kind"))) return false;
        JSONArray changes = request.optJSONArray("changes");
        if (changes == null || changes.length() == 0) return false;
        for (int i = 0; i < changes.length(); i++) {
            JSONObject change = changes.optJSONObject(i);
            if (change == null || change.optBoolean("truncated")) return false;
            Object diff = change.opt("diff");
            // The desktop's actual file-change schema supplies a complete diff
            // string. Unknown object encodings must be reviewed in the chat.
            if (!(diff instanceof String) || ((String) diff).trim().isEmpty()) return false;
        }
        return true;
    }
    static String activeTurnId(JSONObject thread) {
        if (thread == null || !thread.optBoolean("ready") || thread.optBoolean("metadataOnly")) return "";
        if (thread.has("activeTurnId")) {
            Object id = thread.opt("activeTurnId");
            return id instanceof String && !"null".equals(id) ? (String) id : "";
        }
        // Compatibility with older gateways: only the latest live turn counts.
        JSONArray turns = thread.optJSONArray("turns");
        JSONObject last = turns == null || turns.length() == 0 ? null : turns.optJSONObject(turns.length() - 1);
        return last != null && "inProgress".equals(last.optString("status")) ? last.optString("id") : "";
    }
    static String draftTarget(JSONObject thread) {
        String turn = activeTurnId(thread);
        return turn.isEmpty() ? "start:" + lastTurnId(thread) : "steer:" + turn;
    }
    // Captured before opening a confirmation dialog, then checked again at
    // submission. A fresh turn in the same chat is a different target.
    static boolean canControlTurn(JSONObject state, JSONObject thread, String chat, String turn, boolean sending) {
        return chat != null && !chat.isEmpty() && turn != null && !turn.isEmpty()
            && unavailableReason(state,thread,sending).isEmpty()
            && chat.equals(state.optString("selectedThreadId")) && chat.equals(thread.optString("id"))
            && turn.equals(activeTurnId(thread)) && !desktopQueueMode(state,thread);
    }
    static String unavailableReason(JSONObject state, JSONObject thread, boolean sending) {
        if (sending) return "正在提交，请稍候…";
        if (state == null || !state.optBoolean("online")) return "连接中断，草稿已保留";
        if (thread == null || thread.optBoolean("metadataOnly") || !state.optString("selectedThreadId").isEmpty()
            && !state.optString("selectedThreadId").equals(thread.optString("id"))) return "正在加载所选会话";
        if (thread.optBoolean("interruptPending")) return "已请求停止，等待本轮结束";
        if (thread.optBoolean("runTransition")) return "正在同步任务状态";
        switch (thread.optString("syncStatus")) {
            case "desktopBusy": return canQueueDesktop(state, thread) ? "" : "电脑正在处理 · 暂时无法排队";
            case "historyOnly": return "仅可查看历史 · 原会话写入状态未知";
            case "unavailable": return "暂时无法读取电脑会话";
            case "syncing": return "正在同步最新消息";
        }
        if (!thread.optBoolean("ready")) return "聊天历史可读，请先在电脑打开该聊天，或点击重新同步";
        if (!thread.optBoolean("writable", true)) return "此聊天仅允许读取，需要在电脑授权后发送";
        JSONArray queue = thread.optJSONArray("queuedMessages");
        if (queue != null && queue.length() > 0 && !thread.optBoolean("queueSupported") && !canQueueDesktop(state, thread))
            return "排队状态待确认，请先同步核对";
        return "";
    }
    static JSONObject copyFields(JSONObject source) throws Exception {
        JSONObject result=new JSONObject();java.util.Iterator<String> keys=source.keys();
        while(keys.hasNext()){String key=keys.next();result.put(key,source.get(key));}return result;
    }
    static JSONObject merge(JSONObject previous, JSONObject incoming) throws Exception {
        if(incoming!=null&&!canApplyDelta(previous,incoming))throw new Exception("增量同步基线已变化，需要完整同步");
        LinkedHashMap<String, JSONObject> threads = new LinkedHashMap<>();
        for (JSONObject source : new JSONObject[] { previous, incoming }) {
            JSONArray values = source == null ? null : source.optJSONArray("threads");
            if (values == null) continue;
            for (int i = 0; i < values.length(); i++) {
                JSONObject thread = copyFields(values.getJSONObject(i));
                if (source == previous) {
                    // Cached turns are immutable. Do not deep-copy every chat for
                    // each token, or re-expose stale controls after reconnection.
                    thread.put("ready", false).put("activeTurnId", "").put("approvals", new JSONArray()).put("questions", new JSONArray());
                    thread.remove("desktopActivity"); thread.remove("syncStatus"); thread.remove("canFork");
                    thread.remove("canQueueDesktop"); thread.remove("queuedMessages");
                    thread.remove("sharedTurn"); thread.remove("interruptPending"); thread.remove("runTransition");
                    threads.put(thread.getString("id"), thread);
                    continue;
                }
                String id = thread.getString("id"); JSONObject old = threads.get(id);
                if (old != null && !thread.optBoolean("historyReady", true) && !thread.optBoolean("ready")
                    && thread.optJSONArray("turns") != null && thread.optJSONArray("turns").length() == 0) {
                    // Initial /select can arrive before the server has read the history.
                    thread.put("turns", old.optJSONArray("turns"));
                    threads.put(id, thread);
                    continue;
                }
                LinkedHashMap<String, JSONObject> turns = new LinkedHashMap<>();
                for (JSONObject version : new JSONObject[] { old, thread }) {
                    JSONArray entries = version == null ? null : version.optJSONArray("turns"); if (entries == null) continue;
                    for (int j = 0; j < entries.length(); j++) {
                        JSONObject next = version == old ? entries.getJSONObject(j) : copyFields(entries.getJSONObject(j)); String key = next.getString("id");
                        JSONObject prior = turns.get(key);
                        if (prior != null && !next.optBoolean("previewOnly")) {
                            if (next.optString("input").isEmpty()) next.put("input", prior.optString("input"));
                            if (next.optJSONArray("agentMessages") == null || next.getJSONArray("agentMessages").length() == 0) next.put("agentMessages", prior.optJSONArray("agentMessages"));
                            if (next.optJSONArray("timeline") == null || next.getJSONArray("timeline").length() == 0) next.put("timeline", prior.optJSONArray("timeline"));
                        }
                        // Incoming order is authoritative, including when repairing
                        // a cached snapshot whose last entry was actually old.
                        turns.remove(key); turns.put(key, next);
                    }
                }
                JSONArray order=thread.optJSONArray("turnOrder");
                if(source==incoming&&order!=null){LinkedHashMap<String,JSONObject> ordered=new LinkedHashMap<>();for(int j=0;j<order.length();j++){String key=order.getString(j);JSONObject value=turns.get(key);if(value==null)throw new Exception("聊天缓存缺失，需要完整同步");ordered.put(key,value);}turns=ordered;}
                while (turns.size() > 50) turns.remove(turns.keySet().iterator().next());
                thread.put("turns", new JSONArray(turns.values())); threads.put(id, thread);
            }
        }
        // Keep all catalog chats; each chat retains a bounded recent-turn window.
        JSONObject result = new JSONObject().put("threads", new JSONArray(threads.values()));
        if (previous != null) result.put("selectedThreadId", previous.optString("selectedThreadId"));
        if (incoming != null) result.put("version", incoming.optLong("version")).put("savedAt", System.currentTimeMillis());
        if(incoming!=null&&incoming.has("desktopVersion"))result.put("desktopVersion",incoming.optString("desktopVersion"));else if(previous!=null)result.put("desktopVersion",previous.optString("desktopVersion"));
        JSONObject connections=incoming==null?null:incoming.optJSONObject("connectionAddresses");if(connections==null&&previous!=null)connections=previous.optJSONObject("connectionAddresses");if(connections!=null)result.put("connectionAddresses",connections);
        return result;
    }
    static JSONObject offline(JSONObject value) throws Exception {
        // Copy the envelopes only; immutable message bodies may span many MB.
        JSONObject result = copyFields(value).put("online", false);
        JSONArray threads = value.optJSONArray("threads"), cleared = new JSONArray();
        if (threads != null) result.put("threads", cleared);
        if (threads != null) for (int i = 0; i < threads.length(); i++) {
            JSONObject row = copyFields(threads.getJSONObject(i));
            cleared.put(row);
            row.put("ready", false).put("activeTurnId", "").put("approvals", new JSONArray()).put("questions", new JSONArray());
            row.remove("desktopActivity"); row.remove("syncStatus"); row.remove("canFork");
            row.remove("canQueueDesktop"); row.remove("queuedMessages");
            row.remove("sharedTurn"); row.remove("interruptPending"); row.remove("runTransition");
        }
        return result;
    }
    static JSONArray alerts(JSONObject previous, JSONObject current) throws Exception {
        LinkedHashMap<String, String> statuses = new LinkedHashMap<>();
        LinkedHashMap<String, Long> liveBaselines = new LinkedHashMap<>();
        JSONArray before = previous == null ? null : previous.optJSONArray("threads");
        if (before != null) for (int i = 0; i < before.length(); i++) {
            JSONArray turns = before.getJSONObject(i).optJSONArray("turns"); if (turns == null) continue;
            JSONObject thread = before.getJSONObject(i); long latest = 0;
            for (int j = 0; j < turns.length(); j++) { JSONObject turn = turns.getJSONObject(j); statuses.put(thread.getString("id") + ":" + turn.getString("id"), turn.optString("status")); latest = Math.max(latest, turn.optLong("startedAtMs")); }
            if (previous.optBoolean("online") && (thread.optBoolean("ready") || thread.has("desktopActivity")) && thread.optBoolean("historyReady")) liveBaselines.put(thread.getString("id"), latest);
        }
        JSONArray result = new JSONArray(), threads = current.optJSONArray("threads");
        if (threads == null) return result;
        for (int i = 0; i < threads.length(); i++) {
            JSONObject thread = threads.getJSONObject(i); String threadId = thread.getString("id");
            if (!thread.optBoolean("ready")) continue;
            JSONArray turns = thread.optJSONArray("turns");
            if (turns != null) for (int j = 0; j < turns.length(); j++) {
                JSONObject turn = turns.getJSONObject(j); String id = turn.getString("id"), status = turn.optString("status");
                String failure=turn.optString("failureReason");boolean limited=failure.equals("quota")||failure.equals("rateLimit")||failure.equals("contextLimit");
                boolean finished = status.equals("completed") || status.equals("failed") || limited&&(status.equals("interrupted")||status.equals("cancelled"));
                boolean newlyFinished = !statuses.containsKey(threadId + ":" + id) && liveBaselines.containsKey(threadId)
                    && turn.optLong("startedAtMs") > liveBaselines.get(threadId);
                if (finished && ("inProgress".equals(statuses.get(threadId + ":" + id)) || newlyFinished))
                    result.put(new JSONObject().put("kind", "result").put("threadId", threadId).put("turnId", id).put("status", status).put("failureReason",failure));
            }
            JSONArray approvals = thread.optJSONArray("approvals");
            if (approvals != null) for (int j = 0; j < approvals.length(); j++) {
                JSONObject approval = approvals.getJSONObject(j);
                if (!approval.optBoolean("submitting")) result.put(new JSONObject().put("kind", "approval").put("threadId", threadId).put("request", approval));
            }
        }
        return result;
    }
}
