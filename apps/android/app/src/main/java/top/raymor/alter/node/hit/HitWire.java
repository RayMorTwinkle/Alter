package top.raymor.alter.node.hit;

import org.json.JSONException;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

public final class HitWire {
    public static final String HIT = "cn.edu.hit.welink";
    static final String NODE = "top.raymor.alter.node";
    static final String ACTION = NODE + ".BIND_HIT";
    public static final String VERIFIED = "7.55.3";
    static final String IM_RECONNECT = "imReconnect";
    static final long IM_RECONNECT_MAX_MS = 45_000L;
    static final String SPACE_NOT_INITIALIZED = "SPACE_NOT_INITIALIZED";
    static final String SPACE_SETUP_GUIDANCE = "请在哈工大 App 里打开一次该群的空间标签，再重试。";
    static final long FILE_LIMIT = 25L * 1024 * 1024;
    static final long DOWNLOAD_MAX_MS = 105_000L;

    private HitWire() {}

    static JSONObject json(Object... entries) {
        JSONObject object = new JSONObject();
        try {
            for (int i = 0; i < entries.length; i += 2) {
                if (entries[i + 1] != null) object.put((String) entries[i], entries[i + 1]);
            }
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
        return object;
    }

    static String ref(JSONObject data) {
        return "hit1." + Base64.getUrlEncoder().withoutPadding()
            .encodeToString(data.toString().getBytes(StandardCharsets.UTF_8));
    }

    static JSONObject decode(String ref) throws JSONException {
        if (!ref.startsWith("hit1.") || ref.length() > 4096) throw new JSONException("Invalid file reference");
        return new JSONObject(new String(Base64.getUrlDecoder().decode(ref.substring(5)), StandardCharsets.UTF_8));
    }

    static String error(String code, String message) {
        return json("ok", false, "code", code, "message", message).toString();
    }
}
