package top.raymor.alter.node.hit;

import android.app.Application;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;

/**
 * Spike entry: `adb shell am broadcast -a top.raymor.alter.hit.FETCH -p cn.edu.hit.welink --es group "<群名>"`.
 * Writes history.json and copies attachments to the app's external files dir under alter/<groupId>/.
 */
final class HitCommands {
    static final String FETCH = "top.raymor.alter.hit.FETCH";

    static void install(Application app, ClassLoader cl) {
        IntentFilter filter = new IntentFilter(FETCH);
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                String group = intent.getStringExtra("group");
                int page = intent.getIntExtra("page", 50);
                new Thread(() -> fetch(app, cl, group, page), "alter-hit-fetch").start();
            }
        };
        app.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED);
        HitProbe.log("commands ready");
    }

    static void fetch(Application app, ClassLoader cl, String group, int page) {
        long started = System.currentTimeMillis();
        try {
            GroupHistory history = new GroupHistory(cl);
            history.pageSize = page;
            GroupHistory.Result result = history.read(group);
            File dir = new File(app.getExternalFilesDir("alter"), result.groupId());
            File files = new File(dir, "files");
            files.mkdirs();
            JSONArray rows = new JSONArray();
            for (GroupHistory.Row row : result.rows()) {
                JSONArray attachments = new JSONArray();
                for (GroupHistory.Attachment a : row.attachments()) {
                    JSONObject item = new JSONObject().put("name", a.name()).put("size", a.size()).put("status", a.status());
                    if (a.path() != null) {
                        File copy = unique(files, row.time() + "_" + safe(a.name()));
                        // Received files sit in AnyOffice encrypted storage; the app's own opener decrypts them.
                        try (java.io.InputStream in = (java.io.InputStream) de.robv.android.xposed.XposedHelpers.callStaticMethod(
                                de.robv.android.xposed.XposedHelpers.findClass("com.huawei.im.esdk.utils.n", cl), "o0", a.path())) {
                            Files.copy(in, copy.toPath(), StandardCopyOption.REPLACE_EXISTING);
                        }
                        item.put("file", "files/" + copy.getName());
                    }
                    attachments.put(item);
                }
                rows.put(new JSONObject().put("id", row.id()).put("time", row.time()).put("sender", row.sender())
                    .put("nick", row.nick()).put("type", row.type()).put("body", row.body()).put("attachments", attachments));
            }
            JSONObject out = new JSONObject().put("group", group).put("groupId", result.groupId())
                .put("status", result.historyStatus()).put("count", rows.length())
                .put("tookMs", System.currentTimeMillis() - started).put("messages", rows);
            try (FileOutputStream os = new FileOutputStream(new File(dir, "history.json"))) {
                os.write(out.toString(1).getBytes(StandardCharsets.UTF_8));
            }
            HitProbe.log("fetch done " + rows.length() + " rows, " + result.historyStatus() + " -> " + dir);
        } catch (Throwable t) {
            HitProbe.log("fetch failed: " + android.util.Log.getStackTraceString(t));
        }
    }

    static String safe(String name) {
        return name == null ? "file" : name.replaceAll("[/\\\\:*?\"<>|]", "_");
    }

    static File unique(File dir, String name) {
        File f = new File(dir, name);
        for (int i = 2; f.exists(); i++) f = new File(dir, i + "_" + name);
        return f;
    }
}
