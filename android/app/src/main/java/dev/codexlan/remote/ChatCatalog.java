package dev.codexlan.remote;

import org.json.*;
import java.util.*;

final class ChatCatalog {
    static List<JSONObject> rows(JSONObject state) throws Exception {
        LinkedHashMap<String,JSONObject> rows=new LinkedHashMap<>();
        for(String key:new String[]{"catalog","threads"}){
            JSONArray source=state.optJSONArray(key);if(source==null)continue;
            for(int i=0;i<source.length();i++){
                JSONObject next=source.getJSONObject(i);String id=next.getString("id");JSONObject row=rows.get(id);
                if(row==null){ row=new JSONObject(); rows.put(id,row); }
                // The drawer never needs the transcript or private tool detail.
                for (String field : new String[]{"id","groupId","groupName","groupOrder","order","pinned","projectPinned","updatedAt",
                        "name","ready","historyReady","syncStatus","activeTurnId","sharedTurn","interruptPending","metadataOnly","writable","canFork","canQueueDesktop"}) {
                    if (!next.has(field)) continue;
                    if ("threads".equals(key) && row.has(field) && !Arrays.asList("ready","historyReady","syncStatus","activeTurnId","sharedTurn","interruptPending","metadataOnly","writable","canFork","canQueueDesktop").contains(field)) continue;
                    row.put(field,next.get(field));
                }
            }
        }
        ArrayList<JSONObject> result=new ArrayList<>(rows.values());
        result.sort(Comparator.comparingInt((JSONObject row)->row.optInt("groupOrder",Integer.MAX_VALUE)).thenComparing(row->row.optString("groupId","chats")).thenComparingInt(row->row.optInt("order",Integer.MAX_VALUE)));
        return result;
    }
}
