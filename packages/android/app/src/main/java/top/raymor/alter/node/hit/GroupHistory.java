package top.raymor.alter.node.hit;

import static de.robv.android.xposed.XposedHelpers.*;
import java.io.File;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Predicate;

final class GroupHistory {
    static final String ROAM = "com.huawei.espace.service.queryroamingmessage";
    static final String RECENT = "com.huawei.espace.service.queryrecentsessions";
    static final String DOWNLOAD = "local_um_download_file_finish";
    static final String RESPONSE = "com.huawei.im.esdk.data.GetRoamingMessageData";
    static final String RECEIVER = "com.huawei.im.esdk.common.BaseReceiver";
    static final String GROUP_SYNC =
        "com.huawei.im.esdk.msghandler.maabusiness.GetAllGroupsHandler";

    final ClassLoader cl;
    GroupHistory(ClassLoader cl) { this.cl = cl; }

    record Attachment(String name, long size, String path, String status) {}
    record Row(String id, long time, String sender, String nick, String body, int type,
               List<Attachment> attachments) {}
    record Result(String groupId, List<Row> rows, String historyStatus) {}
    record Asset(Row row, Object instant, Object media, boolean allowed) {}

    Class<?> app(String name) { return findClass(name, cl); }
    Object stat(String type, String m, Object... args) {
        return callStaticMethod(app(type), m, args);
    }
    static Object call(Object o, String m, Object... args) {
        return callMethod(o, m, args);
    }
    static String str(Object o, String m) { return (String) call(o, m); }
    static int num(Object o, String m) { return ((Number) call(o, m)).intValue(); }
    static boolean yes(Object o, String m) { return Boolean.TRUE.equals(call(o, m)); }
    static long id(String s) {
        try { return Long.parseLong(s); }
        catch (NumberFormatException e) { return 0L; }
    }

    Object listener(String iface, InvocationHandler callback) {
        return Proxy.newProxyInstance(cl, new Class<?>[]{app(iface)}, (p, m, args) -> {
            switch (m.getName()) {
                case "equals": return p == args[0];
                case "hashCode": return System.identityHashCode(p);
                case "toString": return iface + "@" + System.identityHashCode(p);
                default: return callback.invoke(p, m, args);
            }
        });
    }

    final class Inbox implements AutoCloseable {
        final Object bus, receiver;
        final String[] actions;
        final BlockingQueue<Object> queue = new LinkedBlockingQueue<>();
        Inbox(Object bus, String action) {
            this.bus = bus;
            actions = new String[]{action};
            receiver = listener(RECEIVER, (p, m, args) -> {
                if ("onReceive".equals(m.getName()) &&
                    action.equals(args[0]) && args[1] != null) {
                    queue.offer(args[1]);
                }
                return null;
            });
            if (!Boolean.TRUE.equals(call(bus, "a", receiver, (Object) actions))) {
                throw new IllegalStateException("register " + action);
            }
        }
        Object await(Predicate<Object> match, long seconds)
                throws InterruptedException, TimeoutException {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
            for (;;) {
                long left = deadline - System.nanoTime();
                if (left <= 0) throw new TimeoutException(actions[0]);
                Object event = queue.poll(left, TimeUnit.NANOSECONDS);
                if (event == null) throw new TimeoutException(actions[0]);
                if (match.test(event)) return event;
            }
        }
        public void close() { call(bus, "c", receiver, (Object) actions); }
    }

    Object matchingGroup(Object groups, String name) {
        Map<String, Object> matches = new LinkedHashMap<>();
        for (Object g : (List<?>) call(groups, "C", false)) {
            if (name.equals(str(g, "getUIName")) || name.equals(str(g, "getName"))) {
                String gid = str(g, "getGroupId");
                if (id(gid) > 0) matches.put(gid, g);
            }
        }
        if (matches.size() > 1) {
            throw new IllegalStateException("同名群 ID " + matches.keySet());
        }
        return matches.isEmpty() ? null : matches.values().iterator().next();
    }

    Object resolveGroup(Object groups, String name) throws Exception {
        Object group = matchingGroup(groups, name);
        if (group != null) return group;
        CountDownLatch done = new CountDownLatch(1);
        Object sync = listener(GROUP_SYNC + "$SyncListener", (p, m, a) -> {
            if ("onSyncSuccess".equals(m.getName())) done.countDown();
            return null;
        });
        Object ticket = call(newInstance(app(GROUP_SYNC), sync), "P");
        if (ticket == null || !yes(ticket, "d")) {
            throw new IllegalStateException("群目录同步未提交");
        }
        boolean finished = done.await(60, TimeUnit.SECONDS);
        group = matchingGroup(groups, name);
        if (group != null) return group;
        throw new IllegalStateException(finished ? "目录中无匹配可用群" : "群目录同步未确认");
    }

    Object awaitRpc(Inbox inbox, Object ticket, String responseType)
            throws InterruptedException, TimeoutException {
        if (ticket == null || !yes(ticket, "d")) {
            throw new IllegalStateException("IM 请求未提交");
        }
        int seq = num(ticket, "c");
        Object envelope;
        try {
            envelope = inbox.await(e -> {
                Object data = getObjectField(e, "data");
                return data != null && num(data, "getBaseId") == seq;
            }, 30);
        } catch (TimeoutException e) {
            call(ticket, "a");
            throw e;
        }
        Object data = getObjectField(envelope, "data");
        if (!yes(envelope, "check") || !app(responseType).isInstance(data)) {
            throw new IllegalStateException("IM 请求失败 seq=" + seq
                + " status=" + call(data, "getStatus"));
        }
        return data;
    }

    int pageSize = 50;

    Result read(String groupName) throws Exception {
        Object service = stat("com.huawei.im.esdk.service.EspaceService", "i");
        for (int i = 0; i < 60 && !yes(service, "isRequestAble"); i++) Thread.sleep(1000);
        if (!yes(service, "isRequestAble")) throw new IllegalStateException("IM 未就绪");

        Object abilities = call(stat("com.huawei.im.esdk.contacts.d", "j"), "e");
        HitProbe.log("abilities constGroup=" + yes(abilities, "isConstGroupAbility")
            + " merger=" + yes(abilities, "isHistoryMsgMerger") + " um=" + yes(abilities, "isUmAbility"));
        Object groups = stat("com.huawei.im.esdk.contacts.group.ConstGroupManager", "R");
        Object group = resolveGroup(groups, groupName);
        String gid = str(group, "getGroupId");
        Object query = stat("com.huawei.espacebundlesdk.process.HighPriorityQueryProxy", "instance");
        Object events = stat("com.huawei.im.esdk.common.LocalBroadcast", "e");
        Object retentionMgr = stat("com.huawei.hwespace.module.chat.logic.j", "b");

        List<Row> rows = new ArrayList<>();
        List<Asset> assets = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        String anchor = "";
        String historyStatus = "已收到空页";
        try (Inbox pages = new Inbox(events, ROAM)) {
            for (;;) {
                Object page = awaitRpc(pages,
                    call(query, "getRoamingMessage", 2, anchor, gid, pageSize, 0L, 0), RESPONSE);
                Collection<?> wire = (Collection<?>) call(call(page, "getMsg"), "getChatInfos");
                List<?> messages = (List<?>) call(page, "getMessageList");
                String next = str(page, "getEndMsgId");
                long observedMin = Long.MAX_VALUE;
                Object retention = call(retentionMgr, "c");
                boolean limited = num(retention, "getDurationTimeInDays") != 0;
                long cutoff = ((Number) call(retention, "getDeleteTimeInMillis")).longValue();

                for (Object msg : messages) {
                    if (!gid.equals(str(msg, "getFrom"))) {
                        throw new IllegalStateException("回包含其他会话");
                    }
                    String mid = str(msg, "getMessageId");
                    long numericId = id(mid);
                    if (numericId > 0) observedMin = Math.min(observedMin, numericId);
                    long ts = ((Date) call(msg, "getDateTime")).getTime();
                    if (limited && ts <= cutoff) continue;
                    if (numericId > 0 && !seen.add(mid)) continue;

                    Row row = new Row(mid, ts, str(msg, "getJid"), str(msg, "getNickname"), str(msg, "getBody"),
                        num(msg, "getContentType"), new ArrayList<>());
                    rows.add(row);
                    Object instant = stat("com.huawei.im.esdk.data.entity.f", "a", msg, 2);
                    if (yes(instant, "isSolidMessage")) {
                        row.attachments().add(new Attachment(null, 0, null, "受保护消息"));
                        continue;
                    }
                    stat("com.huawei.hwespace.function.v0", "d", msg, instant);
                    List<?> direct = (List<?>) call(instant, "getMediaResList");
                    List<?> quoted = (List<?>) call(instant, "getInnerMediaRes");
                    Set<Object> objects = Collections.newSetFromMap(new IdentityHashMap<>());
                    objects.addAll(direct);
                    if (quoted != null) objects.addAll(quoted);
                    for (Object media : objects) {
                        if (media == null) continue;
                        int type = num(media, "getMediaType");
                        if (type == 3 || type == 4) {
                            assets.add(new Asset(row, instant, media,
                                yes(abilities, "isUmAbility") && !yes(media, "isSolid")));
                        }
                    }
                }

                if (id(next) <= 0 && observedMin != Long.MAX_VALUE) {
                    next = Long.toString(observedMin);
                }
                if ((wire == null || wire.isEmpty()) && messages.isEmpty() && id(next) <= 0) {
                    break;
                }
                if (id(next) <= 0 || (!anchor.isEmpty() && id(next) >= id(anchor))) {
                    historyStatus = "未确认完整：游标缺失或未向旧推进";
                    break;
                }
                HitProbe.log("page anchor=" + anchor + " got=" + messages.size() + " wire=" + (wire == null ? 0 : wire.size()) + " rows=" + rows.size() + " next=" + next);
                anchor = next;
            }
        } catch (TimeoutException | IllegalStateException e) {
            historyStatus = "未确认完整：" + e.getMessage();
        }

        rows.sort(Comparator.comparingLong(Row::time)
            .thenComparingLong(row -> id(row.id())));
        Object transfer = stat("com.huawei.im.esdk.module.um.b0", "r");
        try (Inbox files = new Inbox(transfer, DOWNLOAD)) {
            boolean queueSafe = true;
            for (Asset asset : assets) {
                Object media = asset.media();
                String name = str(media, "getName");
                long size = ((Number) call(media, "getSize")).longValue();
                String path = null;
                String status;
                if (!asset.allowed()) {
                    status = "App 能力或资源保护限制";
                } else if (!queueSafe) {
                    status = "未提交：上一个下载完成状态未确认";
                } else if (!Boolean.TRUE.equals(call(transfer, "n", asset.instant(), media, false))) {
                    status = "下载未提交";
                } else {
                    try {
                        Object done = files.await(e -> !getBooleanField(e, "isThumbNail")
                            && getObjectField(e, "msg") == asset.instant()
                            && getObjectField(e, "media") == media, 120);
                        if (getIntField(done, "status") == 1) {
                            Object dm = getObjectField(done, "media");
                            String candidate = str(dm, "getLocalPath");
                            if (candidate != null && !candidate.isEmpty()) {
                                path = candidate;
                            }
                            status = path != null ? "成功" : "完成但路径不可读";
                        } else {
                            status = "下载失败 code=" + getIntField(done, "statusCode");
                        }
                    } catch (TimeoutException e) {
                        queueSafe = false;
                        status = "下载超时";
                    }
                }
                asset.row().attachments().add(new Attachment(name, size, path, status));
                HitProbe.log("asset " + name + " " + status);
            }
        }
        return new Result(gid, rows, historyStatus);
    }
}

