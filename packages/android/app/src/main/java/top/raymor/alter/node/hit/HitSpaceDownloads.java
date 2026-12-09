package top.raymor.alter.node.hit;

import android.content.Context;
import de.robv.android.xposed.XC_MethodHook;
import de.robv.android.xposed.XposedBridge;

import java.lang.reflect.Proxy;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

/** Bridges the existing HWBox permission enquiry, queue and completion notification. */
final class HitSpaceDownloads {
    private static final String BOX = "com.huawei.it.hwbox.";
    private final Context context;
    private final HitReflection r;
    private Class<?> accessCallback;
    private static final int CACHE_SIZE = 512;
    private static final Object DENIED = new Object();
    private final Map<String, Object> entries = new LinkedHashMap<>(CACHE_SIZE, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Object> entry) { return size() > CACHE_SIZE; }
    };
    private final java.util.Set<String> unresolved = new java.util.HashSet<>();

    HitSpaceDownloads(Context context, HitReflection reflection) {
        this.context = context;
        r = reflection;
    }

    void clear() {
        entries.clear();
        unresolved.clear();
    }
    void remember(String ref, Object file) { entries.put(ref, file); }
    Object find(String ref) { return entries.get(ref); }

    void check(Class<?> node, Class<?> fileResponse, Class<?> builder) throws Exception {
        r.method("space.convert", builder, "o", node, fileResponse);
        r.method("space.path", builder, "u", node);
        Class<?> item = r.returns("space.convert");
        for (String getter : java.util.Arrays.asList("getPlainAccessCode", "getLinkCode", "getAccessCodeMode",
            "getId", "getOwnedBy", "getLinkRole", "getSize", "getName", "getTransStatus")) {
            r.method("space." + getter, item, getter);
        }
        Class<?> entrance = r.type(BOX + "ui.bizui.uploadfiles.HWBoxEntrance");
        r.constructor("space.entrance", entrance);
        for (String setter : java.util.Arrays.asList("setAccessCode", "setLinkCode", "setAccesCodeMode",
            "setFileId", "setOwnerId", "setLinkRole")) {
            r.method("space." + setter, entrance, setter, String.class);
        }
        r.method("space.setLink", entrance, "setLink", boolean.class);
        accessCallback = r.type(BOX + "service.callback.b");
        r.method("space.onSuccess", accessCallback, "onSuccess", Object.class);
        r.method("space.onFail", accessCallback, "onFail", r.type("com.huawei.sharedrive.sdk.android.exception.ClientException"));
        r.method("space.permissions", r.type(BOX + "service.bizservice.p"), "d", Context.class, entrance, accessCallback);
        r.method("space.allowed", r.type("com.huawei.sharedrive.sdk.android.modelv2.response.PermissionEntity"), "getDownload");
        Class<?> manager = r.type(BOX + "threadpoolv2.download.DownloadManager");
        r.method("space.manager", manager, "getInstance");
        r.method("space.isQueued", manager, "isTaskExist", String.class);
        r.method("space.taskId", manager, "getTaskId", item);
        r.method("space.download", manager, "addTask", Context.class, item, String.class);
        r.method("space.finished", r.type(BOX + "common.observer.HWBoxDownloadObserver"), "execute", item);
    }

    private void checkPermission(Object file) throws Exception {
        Object request = r.create("space.entrance");
        r.call("space.setAccessCode", request, r.call("space.getPlainAccessCode", file));
        r.call("space.setLinkCode", request, r.call("space.getLinkCode", file));
        r.call("space.setAccesCodeMode", request, r.call("space.getAccessCodeMode", file));
        r.call("space.setFileId", request, r.call("space.getId", file));
        r.call("space.setOwnerId", request, r.call("space.getOwnedBy", file));
        r.call("space.setLinkRole", request, r.call("space.getLinkRole", file));
        r.call("space.setLink", request, false);
        ArrayBlockingQueue<Object> answer = new ArrayBlockingQueue<>(1);
        Object callback = Proxy.newProxyInstance(context.getClassLoader(), new Class<?>[]{accessCallback}, (proxy, method, args) -> {
            switch (method.getName()) {
                case "equals": return proxy == args[0];
                case "hashCode": return System.identityHashCode(proxy);
                case "toString": return "Alter HWBox permissions";
                case "onSuccess": answer.offer(args[0] == null ? DENIED : args[0]); return null;
                case "onFail": answer.offer(DENIED); return false;
                default: return null;
            }
        });
        r.call("space.permissions", null, context, request, callback);
        Object permission = answer.poll(8, TimeUnit.SECONDS);
        if (permission == null) throw new HitApp.Failure("SPACE_PERMISSION_TIMEOUT", "HIT group-space permission check timed out");
        if (permission == DENIED || ((Number) r.call("space.allowed", permission)).intValue() != 1) {
            throw new HitApp.Failure("SPACE_PERMISSION_DENIED", "HIT did not grant download permission for this file");
        }
    }

    String download(Object file) throws Exception {
        Object manager = r.call("space.manager", null);
        String task = (String) r.call("space.taskId", manager, file);
        if (task == null || task.isEmpty()) throw new HitApp.Failure("SPACE_INVALID_FILE", "HIT returned no group-space transfer identity");
        if (unresolved.contains(task) || Boolean.TRUE.equals(r.call("space.isQueued", manager, task))) {
            throw new HitApp.Failure("SPACE_DOWNLOAD_PENDING", "HIT already has a transfer for this file; wait for it to finish or restart HIT");
        }
        checkPermission(file);
        ArrayBlockingQueue<Object> completion = new ArrayBlockingQueue<>(1);
        XC_MethodHook.Unhook observer = XposedBridge.hookMethod(r.member("space.finished"), new XC_MethodHook() {
            @Override protected void beforeHookedMethod(MethodHookParam p) {
                if (p.args[0] == file) completion.offer(file);
            }
        });
        try {
            r.call("space.download", manager, context, file, "espace");
            Object finished;
            try { finished = completion.poll(55, TimeUnit.SECONDS); }
            catch (InterruptedException e) { unresolved.add(task); throw e; }
            if (finished == null) {
                unresolved.add(task);
                throw new HitApp.Failure("SPACE_DOWNLOAD_TIMEOUT", "HIT group-space download timed out");
            }
            int status = ((Number) r.call("space.getTransStatus", finished)).intValue();
            if (status != 4) throw new HitApp.Failure("SPACE_TRANSFER_" + status, "HIT group-space transfer failed");
            String path = (String) r.call("space.path", null, finished);
            if (path == null || path.isEmpty()) throw new HitApp.Failure("NO_LOCAL_FILE", "HIT returned no group-space file path");
            return path;
        } finally { observer.unhook(); }
    }
}
