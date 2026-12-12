package dev.codexlan.remote;

import org.json.*;
import java.util.*;

/** Display acknowledged sends immediately; never re-submit an uncertain operation. */
final class SentMessages {
    private static final class Pending {
        final String id, text, turnId;
        final Set<String> before;
        Pending(String id, String text, Set<String> before, String turnId) {
            this.id = id; this.text = text; this.before = new HashSet<>(before); this.turnId = turnId;
        }
    }
    private final Map<String,List<Pending>> pending = new HashMap<>();
    private final Map<String,Set<String>> matched = new HashMap<>();

    static Map<String,String> users(JSONObject thread) throws Exception { return users(thread, ""); }
    private static Map<String,String> users(JSONObject thread, String turnId) throws Exception {
        Map<String,String> out = new LinkedHashMap<>();
        JSONArray turns = thread == null ? null : thread.optJSONArray("turns");
        if (turns != null) for (int i = 0; i < turns.length(); i++) {
            JSONObject turn = turns.getJSONObject(i);
            if (!turnId.isEmpty() && !turnId.equals(turn.optString("id"))) continue;
            JSONArray timeline = MobileState.timeline(turn);
            for (int j = 0; j < timeline.length(); j++) {
                JSONObject item = timeline.getJSONObject(j);
                if (!item.optString("type").equals("user")) continue;
                String key = item.optString("clientMessageId").isEmpty()
                    ? turn.optString("id") + ":" + item.optString("id", "item-" + j) : "client:" + item.optString("clientMessageId");
                out.put(key, item.optString("text").trim());
            }
        }
        return out;
    }
    synchronized void accepted(String chat, String id, String text, Set<String> before) {
        accepted(chat, id, text, before, "");
    }
    synchronized void accepted(String chat, String id, String text, Set<String> before, String turnId) {
        List<Pending> rows = pending.computeIfAbsent(chat, k -> new ArrayList<>());
        if (rows.stream().noneMatch(row -> row.id.equals(id))) rows.add(new Pending(id, text, before, turnId));
    }
    synchronized JSONObject project(JSONObject thread) throws Exception {
        String chat = thread.optString("id");
        List<Pending> rows = pending.get(chat);
        if (rows == null || rows.isEmpty()) return thread;
        Map<String,String> canonical = users(thread);
        Set<String> consumed = matched.computeIfAbsent(chat, k -> new HashSet<>());
        JSONArray visible = new JSONArray();
        JSONArray turns = thread.optJSONArray("turns");
        JSONObject last = turns == null || turns.length() == 0 ? null : turns.optJSONObject(turns.length() - 1);
        Map<String,String> latestUsers = null;
        Iterator<Pending> iterator = rows.iterator();
        while (iterator.hasNext()) {
            Pending row = iterator.next();
            Map<String,String> candidates = canonical;
            boolean steer = !row.turnId.isEmpty();
            if (steer) {
                if (thread.optBoolean("metadataOnly") || last == null) continue;
                // A stop can win after a steer receipt but before the model consumes it.
                // Never match that provisional bubble to a later turn with the same text.
                if (!row.turnId.equals(last.optString("id"))) { iterator.remove(); continue; }
                if (latestUsers == null) latestUsers = users(thread, row.turnId);
                candidates = latestUsers;
            }
            String found = null;
            for (Map.Entry<String,String> entry : candidates.entrySet()) {
                if (!row.before.contains(entry.getKey()) && !consumed.contains(entry.getKey()) && row.text.trim().equals(entry.getValue())) {
                    found = entry.getKey(); break;
                }
            }
            if (found != null) { consumed.add(found); iterator.remove(); continue; }
            JSONObject bubble = new JSONObject().put("id", row.id).put("text", row.text);
            if (steer) {
                String status = last.optString("status");
                boolean finished = Arrays.asList("completed", "interrupted", "cancelled", "failed").contains(status);
                bubble.put("delivery", finished ? "本轮已结束 · 未确认采用这条插话" : "插话已提交 · 等待本轮接收");
            }
            visible.put(bubble);
        }
        consumed.retainAll(canonical.keySet());
        if (rows.isEmpty()) pending.remove(chat);
        return MobileState.copyFields(thread).put("confirmedMessages", visible);
    }
}
