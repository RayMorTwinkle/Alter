package top.raymor.alter.node.hit;

import android.app.Application;
import android.app.Instrumentation;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Binder;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.os.RemoteException;

import de.robv.android.xposed.IXposedHookLoadPackage;
import de.robv.android.xposed.XC_MethodHook;
import de.robv.android.xposed.XposedHelpers;
import de.robv.android.xposed.callbacks.XC_LoadPackage;

import org.json.JSONObject;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

import top.raymor.alter.node.bridge.IHitBridge;
import top.raymor.alter.node.bridge.INodeHost;

public final class HitHook implements IXposedHookLoadPackage {
    private final AtomicBoolean started = new AtomicBoolean();

    @Override public void handleLoadPackage(XC_LoadPackage.LoadPackageParam load) {
        if (!HitWire.HIT.equals(load.packageName) || !load.packageName.equals(load.processName)) return;
        XposedHelpers.findAndHookMethod(Instrumentation.class, "callApplicationOnCreate", Application.class,
            new XC_MethodHook() {
                @Override protected void afterHookedMethod(MethodHookParam param) {
                    Application app = (Application) param.args[0];
                    if (!param.hasThrowable() && HitWire.HIT.equals(app.getPackageName()) &&
                        started.compareAndSet(false, true)) new Link(app).start();
                }
            });
    }

    private static final class Link implements ServiceConnection {
        private final Application app;
        private final Handler main = new Handler(Looper.getMainLooper());
        private final ExecutorService control = Executors.newSingleThreadExecutor(r -> new Thread(r, "Alter-HIT-link"));
        private final ThreadPoolExecutor worker = new ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(8), r -> new Thread(r, "Alter-HIT-bridge"));
        private final ConcurrentHashMap<String, FutureTask<String>> requests = new ConcurrentHashMap<>();
        private final java.util.Set<String> earlyCancels = java.util.Collections.synchronizedSet(new java.util.LinkedHashSet<>());
        private final HitApp api;
        private final String version;
        private volatile INodeHost host;
        private volatile String hookError;
        private volatile int nodeUid = -1;
        private boolean bound;
        private String lastStatus;

        Link(Application app) {
            this.app = app;
            String installed;
            try { installed = app.getPackageManager().getPackageInfo(HitWire.HIT, 0).versionName; }
            catch (Exception e) { installed = "unknown"; }
            version = installed == null ? "unknown" : installed;
            api = new HitApp(app, version);
        }

        void start() {
            control.execute(() -> {
                hookError = api.check();
                if (hookError != null) android.util.Log.e("AlterHit", "Hook self-check failed: " + hookError);
                main.post(this::bind);
            });
        }

        private void bind() {
            if (bound) return;
            Intent intent = new Intent(HitWire.ACTION).setComponent(new ComponentName(
                HitWire.NODE, HitWire.NODE + ".hit.HitBridgeService"));
            try { bound = app.bindService(intent, this, Context.BIND_AUTO_CREATE | Context.BIND_NOT_FOREGROUND); }
            catch (RuntimeException ignored) { bound = false; }
            // Some devices report a successful bind before ever connecting.
            main.removeCallbacks(retry);
            main.postDelayed(retry, bound ? 12_000 : 3_000);
        }

        private final Runnable retry = () -> {
            if (host == null) reconnect();
        };

        private void reconnect() {
            host = null;
            if (bound) {
                try { app.unbindService(this); } catch (IllegalArgumentException ignored) {}
                bound = false;
            }
            main.removeCallbacks(retry);
            main.postDelayed(this::bind, 1_500);
        }

        @Override public void onServiceConnected(ComponentName name, IBinder service) {
            INodeHost next = INodeHost.Stub.asInterface(service);
            host = next;
            control.execute(() -> {
                try {
                    nodeUid = app.getPackageManager().getPackageUid(name.getPackageName(), 0);
                    next.register(bridge, version);
                    lastStatus = null;
                    if (hookError != null) reportFailure(hookError);
                    else publishStatus(next);
                } catch (Exception e) {
                    if (host == next) main.post(this::reconnect);
                }
            });
        }

        @Override public void onServiceDisconnected(ComponentName name) { reconnect(); }
        @Override public void onBindingDied(ComponentName name) { reconnect(); }
        @Override public void onNullBinding(ComponentName name) { reconnect(); }

        private void publishStatus(INodeHost expected) {
            if (host != expected || hookError != null) return;
            control.execute(() -> {
                if (host != expected || hookError != null) return;
                try {
                    JSONObject status = new JSONObject(readStatus());
                    if (!status.optBoolean("ok")) {
                        String code = status.optString("code");
                        if (!java.util.Arrays.asList("BUSY", "TIMEOUT", "CANCELLED", "HOOK_ERROR").contains(code)) {
                            reportFailure(api.lastMember() + " (" + code + ")");
                        }
                        return;
                    }
                    String state = status.optBoolean("ready") ? "im_ready" :
                        status.optBoolean("loggedIn") ? "im_not_ready" : "not_logged_in";
                    if (!state.equals(lastStatus)) {
                        expected.event(state, HitWire.json("appVersion", version).toString());
                        lastStatus = state;
                    }
                } catch (Exception e) {
                    if (host == expected) main.post(this::reconnect);
                } finally {
                    if (host == expected && hookError == null) main.postDelayed(() -> publishStatus(expected), 2_000);
                }
            });
        }

        private void reportFailure(String detail) {
            if (hookError == null) android.util.Log.e("AlterHit", "Hook failure: " + detail);
            hookError = detail;
            INodeHost current = host;
            if (current != null) {
                try { current.event("hook_error", HitWire.json("detail", detail, "appVersion", version).toString()); }
                catch (RemoteException | RuntimeException e) { main.post(this::reconnect); }
            }
        }

        private boolean allowed() {
            int uid = Binder.getCallingUid();
            return uid == nodeUid || uid == Process.myUid(); // Local calls still require the app's own process.
        }

        private String readStatus() {
            try { return api.status().toString(); }
            catch (LinkageError e) {
                reportFailure(api.lastMember());
                return HitWire.error("HOOK_ERROR", api.lastMember());
            } catch (Exception e) {
                return HitWire.error("HIT_FAILURE", "Could not check HIT IM readiness");
            }
        }

        private final IHitBridge.Stub bridge = new IHitBridge.Stub() {
            @Override public String call(String method, String argsJson) {
                if (!allowed()) return HitWire.error("FORBIDDEN", "Caller is not the Alter node");
                try {
                    JSONObject args = new JSONObject(argsJson);
                    String request = args.optString("_request");
                    if ("cancel".equals(method)) {
                        if (!request.isEmpty()) {
                            synchronized (earlyCancels) {
                                FutureTask<String> task = requests.get(request);
                                if (task != null) {
                                    task.cancel(true);
                                    worker.remove(task);
                                } else {
                                    if (earlyCancels.size() >= 64) earlyCancels.remove(earlyCancels.iterator().next());
                                    earlyCancels.add(request);
                                }
                            }
                        }
                        return HitWire.json("ok", true).toString();
                    }
                    if (hookError != null) return HitWire.error("HOOK_ERROR", hookError);
                    if ("status".equals(method)) return readStatus();
                    long timeout = HitWire.IM_RECONNECT.equals(method) ? 48_000 : 42_000;
                    return run(request, () -> api.call(method, args).toString(), timeout);
                } catch (Exception e) {
                    return HitWire.error("INVALID_ARGS", "哈工大桥接参数无效");
                }
            }

            @Override public String download(String fileRef, ParcelFileDescriptor sink) {
                if (!allowed() || sink == null) {
                    close(sink);
                    return HitWire.error("FORBIDDEN", "Caller or download descriptor is invalid");
                }
                try (ParcelFileDescriptor owned = sink) {
                    JSONObject input = fileRef.startsWith("hit1.") ? HitWire.json("ref", fileRef) : new JSONObject(fileRef);
                    if (hookError != null) return HitWire.error("HOOK_ERROR", hookError);
                    long now = android.os.SystemClock.elapsedRealtime();
                    long deadline = Math.min(input.optLong("deadlineMs", now + 90_000), now + HitWire.DOWNLOAD_MAX_MS);
                    if (deadline <= now) return HitWire.error("TIMEOUT", "HIT download deadline reached");
                    return run(input.optString("_request"), () -> {
                        try (ParcelFileDescriptor copy = ParcelFileDescriptor.dup(owned.getFileDescriptor())) {
                            return api.download(input.getString("ref"), copy, deadline).toString();
                        }
                    }, deadline - now);
                } catch (Exception e) {
                    return HitWire.error("DOWNLOAD_IO", "Download descriptor or file reference is invalid");
                }
            }
        };

        private String run(String id, java.util.concurrent.Callable<String> action, long timeoutMs) {
            FutureTask<String> task = new FutureTask<>(() -> {
                try { return action.call(); }
                catch (HitApp.Failure e) { return HitWire.error(e.code, e.getMessage()); }
                catch (InterruptedException e) { Thread.currentThread().interrupt(); return HitWire.error("CANCELLED", "Request cancelled"); }
                catch (TimeoutException | HitSpaceDownloads.DeadlineExceeded e) {
                    return HitWire.error("TIMEOUT", "HIT app response timed out");
                }
                catch (org.json.JSONException | IllegalArgumentException e) { return HitWire.error("INVALID_ARGS", "哈工大桥接参数无效"); }
                catch (LinkageError e) {
                    reportFailure(api.lastMember());
                    return HitWire.error("HOOK_ERROR", api.lastMember());
                }
                catch (Throwable e) { return HitWire.error("HIT_FAILURE", "HIT app could not complete the request"); }
            });
            if (!id.isEmpty()) {
                synchronized (earlyCancels) {
                    if (earlyCancels.remove(id)) return HitWire.error("CANCELLED", "Request cancelled");
                    if (requests.putIfAbsent(id, task) != null) return HitWire.error("BUSY", "Duplicate bridge request");
                }
            }
            try {
                worker.execute(task);
                return task.get(timeoutMs, TimeUnit.MILLISECONDS);
            } catch (TimeoutException e) {
                return HitWire.error("TIMEOUT", "HIT bridge operation timed out");
            } catch (java.util.concurrent.CancellationException | InterruptedException e) {
                return HitWire.error("CANCELLED", "Request cancelled");
            } catch (java.util.concurrent.RejectedExecutionException e) {
                return HitWire.error("BUSY", "HIT bridge queue is full");
            } catch (Exception e) {
                return HitWire.error("HIT_FAILURE", "HIT bridge operation failed");
            } finally {
                task.cancel(true);
                worker.remove(task);
                if (!id.isEmpty()) requests.remove(id, task);
            }
        }

        private static void close(ParcelFileDescriptor fd) {
            if (fd != null) try { fd.close(); } catch (Exception ignored) {}
        }
    }
}
