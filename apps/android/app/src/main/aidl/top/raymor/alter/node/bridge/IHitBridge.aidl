package top.raymor.alter.node.bridge;

import android.os.ParcelFileDescriptor;

// Implemented by the hook inside the HIT app process. Raw data only; the node formats and caches.
// Every method returns a JSON string: {"ok":true,...} or {"ok":false,"code":"...","message":"..."}.
interface IHitBridge {
    String call(String method, String argsJson);
    // Writes the decrypted file into `sink` (opened for writing by the node) and closes it.
    String download(String fileRef, in ParcelFileDescriptor sink);
}
