package top.raymor.alter.node.hit;

import android.os.SystemClock;
import android.util.Log;
import de.robv.android.xposed.XC_MethodHook;

import java.io.Closeable;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.net.ProtocolException;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.util.LinkedHashMap;
import java.util.Map;

/** Uses the HWBox SDK for authorized group-space reads from the bridge worker. */
final class HitSpaceDownloads {
    private static final String DRIVE = "com.huawei.sharedrive.sdk.android.";
    private static final int CACHE_SIZE = 512;
    private static final int MAX_ATTEMPTS = 4;
    private static final int MAX_RESUMES = 5;
    // On a stalled full response, keep each range below the smallest observed body stall (15,948 bytes).
    private static final int RESUME_CHUNK_BYTES = 15 * 1024;
    private static final long URL_TIMEOUT_MS = 23_000L;
    private static final long BODY_TIMEOUT_MS = 18_000L;
    private static final long RANGE_TIMEOUT_MS = 14_000L;
    private final HitReflection r;
    private Class<?> clientException;

    static final class DeadlineExceeded extends IOException {
        DeadlineExceeded() { super("HIT download deadline reached"); }
    }
    private final Map<String, Object> entries = new LinkedHashMap<>(CACHE_SIZE, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Object> entry) { return size() > CACHE_SIZE; }
    };

    HitSpaceDownloads(HitReflection reflection) { r = reflection; }

    void clear() { entries.clear(); }
    void remember(String ref, Object file) { entries.put(ref, file); }
    Object find(String ref) { return entries.get(ref); }

    void check() throws Exception {
        Class<?> input = r.type(DRIVE + "newservice.ServiceInputParameter");
        r.constructor("space.input", input);
        r.method("space.setFileId", input, "setFileId", String.class);
        r.method("space.setOwnerId", input, "setOwnerId", String.class);
        r.method("space.setLink", input, "setLink", boolean.class);
        Class<?> client = r.type(DRIVE + "newservice.HWBoxFileClient");
        r.method("space.fileClient", client, "getInstance", String.class);
        r.method("space.permissionRequest", client, "teamSpacePermissions", input);
        r.method("space.permissions", r.returns("space.permissionRequest"), "getPermissions");
        r.method("space.allowed", r.returns("space.permissions"), "getDownload");
        clientException = r.type(DRIVE + "exception.ClientException");
        r.method("space.status", clientException, "getStatusCode");

        // Resolve the same SDK calls used by HWBoxFileClient.downLoadFile. Keeping the response
        // available lets us close failed requests and validate Content-Range on resumption.
        r.method("space.downloadUrl", client, "getDownLoadUrl", input);
        r.method("space.headerInfo", client, "getHttpHeadersAndOwnerId", input);
        r.method("space.headers", r.returns("space.headerInfo"), "getHeaders");
        Class<?> headers = r.returns("space.headers");
        r.method("space.putHeader", headers, "put", String.class, String.class);
        r.method("space.getResponse", client, "getResponse", int.class, String.class, headers, String.class, long.class);
        Class<?> response = r.returns("space.getResponse");
        r.method("space.httpStatus", response, "g");
        r.method("space.header", response, "n", String.class);
        r.method("space.body", response, "a");
        r.method("space.byteStream", r.returns("space.body"), "byteStream");
    }

    int status(Throwable failure) throws Exception {
        int status = 0;
        for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
            if (clientException.isInstance(cause)) {
                int current = ((Number) r.call("space.status", cause)).intValue();
                if (current != 0) status = current;
            }
        }
        return status;
    }

    static boolean isRetryableStatus(int status) {
        // SERVER_ERROR (901) is how this SDK reports transport and some login failures.
        return status == 901 || status == 502 || status == 503 || status == 504;
    }

    private void checkPermission(Object client, Object request, long deadline) throws Exception {
        // HWBox's UI wrapper only delivers the result to a live Activity.
        Object response = permissionResponse(client, request, deadline);
        checkInterrupted();
        Object permission = response == null ? null : r.call("space.permissions", response);
        if (permission == null || ((Number) r.call("space.allowed", permission)).intValue() != 1) {
            throw new HitApp.Failure("SPACE_PERMISSION_DENIED", "HIT did not grant download permission for this file");
        }
    }

    private Object permissionResponse(Object client, Object request, long deadline) throws Exception {
        for (int attempt = 0; ; attempt++) {
            checkInterrupted();
            remaining(deadline);
            try {
                return r.call("space.permissionRequest", client, request);
            } catch (InterruptedException e) { throw e; }
            catch (Exception e) {
                checkInterrupted();
                remaining(deadline);
                int status = status(e);
                if (status == 401 || status == 403) {
                    throw new HitApp.Failure("SPACE_PERMISSION_DENIED", "HIT denied the group-space permission request");
                }
                if (attempt < 2 && isRetryableStatus(status)) {
                    Log.i("AlterHit", "retrying group-space permission request, SDK status=" + status);
                    backoff(attempt, deadline);
                    continue;
                }
                for (Throwable cause = e; cause != null; cause = cause.getCause()) {
                    if (cause instanceof SocketTimeoutException) {
                        throw new HitApp.Failure("SPACE_PERMISSION_TIMEOUT", "HIT group-space permission request timed out");
                    }
                }
                throw new HitApp.Failure("SPACE_PERMISSION_QUERY_FAILED", "HIT group-space permission request failed");
            }
        }
    }

    InputStream download(String ownerId, String fileId, long expectedSize, long deadline) throws Exception {
        if (ownerId.isEmpty() || fileId.isEmpty()) {
            throw new HitApp.Failure("SPACE_INVALID_FILE", "HIT returned no group-space file identity");
        }
        Object request = r.create("space.input");
        r.call("space.setFileId", request, fileId);
        r.call("space.setOwnerId", request, ownerId);
        r.call("space.setLink", request, false);
        Object client = r.call("space.fileClient", null, "espace");
        checkPermission(client, request, deadline);
        Transfer transfer = new Transfer(client, request, expectedSize, deadline);
        transfer.stream = transfer.open();
        return transfer;
    }

    private final class Transfer extends InputStream {
        private final Object client;
        private final Object request;
        private final long expectedSize;
        private final long deadline;
        private InputStream stream;
        private String url;
        private String etag;
        private long offset;
        private long rangeEnd;
        private int resumes;

        Transfer(Object client, Object request, long expectedSize, long deadline) {
            this.client = client;
            this.request = request;
            this.expectedSize = expectedSize;
            this.deadline = deadline;
        }

        private InputStream open() throws Exception {
            int status = 0;
            for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
                checkInterrupted();
                remaining(deadline);
                String phase = url == null ? "url" : offset > 0 ? "resume" : "body";
                try {
                    if (url == null) url = lookupUrl();
                    if (url == null || url.isEmpty()) break;
                    phase = offset > 0 ? "resume" : "body";
                    Object info = r.call("space.headerInfo", client, request);
                    Object headers = r.call("space.headers", info);
                    r.call("space.putHeader", headers, "Accept-Encoding", "identity");
                    long end = Math.min(offset + RESUME_CHUNK_BYTES, expectedSize);
                    if (offset > 0) {
                        r.call("space.putHeader", headers, "Range", "bytes=" + offset + "-" + (end - 1));
                        if (etag != null && !etag.startsWith("W/")) {
                            r.call("space.putHeader", headers, "If-Range", etag);
                        }
                    }
                    long timeout = Math.min(offset == 0 ? BODY_TIMEOUT_MS : RANGE_TIMEOUT_MS, remaining(deadline));
                    Object response = r.call("space.getResponse", client, 0, url, headers, null, timeout);
                    status = ((Number) r.call("space.httpStatus", response)).intValue();
                    Object body = r.call("space.body", response);
                    if (body == null) break;
                    InputStream acceptedStream = null;
                    try {
                        boolean accepted = false;
                        if (offset == 0 && status == 200) {
                            etag = (String) r.call("space.header", response, "ETag");
                            accepted = true;
                        } else if (offset > 0 && status == 206) {
                            String range = (String) r.call("space.header", response, "Content-Range");
                            String returnedEtag = (String) r.call("space.header", response, "ETag");
                            String expected = "bytes " + offset + "-" + (end - 1) + "/" + expectedSize;
                            accepted = expected.equals(range) && (etag == null || etag.equals(returnedEtag));
                            if (accepted) {
                                if (rangeEnd == 0) Log.i("AlterHit", "group-space resume accepted at bytes=" + offset);
                                rangeEnd = end;
                            }
                        }
                        if (accepted) {
                            acceptedStream = (InputStream) r.call("space.byteStream", body);
                            if (acceptedStream != null) return acceptedStream;
                        }
                    } finally {
                        if (acceptedStream == null) ((Closeable) body).close();
                    }
                } catch (InterruptedException | DeadlineExceeded e) { throw e; }
                catch (Exception e) {
                    checkInterrupted();
                    remaining(deadline);
                    status = status(e);
                    Throwable root = e;
                    while (root.getCause() != null) root = root.getCause();
                    Log.w("AlterHit", "group-space " + phase + " request failed, SDK status=" + status
                        + " exception=" + root.getClass().getSimpleName() + " offset=" + offset + " attempt=" + (attempt + 1));
                }
                if (!isRetryableStatus(status) || attempt + 1 == MAX_ATTEMPTS) break;
                // A transient body failure can reuse the authorized URL.
                backoff(attempt, deadline);
            }
            remaining(deadline);
            if (status == 401 || status == 403) {
                throw new HitApp.Failure("SPACE_PERMISSION_DENIED", "HIT denied the group-space file transfer");
            }
            Log.w("AlterHit", "group-space download unavailable, HTTP or SDK status=" + status);
            throw new HitApp.Failure("SPACE_DOWNLOAD_REQUEST_FAILED", "HIT group-space download request failed");
        }

        private String lookupUrl() throws Exception {
            // The SDK's URL method delegates to the same response method with a default timeout.
            // Change that timeout only for this client and bridge worker during this lookup.
            Thread worker = Thread.currentThread();
            long timeout = Math.min(URL_TIMEOUT_MS, remaining(deadline));
            XC_MethodHook.Unhook hook = r.hook("space.getResponse", new XC_MethodHook() {
                @Override protected void beforeHookedMethod(MethodHookParam param) {
                    if (param.thisObject == client && Thread.currentThread() == worker
                        && ((Long) param.args[4]) == 0L) param.args[4] = timeout;
                }
            });
            try { return (String) r.call("space.downloadUrl", client, request); }
            finally { hook.unhook(); }
        }

        @Override public int read() throws IOException {
            byte[] single = new byte[1];
            return read(single, 0, 1) == -1 ? -1 : Byte.toUnsignedInt(single[0]);
        }

        @Override public int read(byte[] buffer, int start, int length) throws IOException {
            if (length == 0) return 0;
            while (true) {
                remaining(deadline);
                if (rangeEnd > 0 && offset == rangeEnd) {
                    if (offset == expectedSize) return -1;
                    nextRange();
                }
                try {
                    int requestSize = rangeEnd == 0 ? length : (int) Math.min(length, rangeEnd - offset);
                    int read = stream.read(buffer, start, requestSize);
                    if (read == -1 && expectedSize > 0 && offset < expectedSize) {
                        throw new EOFException("Incomplete HIT group-space response");
                    }
                    if (read > 0) offset += read;
                    return read;
                } catch (SocketTimeoutException | SocketException | ProtocolException | EOFException e) {
                    remaining(deadline);
                    if ((offset > 0 && offset >= expectedSize) || resumes >= MAX_RESUMES
                        || Thread.currentThread().isInterrupted()) throw e;
                    Log.i("AlterHit", "resuming group-space body at bytes=" + offset + " expected=" + expectedSize
                        + " exception=" + e.getClass().getSimpleName() + " attempt=" + (resumes + 1));
                    try { backoff(resumes++, deadline); }
                    catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new java.io.InterruptedIOException("HIT download interrupted");
                    }
                    nextRange();
                }
            }
        }

        private void nextRange() throws IOException {
            stream.close();
            try { stream = open(); }
            catch (DeadlineExceeded e) { throw e; }
            catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new java.io.InterruptedIOException("HIT download interrupted");
            }
            catch (Exception retry) { throw new IOException("Could not resume HIT group-space body", retry); }
        }

        @Override public void close() throws IOException { stream.close(); }
    }

    static long remaining(long deadline) throws DeadlineExceeded {
        long left = deadline - SystemClock.elapsedRealtime();
        if (left <= 0) throw new DeadlineExceeded();
        return left;
    }

    private static void backoff(int attempt, long deadline) throws InterruptedException, DeadlineExceeded {
        Thread.sleep(Math.min(350L << Math.min(attempt, 3), remaining(deadline)));
    }

    private static void checkInterrupted() throws InterruptedException {
        if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
    }
}
