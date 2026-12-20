package top.raymor.alter.node.hit;

import android.content.Context;
import android.os.ParcelFileDescriptor;
import android.webkit.MimeTypeMap;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.Date;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

import static top.raymor.alter.node.hit.HitWire.json;

final class HitApp {
    private static final String IM = "com.huawei.im.esdk.";
    private static final String BOX = "com.huawei.it.hwbox.";
    private static final String DRIVE = "com.huawei.sharedrive.sdk.android.";
    private static final String ROAM = "com.huawei.espace.service.queryroamingmessage";
    private static final String RECENT = "com.huawei.espace.service.queryrecentsessions";
    private static final String COMPLETE = "local_um_download_file_finish";
    private static final Pattern UM = Pattern.compile("/:um_begin\\{.*?\\}/:um_end", Pattern.DOTALL);
    private static final int CACHE_SIZE = 512;

    static final class Failure extends Exception {
        final String code;
        Failure(String code, String message) { super(message); this.code = code; }
    }

    private record Asset(Object instant, Object media, JSONObject metadata) {}
    private final Context context;
    private final String version;
    private final HitReflection r;
    private final HitSpaceDownloads spaceDownloads;
    private final HitImConnection im;
    private final Map<String, Asset> assets = new LinkedHashMap<>(CACHE_SIZE, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Asset> entry) { return size() > CACHE_SIZE; }
    };
    private final Set<String> uncertainDownloads = new HashSet<>();
    private String cachedAccount;
    private Class<?> receiver;

    HitApp(Context context, String version) {
        this.context = context;
        this.version = version;
        r = new HitReflection(context.getClassLoader());
        spaceDownloads = new HitSpaceDownloads(r);
        im = new HitImConnection(r, version);
    }

    private void noArgs(Class<?> owner, String prefix, String... names) {
        for (String name : names) r.method(prefix + name, owner, name);
    }

    String lastMember() { return "HIT " + version + " · " + r.lastMember(); }

    String check() {
        try {
            Class<?> service = r.type(IM + "service.EspaceService");
            noArgs(service, "service.", "i", "isRequestAble");
            Class<?> account = r.type(IM + "common.CommonVariables");
            noArgs(account, "account.", "i", "E");
            im.check(service, account);
            Class<?> query = r.type("com.huawei.espacebundlesdk.process.HighPriorityQueryProxy");
            noArgs(query, "query.", "instance");
            r.method("roam", query, "getRoamingMessage", int.class, String.class, String.class, int.class, long.class, int.class);
            r.method("recent", query, "queryRecentSessions", long.class);
            noArgs(r.returns("roam"), "ticket.", "a", "c", "d");
            Class<?> broadcast = r.type(IM + "common.LocalBroadcast");
            Class<?> transfer = r.type(IM + "module.um.b0");
            receiver = r.type(IM + "common.BaseReceiver");
            Class<?> base = r.type(IM + "common.BaseData");
            r.method("receive", receiver, "onReceive", String.class, base);
            noArgs(broadcast, "bus.", "e");
            noArgs(transfer, "transfer.", "r");
            for (Class<?> channel : java.util.Arrays.asList(broadcast, transfer)) {
                String prefix = channel == broadcast ? "bus." : "transfer.";
                r.method(prefix + "listen", channel, "a", receiver, String[].class);
                r.method(prefix + "unlisten", channel, "c", receiver, String[].class);
            }
            Class<?> envelope = r.type(IM + "common.LocalBroadcast$ReceiveData");
            noArgs(envelope, "envelope.", "check");
            r.field("response", envelope, "data");
            Class<?> response = r.type(IM + "data.GetRoamingMessageData");
            noArgs(response, "page.", "getMessageList", "getEndMsgId", "getBaseId", "getMsg");
            noArgs(r.type("com.huawei.ecs.mip.msg.MsgQueryRoamingMsgV2Ack"), "ack.", "getChatInfos");
            noArgs(r.type(IM + "data.QueryRecentSessionsResponse"), "recent.", "getRecordList");
            noArgs(r.type(IM + "data.QueryRecentSessionsResponse$RecentSession"), "session.",
                "getRcType", "getTarget", "getName", "getNativeName", "getLastTime", "getLastMessage");
            noArgs(r.type(IM + "dao.impl.o1"), "recents.", "k");
            Class<?> handler = r.type(IM + "module.directmsg.DirectMsgEventHandler");
            r.field("mentions.instance", handler, "INSTANCE");
            r.field("mentions.counter", handler, "atMsgUnreadCounter");
            r.field("mentions.byGroup", r.type(IM + "module.directmsg.a"), "a");
            noArgs(r.type(IM + "data.entity.RecentChatContact"), "local.",
                "getType", "getTarget", "getDisplay", "getUnReadMsgsCount", "getEndTime", "getMessageDaoId");
            r.method("local.messages", r.type(IM + "dao.impl.w0"), "B0", List.class);
            Class<?> groups = r.type(IM + "contacts.group.ConstGroupManager");
            noArgs(groups, "groups.", "R");
            r.method("groups.list", groups, "C", boolean.class);
            noArgs(r.type(IM + "data.ConstGroup"), "group.", "getGroupId", "getUIName", "getName", "isTeam", "getGroupSpaceInfo");
            Class<?> spaceInfo = r.type(IM + "msghandler.json.GroupSpaceInfoJson");
            r.constructor("spaceInfo", spaceInfo);
            r.method("spaceInfo.decode", spaceInfo, "decodeJson", String.class);
            r.field("spaceId", spaceInfo, "groupSpaceId");
            Class<?> message = r.type(IM + "data.Message");
            noArgs(message, "message.", "getFrom", "getTo", "getJid", "getNickname", "getBody",
                "getMessageId", "getDateTime", "getType", "getContentType");
            Class<?> instant = r.type(IM + "data.entity.InstantMessage");
            r.method("convert", r.type(IM + "data.entity.f"), "a", message, int.class);
            r.method("resources", r.type("com.huawei.hwespace.function.v0"), "d", message, instant);
            noArgs(instant, "instant.", "getMediaResList", "getInnerMediaRes", "isSolidMessage", "getId", "getContent");
            Class<?> medium = r.type(IM + "data.unifiedmessage.MediaResource");
            noArgs(medium, "media.", "getMediaId", "getMediaType", "getName", "getSize",
                "getLocalPath", "getUmFileMD5", "getObjectId", "isSolid");
            r.method("transfer.download", transfer, "n", instant, medium, boolean.class);
            Class<?> done = r.type(IM + "module.um.UmReceiveData");
            for (String field : java.util.Arrays.asList("msg", "media", "status", "statusCode", "isThumbNail")) r.field(field, done, field);
            r.method("decrypt", r.type(IM + "utils.n"), "o0", String.class);
            Class<?> abilities = r.type(IM + "contacts.d");
            noArgs(abilities, "ability.", "j", "e");
            noArgs(r.returns("ability.e"), "ability.", "isUmAbility");
            Class<?> retention = r.type("com.huawei.hwespace.module.chat.logic.j");
            noArgs(retention, "retention.", "b", "c");
            noArgs(r.returns("retention.c"), "retention.", "getDurationTimeInDays", "getDeleteTimeInMillis");
            checkSpace();
            im.install();
            return null;
        } catch (Throwable e) { return lastMember() + " (" + e.getClass().getSimpleName() + ")"; }
    }

    private JSONObject ok(Object... fields) {
        Object[] entries = java.util.Arrays.copyOf(fields, fields.length + 2);
        entries[fields.length] = "ok";
        entries[fields.length + 1] = true;
        return json(entries);
    }

    private Object service() throws Exception { return r.call("service.i", null); }
    private boolean yes(String key, Object object) throws Exception { return Boolean.TRUE.equals(r.call(key, object)); }
    private long number(String key, Object object) throws Exception { return ((Number) r.call(key, object)).longValue(); }
    private String string(String key, Object object) throws Exception {
        Object value = r.call(key, object);
        return value == null ? "" : value.toString();
    }
    private static Collection<?> list(Object o) { return o == null ? java.util.Collections.emptyList() : (Collection<?>) o; }
    private static String first(String value, String fallback) { return value.trim().isEmpty() ? fallback : value; }
    private static String body(String value) {
        String cleaned = UM.matcher(value).replaceAll("");
        int fragment = cleaned.indexOf("/:um_begin{");
        String text = (fragment < 0 ? cleaned : cleaned.substring(0, fragment)).trim();
        return text.startsWith("{") && text.contains("cardContext") ? card(text) : text;
    }

    /** Card messages arrive as raw JSON; models get a one-line label instead. */
    private static String card(String json) {
        try {
            JSONObject root = new JSONObject(json);
            JSONObject ctx = root.optJSONObject("cardContext");
            if (ctx != null && ctx.has("mergeMessage")) {
                String title = firstText(ctx.opt("mergeMessage"), 0);
                return "[合并转发]" + (title == null ? "" : " " + title);
            }
            String title = firstText(root, 0);
            return "[卡片]" + (title == null ? "" : " " + title);
        } catch (Exception e) {
            return "[卡片]";
        }
    }

    private static String firstText(Object node, int depth) {
        if (depth > 6 || node == null) return null;
        if (node instanceof JSONObject o) {
            for (String key : new String[]{"title", "cardTitle", "subject", "desc", "digest", "content", "text"}) {
                Object v = o.opt(key);
                if (v instanceof String str && !str.isBlank() && !str.trim().startsWith("{")) return excerpt(str.trim(), 80);
            }
            java.util.Iterator<String> keys = o.keys();
            while (keys.hasNext()) {
                String found = firstText(o.opt(keys.next()), depth + 1);
                if (found != null) return found;
            }
        } else if (node instanceof org.json.JSONArray a) {
            for (int i = 0; i < a.length(); i++) {
                String found = firstText(a.opt(i), depth + 1);
                if (found != null) return found;
            }
        }
        return null;
    }

    JSONObject status() throws Exception {
        Object service = service();
        String account = string("account.E", r.call("account.i", null));
        boolean ready = service != null && yes("service.isRequestAble", service);
        boolean loggedIn = ready || !account.trim().isEmpty();
        return ok("ready", ready, "loggedIn", loggedIn, "account", loggedIn ? account : null, "appVersion", version);
    }

    private void ready() throws Exception {
        JSONObject status = status();
        String account = status.optString("account");
        boolean loggedIn = status.getBoolean("loggedIn");
        // Only the bridge worker updates the asset caches. Status probes can run during a download.
        if (!java.util.Objects.equals(cachedAccount, account) || !loggedIn) {
            assets.clear();
            spaceDownloads.clear();
            cachedAccount = account;
        }
        if (!loggedIn) throw new Failure("NOT_LOGGED_IN", "Sign in to the HIT app");
        if (!status.getBoolean("ready")) throw new Failure("IM_NOT_READY", "HIT IM is still connecting");
    }

    JSONObject call(String method, JSONObject args) throws Exception {
        if (HitWire.IM_RECONNECT.equals(method)) {
            return im.reconnect(status(), args.optLong("waitMs", HitWire.IM_RECONNECT_MAX_MS), this::status);
        }
        ready();
        return switch (method) {
            case "chats" -> chats();
            case "source_recents" -> sourceRecents();
            case "source_roaming" -> sourceRoaming(args);
            case "roaming" -> roaming(args.getInt("type"), args.getString("target"), args.optString("anchor"), args.getInt("count"));
            case "space" -> space(args.getString("groupId"), args.optString("folderId", "0"),
                args.getInt("limit"), args.getInt("offset"));
            default -> throw new Failure("UNKNOWN_METHOD", "Unknown bridge method");
        };
    }

    private Collection<?> groups() throws Exception { return list(r.call("groups.list", r.call("groups.R", null), false)); }

    private String spaceId(Object group) throws Exception {
        String encoded = string("group.getGroupSpaceInfo", group);
        if (encoded.trim().isEmpty()) return "";
        Object model = r.create("spaceInfo");
        r.call("spaceInfo.decode", model, encoded);
        Object value = r.get("spaceId", model);
        return value == null || "-1".equals(value) ? "" : value.toString();
    }

    private Map<String, Set<String>> mentions() throws Exception {
        Object handler = r.get("mentions.instance", null);
        Object counter = r.get("mentions.counter", handler);
        if (counter == null) return java.util.Collections.emptyMap();
        Map<?, ?> atByGroup = (Map<?, ?>) r.get("mentions.byGroup", counter);
        Map<String, Set<String>> mentioned = new LinkedHashMap<>();
        if (atByGroup == null) return mentioned;
        synchronized (atByGroup) {
            for (Map.Entry<?, ?> entry : atByGroup.entrySet()) {
                if (entry.getKey() instanceof String id && entry.getValue() instanceof Set<?> ids && !ids.isEmpty()) {
                    Set<String> messages = new HashSet<>();
                    for (Object value : ids.toArray()) {
                        if (value instanceof String || value instanceof Number) messages.add(value.toString());
                    }
                    mentioned.put(id, messages);
                }
            }
        }
        return mentioned;
    }

    private JSONObject sourceRecents() throws Exception {
        String account = sourceAccount();
        JSONArray recent = new JSONArray();
        for (Object local : list(r.call("recents.k", null))) {
            int type = (int) number("local.getType", local);
            if (type != 1 && type != 2) continue;
            String id = string("local.getTarget", local);
            if (id.isBlank()) continue;
            Date at = (Date) r.call("local.getEndTime", local);
            recent.put(json("id", id, "type", type, "name", first(string("local.getDisplay", local), id),
                "unread", number("local.getUnReadMsgsCount", local), "lastTime", at == null ? 0 : at.getTime(),
                "lastKey", number("local.getMessageDaoId", local)));
        }
        verifySourceAccount(account);
        return ok("account", account, "recent", recent);
    }

    private JSONObject sourceRoaming(JSONObject args) throws Exception {
        String account = args.getString("account");
        verifySourceAccount(account);
        int type = args.getInt("type");
        String target = args.getString("target");
        // Snapshot the unread mention IDs before the network query.
        Set<String> none = java.util.Collections.emptySet();
        Set<String> at = type == 2 ? mentions().getOrDefault(target, none) : none;
        JSONObject page = roaming(type, target, args.optString("anchor"), args.getInt("count"));
        verifySourceAccount(account);
        JSONArray messages = page.getJSONArray("messages");
        for (int i = 0; i < messages.length(); i++) {
            JSONObject row = messages.getJSONObject(i);
            if (at.contains(row.getString("id"))) row.put("mention", true);
        }
        return page;
    }

    private String sourceAccount() throws Exception {
        String account = string("account.E", r.call("account.i", null));
        if (account.isBlank()) throw new Failure("NOT_LOGGED_IN", "Sign in to the HIT app");
        return account;
    }

    private void verifySourceAccount(String expected) throws Exception {
        if (!expected.equals(sourceAccount())) throw new Failure("IM_ACCOUNT_CHANGED", "HIT account changed during the source read");
    }

    private JSONObject chats() throws Exception {
        Set<String> mentioned = mentions().keySet();
        JSONArray directory = new JSONArray();
        for (Object group : groups()) {
            String id = string("group.getGroupId", group);
            if (id.trim().isEmpty()) continue;
            directory.put(json("id", id, "name", first(string("group.getUIName", group), string("group.getName", group)),
                "type", 2, "mention", mentioned.contains(id) ? true : null, "team", yes("group.isTeam", group), "groupSpaceId", spaceId(group)));
        }
        Map<String, JSONObject> sessions = new LinkedHashMap<>();
        Collection<?> localSessions = list(r.call("recents.k", null));
        List<Long> ids = new ArrayList<>();
        for (Object local : localSessions) {
            long id = number("local.getMessageDaoId", local);
            if (id > 0) ids.add(id);
        }
        Object lastMessages = ids.isEmpty() ? null : r.call("local.messages", null, ids);
        Map<?, ?> localMessages = lastMessages instanceof Map<?, ?> map ? map : java.util.Collections.emptyMap();
        for (Object local : localSessions) {
            int type = (int) number("local.getType", local);
            if (type != 1 && type != 2) continue;
            String id = string("local.getTarget", local);
            if (id.trim().isEmpty()) continue;
            Date at = (Date) r.call("local.getEndTime", local);
            Object last = localMessages.get(number("local.getMessageDaoId", local));
            String summary = last != null && !yes("instant.isSolidMessage", last)
                ? excerpt(body(string("instant.getContent", last)), 200) : null;
            sessions.put(type + ":" + id, json("id", id, "type", type, "name", string("local.getDisplay", local),
                "unread", number("local.getUnReadMsgsCount", local), "mention", type == 2 && mentioned.contains(id) ? true : null,
                "lastTime", at == null ? null : at.getTime(), "summary", summary));
        }
        String warning = null;
        try {
            Object recent = rpc(RECENT, () -> r.call("recent", r.call("query.instance", null), 0L));
            for (Object session : list(r.call("recent.getRecordList", recent))) {
                int wireType = (int) number("session.getRcType", session);
                if (wireType != 0 && wireType != 1) continue;
                int type = wireType == 0 ? 1 : 2;
                String id = string("session.getTarget", session);
                if (id.trim().isEmpty()) continue;
                String key = type + ":" + id;
                JSONObject local = sessions.getOrDefault(key, json("id", id, "type", type));
                String name = first(string("session.getName", session), string("session.getNativeName", session));
                if (!name.trim().isEmpty()) local.put("name", name);
                Object last = r.call("session.getLastMessage", session);
                long serverTime = millis(number("session.getLastTime", session));
                if (type == 2 && mentioned.contains(id)) local.put("mention", true);
                if (serverTime >= local.optLong("lastTime", 0)) {
                    local.put("lastTime", serverTime);
                    if (last != null) {
                        if (yes("instant.isSolidMessage", r.call("convert", null, last, type))) local.remove("summary");
                        else local.put("summary", excerpt(body(string("message.getBody", last)), 200));
                    }
                }
                sessions.put(key, local);
            }
        } catch (Failure | TimeoutException e) { warning = "RECENT_REMOTE_UNAVAILABLE"; }
        return ok("groups", directory, "recent", new JSONArray(sessions.values()), "warning", warning);
    }

    private interface Submit { Object run() throws Exception; }

    private Object rpc(String action, Submit submit) throws Exception {
        Object ticket = null;
        try (Inbox inbox = new Inbox("bus.", r.call("bus.e", null), action)) {
            ticket = submit.run();
            if (ticket == null || !yes("ticket.d", ticket)) throw new Failure("IM_REJECTED", "HIT IM rejected the query");
            long seq = number("ticket.c", ticket);
            Object event = inbox.await(value -> {
                Object data = r.get("response", value);
                return data != null && number("page.getBaseId", data) == seq;
            }, 27);
            if (!yes("envelope.check", event)) throw new Failure("IM_QUERY_FAILED", "HIT IM returned a failed query");
            return r.get("response", event);
        } catch (TimeoutException | InterruptedException e) {
            if (ticket != null) r.call("ticket.a", ticket);
            throw e;
        }
    }

    private static String excerpt(String value, int max) {
        if (value.length() <= max) return value;
        int end = Character.isHighSurrogate(value.charAt(max - 1)) ? max - 1 : max;
        return value.substring(0, end) + "…";
    }

    private JSONObject roaming(int type, String target, String anchor, int count) throws Exception {
        if ((type != 1 && type != 2) || target.trim().isEmpty() || count < 1 || count > 50) {
            throw new Failure("INVALID_ARGS", "Expected chat type 1 or 2, target and count 1–50");
        }
        Object page = rpc(ROAM, () -> r.call("roam", r.call("query.instance", null), type, anchor, target, count, 0L, 0));
        Collection<?> messages = list(r.call("page.getMessageList", page));
        Collection<?> wire = list(r.call("ack.getChatInfos", r.call("page.getMsg", page)));
        String next = string("page.getEndMsgId", page);
        String newest = "";
        long min = Long.MAX_VALUE;
        Object retention = r.call("retention.c", r.call("retention.b", null));
        long cutoff = number("retention.getDurationTimeInDays", retention) == 0 ? 0 : number("retention.getDeleteTimeInMillis", retention);
        JSONArray rows = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (Object message : messages) {
            String id = string("message.getMessageId", message);
            long mid = numeric(id);
            if (mid <= 0 || !seen.add(id)) continue;
            String from = string("message.getFrom", message);
            String to = string("message.getTo", message);
            boolean matching = type == 2 ? target.equals(from) : target.equalsIgnoreCase(from) || target.equalsIgnoreCase(to);
            if (!matching) {
                throw new Failure("CHAT_MISMATCH", "HIT returned a message for another chat");
            }
            min = Math.min(min, mid);
            if (mid > numeric(newest)) newest = id;
            long time = ((Date) r.call("message.getDateTime", message)).getTime();
            if (time <= cutoff) continue;
            rows.put(serialize(message, type, target, id, time));
        }
        if (numeric(next) <= 0 && min < Long.MAX_VALUE) next = Long.toString(min);
        boolean empty = wire.isEmpty() && messages.isEmpty() && numeric(next) == 0;
        // The smaller page retries unusually large payloads without truncating normal text.
        return ok("messages", rows, "next", next, "empty", empty, "newest", newest);
    }

    private JSONObject serialize(Object message, int type, String target, String id, long time) throws Exception {
        Object instant = r.call("convert", null, message, type);
        JSONArray files = new JSONArray();
        boolean protectedBody = yes("instant.isSolidMessage", instant);
        if (!protectedBody) {
            r.call("resources", null, message, instant);
            List<Object> all = new ArrayList<>();
            all.addAll(list(r.call("instant.getMediaResList", instant)));
            all.addAll(list(r.call("instant.getInnerMediaRes", instant)));
            Set<Object> identities = java.util.Collections.newSetFromMap(new IdentityHashMap<>());
            for (Object media : all) {
                if (media == null || !identities.add(media) || yes("media.isSolid", media)) continue;
                long kind = number("media.getMediaType", media);
                if (kind < 1 || kind > 4) continue;
                int index = files.length();
                String ref = HitWire.ref(json("kind", "message", "type", type, "target", target, "messageId", id, "index", index));
                JSONObject item = json("index", index, "name", first(string("media.getName", media), "attachment-" + (index + 1)),
                    "size", number("media.getSize", media), "mediaType", kind, "md5", string("media.getUmFileMD5", media),
                    "objectId", string("media.getObjectId", media), "fileRef", ref);
                files.put(item);
                assets.put(ref, new Asset(instant, media, item));
            }
        }
        String sender = string(type == 2 ? "message.getJid" : "message.getFrom", message);
        return json("id", id, "time", time, "sender", sender, "nick", string("message.getNickname", message),
            "type", number("message.getType", message), "contentType", number("message.getContentType", message),
            "text", protectedBody ? "[Protected message]" : body(string("message.getBody", message)),
            "attachments", files);
    }

    private static long numeric(String str) {
        try { return Long.parseLong(str); } catch (NumberFormatException e) { return 0L; }
    }

    private static long millis(long time) { return time > 0 && time < 100_000_000_000L ? time * 1000 : time; }

    private boolean umAllowed() throws Exception {
        return yes("ability.isUmAbility", r.call("ability.e", r.call("ability.j", null)));
    }

    private void checkSpace() throws Exception {
        Class<?> environment = r.type(DRIVE + "common.EnvironmentConstants");
        r.method("box.host", environment, "getClouddriveHostUrl");
        r.method("box.setHost", environment, "setClouddriveHostUrl", String.class);
        r.method("box.core", r.type("com.huawei.welink.core.api.a"), "a");
        r.method("box.coreHost", r.returns("box.core"), "j");
        Class<?> http = r.type("com.huawei.okhttputils.OkHttpUtils");
        r.method("box.httpContext", http, "getContext");
        r.method("box.initHttp", http, "init", Context.class);
        Class<?> node = r.type(BOX + "common.entities.HWBoxNodeInfo");
        r.constructor("box.node", node);
        for (String setter : java.util.Arrays.asList("setSourceType", "setAppId", "setOwnedBy", "setId")) {
            r.method("box." + setter, node, setter, String.class);
        }
        Class<?> builder = r.type(BOX + "service.localservice.database.d");
        r.method("box.request", builder, "v", node, String.class, String.class, int.class, int.class);
        Class<?> client = r.type(DRIVE + "servicev2.FolderClientV2");
        r.method("box.client", client, "getInstance", String.class);
        r.method("box.list", client, "getFolderInfoList", r.returns("box.request"), boolean.class);
        r.method("box.outside", client, "setOutSide", boolean.class);
        noArgs(r.returns("box.list"), "box.", "getFiles", "getFolders");
        Class<?> fileResponse = r.type(DRIVE + "modelv2.response.FileInfoResponseV2");
        noArgs(fileResponse, "box.file.", "getId", "getOwnedBy", "getName", "getSize", "getModifiedAt", "getMd5", "getObjectId");
        noArgs(r.type(DRIVE + "model.response.FolderResponse"), "box.folder.", "getId", "getName", "getModifiedAt");
        spaceDownloads.check();
    }

    private static boolean validSpaceBase(String base) {
        if (base == null || base.trim().isEmpty()) return false;
        try {
            URI url = new URI(base);
            String host = url.getHost();
            return "https".equalsIgnoreCase(url.getScheme()) && host != null
                && !"null".equalsIgnoreCase(host) && !"undefined".equalsIgnoreCase(host)
                && url.getUserInfo() == null && url.getQuery() == null && url.getFragment() == null
                && url.getPort() <= 65535;
        } catch (java.net.URISyntaxException ignored) { return false; }
    }

    /** HWBoxShareDriveModule.onStart sets these values before the UI requests files. */
    private void ensureSpaceReady() throws Exception {
        try {
            String base = (String) r.call("box.host", null);
            boolean configured = validSpaceBase(base);
            if (!configured) {
                Object core = r.call("box.core", null);
                String host = core == null ? null : (String) r.call("box.coreHost", core);
                if (host == null || host.trim().isEmpty()) throw spaceNotInitialized();
                base = "https://" + host;
                if (!validSpaceBase(base)) throw spaceNotInitialized();
            }

            try { r.call("box.httpContext", null); }
            catch (IllegalStateException missingContext) {
                r.call("box.initHttp", null, context);
                r.call("box.httpContext", null);
            }

            // FolderClientV2 uses the app's existing session. HWBoxLoginManager copies the
            // configured host into SERVER_ADDRESS and performs the normal espace login as needed.
            if (!configured && !validSpaceBase((String) r.call("box.host", null))) {
                r.call("box.setHost", null, base);
                if (!validSpaceBase((String) r.call("box.host", null))) throw spaceNotInitialized();
            }
        } catch (InterruptedException | Failure e) { throw e; }
        catch (Exception e) {
            android.util.Log.e("AlterHit", "OneBox initialization failed: " + e.getClass().getSimpleName());
            throw spaceNotInitialized();
        }
    }

    private static Failure spaceNotInitialized() {
        return new Failure(HitWire.SPACE_NOT_INITIALIZED, HitWire.SPACE_SETUP_GUIDANCE);
    }

    private static boolean isSpaceLoginNull(Throwable error) {
        if (!(error instanceof NullPointerException)) return false;
        for (StackTraceElement frame : error.getStackTrace()) {
            if ((DRIVE + "servicev2.UserClientV2").equals(frame.getClassName())
                && "loginToCookieV2".equals(frame.getMethodName())) return true;
        }
        return false;
    }

    private JSONObject space(String groupId, String folder, int limit, int offset) throws Exception {
        if (groupId.trim().isEmpty() || folder.trim().isEmpty() || limit < 1 || limit > 100 || offset < 0) {
            throw new Failure("INVALID_ARGS", "Invalid group space page");
        }
        if (!umAllowed()) throw new Failure("SPACE_UNAVAILABLE", "HIT account has no group space capability");
        String space = "";
        for (Object group : groups()) {
            if (!groupId.equals(string("group.getGroupId", group))) continue;
            space = spaceId(group);
            break;
        }
        if (space.trim().isEmpty()) throw new Failure("SPACE_UNAVAILABLE", "No group space mapping for this chat");
        try {
            ensureSpaceReady();
            Object node = r.create("box.node");
            r.call("box.setSourceType", node, "teamspace");
            r.call("box.setAppId", node, "espace");
            r.call("box.setOwnedBy", node, space);
            r.call("box.setId", node, folder);
            Object request = r.call("box.request", null, node, "modifiedAt", "DESC", limit, offset);
            Object client = r.call("box.client", null, "espace");
            r.call("box.outside", client, false);
            Object page = listSpacePage(client, request);
            if (page == null) throw new Failure("SPACE_QUERY_FAILED", "HIT group space returned no response");
            JSONArray entries = new JSONArray();
            for (Object row : list(r.call("box.getFolders", page))) {
                entries.put(json("id", string("box.folder.getId", row), "name", string("box.folder.getName", row),
                    "folder", true, "time", millis(number("box.folder.getModifiedAt", row))));
            }
            for (Object row : list(r.call("box.getFiles", page))) {
                String id = string("box.file.getId", row);
                String ref = HitWire.ref(json("kind", "space", "groupId", groupId, "folderId", folder, "fileId", id));
                if (!id.isEmpty()) spaceDownloads.remember(ref, row);
                entries.put(json("id", id, "name", string("box.file.getName", row), "folder", false,
                    "time", millis(number("box.file.getModifiedAt", row)), "size", number("box.file.getSize", row),
                    "md5", string("box.file.getMd5", row), "objectId", string("box.file.getObjectId", row), "fileRef", ref));
            }
            return ok("entries", entries, "nextOffset", entries.length() == 0 ? null : offset + entries.length());
        } catch (InterruptedException | Failure e) { throw e; }
        catch (Exception e) {
            Throwable root = e instanceof java.lang.reflect.InvocationTargetException && e.getCause() != null ? e.getCause() : e;
            if (isSpaceLoginNull(root)) throw spaceNotInitialized();
            int status = spaceDownloads.status(root);
            android.util.Log.w("AlterHit", "group-space listing failed, SDK status=" + status
                + " exception=" + root.getClass().getSimpleName());
            throw new Failure("SPACE_QUERY_FAILED", "HIT group space listing failed");
        }
    }

    private Object listSpacePage(Object client, Object request) throws Exception {
        try {
            return r.call("box.list", client, request, false);
        } catch (Exception e) {
            if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
            int status = spaceDownloads.status(e);
            if (!HitSpaceDownloads.isRetryableStatus(status)) throw e;
            android.util.Log.i("AlterHit", "retrying group-space listing, SDK status=" + status);
            return r.call("box.list", client, request, false);
        }
    }

    JSONObject download(String ref, ParcelFileDescriptor descriptor, long deadline) throws Exception {
        try (OutputStream out = new ParcelFileDescriptor.AutoCloseOutputStream(descriptor)) {
            ready();
            if (!umAllowed()) throw new Failure("MEDIA_DISABLED", "HIT account has no attachment download capability");
            JSONObject key = HitWire.decode(ref);
            if ("space".equals(key.getString("kind"))) {
                return downloadSpace(ref, key, out, deadline);
            }
            if (!"message".equals(key.getString("kind"))) throw new Failure("INVALID_REF", "Unknown file reference");
            Asset asset = assets.get(ref);
            if (asset == null) {
                String id = key.getString("messageId");
                long mid = numeric(id);
                if (mid <= 0 || mid == Long.MAX_VALUE) throw new Failure("INVALID_REF", "Invalid message id");
                // Adjacent anchors cover both inclusive and exclusive server pagination.
                int type = key.getInt("type");
                String target = key.getString("target");
                roaming(type, target, Long.toString(mid + 1), 15);
                asset = assets.get(ref);
                if (asset == null) {
                    roaming(type, target, id, 15);
                    asset = assets.get(ref);
                }
                if (asset == null) throw new Failure("FILE_NOT_FOUND", "Attachment is no longer visible in this chat");
            }

            if (asset.metadata.optLong("size") > HitWire.FILE_LIMIT) throw new Failure("FILE_TOO_LARGE", "File exceeds 25 MiB");
            String name = asset.metadata.getString("name");
            String path = downloadPath(asset);
            return copy(path, out, name);
        }
    }

    private JSONObject downloadSpace(String ref, JSONObject key, OutputStream out, long deadline) throws Exception {
        ensureSpaceReady();
        Object file = spaceDownloads.find(ref);
        int offset = 0;
        while (file == null) {
            HitSpaceDownloads.remaining(deadline);
            JSONObject page = space(key.getString("groupId"), key.getString("folderId"), 100, offset);
            file = spaceDownloads.find(ref);
            if (file != null || !page.has("nextOffset")) break;
            int next = page.getInt("nextOffset");
            if (next <= offset) break;
            offset = next;
            if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
        }
        if (file == null) throw new Failure("FILE_NOT_FOUND", "Group-space file is no longer available");
        long expectedSize = number("box.file.getSize", file);
        if (expectedSize > HitWire.FILE_LIMIT) throw new Failure("FILE_TOO_LARGE", "File exceeds 25 MiB");
        String name = string("box.file.getName", file);
        InputStream stream = spaceDownloads.download(string("box.file.getOwnedBy", file), string("box.file.getId", file), expectedSize, deadline);
        JSONObject result = copy(stream, out, name);
        if (expectedSize > 0 && expectedSize != result.getLong("size")) {
            throw new Failure("SIZE_MISMATCH", "群空间文件内容与清单大小不一致，请刷新文件清单后重试。");
        }
        return result;
    }

    private JSONObject copy(String path, OutputStream out, String name) throws Exception {
        try {
            return copy((InputStream) r.call("decrypt", null, path), out, name);
        } catch (java.io.IOException e) { throw new Failure("DOWNLOAD_IO", "Could not open the decrypted stream"); }
    }

    private JSONObject copy(InputStream stream, OutputStream out, String name) throws Exception {
        String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(
            name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT));
        long size = 0;
        String phase = "read";
        try (InputStream in = stream) {
            if (in == null) throw new Failure("DECRYPT_FAILED", "HIT did not return a decrypted stream");
            byte[] buffer = new byte[64 * 1024];
            int bytes;
            while ((bytes = in.read(buffer)) != -1) {
                if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
                size += bytes;
                if (size > HitWire.FILE_LIMIT) throw new Failure("FILE_TOO_LARGE", "File exceeds 25 MiB");
                phase = "write";
                out.write(buffer, 0, bytes);
                phase = "read";
            }
            phase = "close";
        } catch (HitSpaceDownloads.DeadlineExceeded e) {
            throw new Failure("TIMEOUT", "HIT download deadline reached");
        } catch (java.io.IOException e) {
            Throwable cause = e.getCause();
            int errno = cause instanceof android.system.ErrnoException error ? error.errno : 0;
            android.util.Log.w("AlterHit", "download IO phase=" + phase + " bytes=" + size
                + " exception=" + e.getClass().getSimpleName() + " errno=" + errno);
            throw new Failure("DOWNLOAD_IO", "Could not copy the HIT file stream");
        }
        return ok("name", name, "size", size, "mime", mime == null ? "application/octet-stream" : mime);
    }

    private String downloadPath(Asset asset) throws Exception {
        String key = number("instant.getId", asset.instant) + ":" + number("media.getMediaId", asset.media);
        if (uncertainDownloads.contains(key)) {
            throw new Failure("DOWNLOAD_PENDING", "A previous transfer with this queue identity is unresolved; restart HIT and retry");
        }
        Object transfer = r.call("transfer.r", null);
        try (Inbox inbox = new Inbox("transfer.", transfer, COMPLETE)) {
            if (!Boolean.TRUE.equals(r.call("transfer.download", transfer, asset.instant, asset.media, false))) {
                throw new Failure("DOWNLOAD_REJECTED", "HIT refused to start the download");
            }
            Object event;
            try {
                event = inbox.await(value -> Boolean.FALSE.equals(r.get("isThumbNail", value))
                    && r.get("msg", value) == asset.instant && r.get("media", value) == asset.media, 55);
            } catch (TimeoutException | InterruptedException e) {
                uncertainDownloads.add(key);
                throw e;
            }
            if (((Number) r.get("status", event)).intValue() != 1) {
                throw new Failure("HIT_DOWNLOAD_" + r.get("statusCode", event), "HIT attachment download failed");
            }
            String path = string("media.getLocalPath", r.get("media", event));
            if (path.trim().isEmpty()) throw new Failure("NO_LOCAL_FILE", "HIT download returned no local file");
            return path;
        }
    }

    private interface Match { boolean accept(Object value) throws Exception; }

    private final class Inbox implements AutoCloseable {
        private final String prefix;
        private final Object channel;
        private final Object callback;
        private final String[] actions;
        private final ArrayBlockingQueue<Object> events = new ArrayBlockingQueue<>(128);

        Inbox(String prefix, Object channel, String action) throws Exception {
            this.prefix = prefix;
            this.channel = channel;
            actions = new String[]{action};
            callback = Proxy.newProxyInstance(context.getClassLoader(), new Class<?>[]{receiver}, (proxy, method, args) -> {
                switch (method.getName()) {
                    case "equals": return proxy == args[0];
                    case "hashCode": return System.identityHashCode(proxy);
                    case "toString": return "Alter HIT receiver";
                    case "onReceive":
                        if (action.equals(args[0]) && args[1] != null) events.offer(args[1]);
                        return null;
                    default: return null;
                }
            });
            if (!Boolean.TRUE.equals(r.call(prefix + "listen", channel, callback, actions))) {
                throw new Failure("EVENT_REGISTRATION_FAILED", "HIT event receiver registration failed");
            }
        }

        Object await(Match match, int seconds) throws Exception {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
            while (true) {
                long left = deadline - System.nanoTime();
                Object event = left <= 0 ? null : events.poll(left, TimeUnit.NANOSECONDS);
                if (event == null) throw new TimeoutException();
                if (match.accept(event)) return event;
            }
        }

        @Override public void close() throws Exception { r.call(prefix + "unlisten", channel, callback, actions); }
    }
}
