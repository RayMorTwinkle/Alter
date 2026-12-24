package top.raymor.alter.node.hit;

import android.os.SystemClock;

import de.robv.android.xposed.XC_MethodHook;
import de.robv.android.xposed.XposedBridge;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

final class HitImConnection {
    // Applies only to the two IM connection branches verified in HIT 7.55.3.
    private static final boolean KEEP_IM_ONLINE = true;
    private static final String IM = "com.huawei.im.esdk.";

    private final HitReflection r;
    private final String version;
    private final ThreadLocal<Boolean> foregroundRestore = new ThreadLocal<>();
    private volatile Object recoveringLogin;

    HitImConnection(HitReflection r, String version) {
        this.r = r;
        this.version = version;
    }

    void check(Class<?> service, Class<?> account) {
        Class<?> login = r.type(IM + "service.login.LoginC");
        Class<?> loginInput = r.type(IM + "service.login.k");
        r.field("im.serviceLogin", service, "h");
        r.field("im.input", login, "h");
        r.field("im.cancelled", login, "m");
        r.field("im.lastCode", login, "q");
        r.method("im.foregroundTransition", login, "l", boolean.class);
        r.method("im.watchForeground", login, "u");
        r.method("im.step", login, "F");
        r.method("im.firstLogin", account, "J");
        r.method("im.kickedOut", loginInput, "i");
        r.method("im.hasLoginInput", loginInput, "k");
        r.method("im.ackError", loginInput, "m");
        r.method("im.firstNetworkCheck", r.type(IM + "device.a"), "D");
        r.method("im.secondNetworkCheck", r.type(IM + "device.a"), "F");
        r.method("im.isForeground", r.type(IM + "service.login.b"), "e");
    }

    void install() {
        if (!HitWire.VERIFIED.equals(version)) return;
        List<XC_MethodHook.Unhook> hooks = new ArrayList<>();
        try {
            // AppState.e() has other callers. Only this worker's explicit l(true) gets the override.
            hooks.add(r.hook("im.isForeground", new XC_MethodHook() {
                @Override protected void beforeHookedMethod(MethodHookParam param) {
                    if (Boolean.TRUE.equals(foregroundRestore.get())) param.setResult(true);
                }
            }));
            // LoginC.u() is private, and doWatch() is its only caller in the verified APK.
            hooks.add(r.hook("im.watchForeground", new XC_MethodHook() {
                @Override protected void beforeHookedMethod(MethodHookParam param) {
                    if (watchAsForeground(param.thisObject)) param.setResult(true);
                }
            }));
            // With a false argument, l() only schedules the background TCP disconnect.
            hooks.add(r.hook("im.foregroundTransition", new XC_MethodHook() {
                @Override protected void beforeHookedMethod(MethodHookParam param) {
                    if (Boolean.FALSE.equals(param.args[0]) && watchAsForeground(param.thisObject)) {
                        param.setResult(null);
                    }
                }
            }));
        } catch (RuntimeException | LinkageError e) {
            for (XC_MethodHook.Unhook hook : hooks) hook.unhook();
            throw e;
        }
    }

    private boolean watchAsForeground(Object login) {
        return KEEP_IM_ONLINE || login == recoveringLogin;
    }

    @FunctionalInterface
    interface Status {
        JSONObject read() throws Exception;
    }

    JSONObject reconnect(JSONObject initial, long waitMs, Status status) throws Exception {
        if (initial.getBoolean("ready")) return initial;
        if (!initial.getBoolean("loggedIn")) throw new HitApp.Failure("NOT_LOGGED_IN", "请先登录哈工大 App");
        if (!HitWire.VERIFIED.equals(version)) {
            throw failed("当前哈工大 App 版本尚未验证后台重连入口，请切回 App 前台恢复 IM");
        }
        long start = SystemClock.elapsedRealtime();
        long end = start + Math.max(1L, Math.min(waitMs, HitWire.IM_RECONNECT_MAX_MS));
        String account = initial.getString("account");
        Object login = currentLogin();
        String blocked = blockedReason(login);
        if (blocked != null) throw failed(blocked);

        recoveringLogin = login;
        try {
            foregroundRestore.set(true);
            try {
                // Same call as EspaceService's FOREGROUND handler: reset the native wait gate,
                // ensure the watchdog is alive, and wake it to run the normal guarded login.
                r.call("im.foregroundTransition", login, true);
            } catch (InterruptedException e) {
                throw e;
            } catch (Exception e) {
                throw failed("原生前台恢复入口执行失败（" + e.getClass().getSimpleName() + "）");
            } finally {
                foregroundRestore.remove();
            }

            while (true) {
                long left = end - SystemClock.elapsedRealtime();
                if (left > 0) Thread.sleep(Math.min(left, 1_000L));
                if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
                JSONObject current = status.read();
                if (!current.optBoolean("loggedIn")) throw failed("重连期间哈工大 App 已退出登录");
                if (!account.equals(current.optString("account"))) {
                    throw new HitApp.Failure("IM_ACCOUNT_CHANGED", "重连期间哈工大账号已切换，请重新调用工具");
                }
                if (current.getBoolean("ready")) return current.put("reconnected", true);
                Object currentLogin = currentLogin();
                String reason = blockedReason(currentLogin);
                if (reason != null) throw failed(reason);
                if (SystemClock.elapsedRealtime() >= end) {
                    long seconds = Math.round((SystemClock.elapsedRealtime() - start) / 1_000.0);
                    throw failed("已触发重连，等待 " + seconds + " 秒后仍未就绪（" + pendingReason(currentLogin) + "）");
                }
            }
        } finally {
            recoveringLogin = null;
        }
    }

    private Object currentLogin() throws Exception {
        Object service = r.call("service.i", null);
        return service == null ? null : r.get("im.serviceLogin", service);
    }

    private String blockedReason(Object login) throws Exception {
        if (login == null) return "App 尚未建立 IM 登录会话，请打开哈工大 App 并完成登录";
        Object input = r.get("im.input", login);
        if (input == null || !flag("im.hasLoginInput", input)) return "IM 登录参数尚未就绪，请在 App 中重新登录";
        if (flag("im.kickedOut", input)) return "IM 会话已被服务端踢出，请在 App 中重新登录";
        if (Boolean.TRUE.equals(r.get("im.cancelled", login))) return "App 已取消 IM 登录，请在 App 中重新登录";
        if (flag("im.ackError", input)) return "IM 登录收到错误回执，请在 App 中处理登录提示";
        if (flag("im.firstLogin", r.call("account.i", null))) return "App 尚未完成首次 IM 登录，请切回前台等待登录完成";
        return null;
    }

    private String pendingReason(Object login) throws Exception {
        if (!flag("im.firstNetworkCheck", null) && !flag("im.secondNetworkCheck", null)) {
            return "哈工大 App 当前无可用网络";
        }
        Object step = r.call("im.step", login);
        String state = step instanceof Enum<?> value ? value.name() : "未知";
        int code = ((Number) r.get("im.lastCode", login)).intValue();
        return "IM 登录阶段 " + state + (code != 0 && code != -1 ? "，最近登录码 " + code : "");
    }

    private boolean flag(String method, Object receiver) throws Exception {
        return Boolean.TRUE.equals(r.call(method, receiver));
    }

    private static HitApp.Failure failed(String reason) {
        return new HitApp.Failure("IM_NOT_READY", "IM 重连失败：" + reason);
    }
}
