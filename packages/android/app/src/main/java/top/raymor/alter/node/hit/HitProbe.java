package top.raymor.alter.node.hit;

import android.util.Log;

import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.util.Collection;

import de.robv.android.xposed.IXposedHookLoadPackage;
import de.robv.android.xposed.XC_MethodHook;
import de.robv.android.xposed.XposedBridge;
import de.robv.android.xposed.XposedHelpers;
import de.robv.android.xposed.callbacks.XC_LoadPackage;

/** Spike: confirm the static-analysis hook points fire on the real device. Logs to logcat tag AlterProbe. */
public class HitProbe implements IXposedHookLoadPackage {
    static final String TAG = "AlterProbe";

    @Override
    public void handleLoadPackage(XC_LoadPackage.LoadPackageParam lp) {
        if (!"cn.edu.hit.welink".equals(lp.packageName)) return;
        Log.i(TAG, "loaded into " + lp.processName);
        ClassLoader cl = lp.classLoader;
        if (lp.processName.equals(lp.packageName)) {
            XposedHelpers.findAndHookMethod(android.app.Instrumentation.class, "callApplicationOnCreate", android.app.Application.class, new XC_MethodHook() {
                @Override
                protected void afterHookedMethod(MethodHookParam p) {
                    HitCommands.install((android.app.Application) p.args[0], cl);
                }
            });
            hookAll(cl, "com.huawei.im.esdk.module.a", "onIncomingMessage");
            hookAll(cl, "com.huawei.im.esdk.module.um.e", "onSuccess");
            hookAll(cl, "com.huawei.im.esdk.module.um.b0", "n");
            hookAll(cl, "com.huawei.im.esdk.dao.impl.o1", "n");
            hookAll(cl, "com.huawei.espacebundlesdk.process.HighPriorityQueryProxy", "getRoamingMessage");
            hookAll(cl, "com.huawei.espacebundlesdk.process.HighPriorityQueryProxy", "queryRecentSessions");
            hookAll(cl, "com.huawei.im.esdk.service.l", "getRoamingMessage");
            hookAll(cl, "com.huawei.im.esdk.service.l", "queryRecentSessions");
            hookAll(cl, "com.huawei.hwespace.function.HistoryQueryFunc", "B");
            hookAll(cl, "com.huawei.im.esdk.dao.impl.w0", "N0");
            hookAll(cl, "com.huawei.im.esdk.dao.impl.w0", "V0");
            hookClass(cl, "com.huawei.im.esdk.msghandler.ecs.e");
            hookAll(cl, "com.huawei.im.esdk.dispatcher.a", "b");
        }
        if (lp.processName.endsWith(":push")) hookAll(cl, "huawei.w3.push.model.NC", "sendNotification");
    }

    static void hookAll(ClassLoader cl, String cls, String method) {
        try {
            Class<?> c = XposedHelpers.findClass(cls, cl);
            int n = XposedBridge.hookAllMethods(c, method, new XC_MethodHook() {
                @Override
                protected void afterHookedMethod(MethodHookParam p) {
                    StringBuilder b = new StringBuilder(cls).append('.').append(method);
                    for (int i = 0; i < p.args.length; i++) b.append("\n  arg").append(i).append(" = ").append(dump(p.args[i], 2));
                    if (p.getResult() != null) b.append("\n  result = ").append(dump(p.getResult(), 1));
                    log(b.toString());
                }
            }).size();
            Log.i(TAG, "hooked " + cls + "." + method + " x" + n);
        } catch (Throwable t) {
            Log.e(TAG, "hook failed " + cls + "." + method + ": " + t);
        }
    }

    static void hookClass(ClassLoader cl, String cls) {
        try {
            for (java.lang.reflect.Method m : XposedHelpers.findClass(cls, cl).getDeclaredMethods())
                if (!java.lang.reflect.Modifier.isAbstract(m.getModifiers())) hookAll(cl, cls, m.getName());
        } catch (Throwable t) {
            Log.e(TAG, "hookClass failed " + cls + ": " + t);
        }
    }

    static void log(String s) {
        for (int i = 0; i < s.length(); i += 3000) Log.i(TAG, s.substring(i, Math.min(s.length(), i + 3000)));
    }

    static String dump(Object o, int depth) {
        if (o == null) return "null";
        Class<?> c = o.getClass();
        if (o instanceof CharSequence || o instanceof Number || o instanceof Boolean || c.isEnum()) return clip(String.valueOf(o));
        if (o instanceof Collection) {
            Collection<?> list = (Collection<?>) o;
            StringBuilder b = new StringBuilder("[" + list.size() + "]");
            int k = 0;
            for (Object e : list) { if (k++ >= 5) break; b.append("\n    - ").append(depth > 0 ? dump(e, depth - 1) : e.getClass().getName()); }
            return b.toString();
        }
        if (depth <= 0 || c.getName().startsWith("android.") || c.getName().startsWith("java.")) return c.getName();
        StringBuilder b = new StringBuilder(c.getName()).append(" {");
        for (Class<?> k = c; k != null && k != Object.class; k = k.getSuperclass())
            for (Field f : k.getDeclaredFields()) {
                if (Modifier.isStatic(f.getModifiers())) continue;
                try {
                    f.setAccessible(true);
                    Object v = f.get(o);
                    if (v == null) continue;
                    b.append(' ').append(f.getName()).append('=').append(dump(v, depth - 1)).append(';');
                } catch (Throwable ignored) { }
            }
        return b.append(" }").toString();
    }

    static String clip(String s) {
        return s.length() > 300 ? s.substring(0, 300) + "…(" + s.length() + ")" : s;
    }
}
