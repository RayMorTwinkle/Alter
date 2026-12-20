package top.raymor.alter.node.bridge;

import top.raymor.alter.node.bridge.IHitBridge;

// Exported by the node app (HitBridgeService). The hook binds on HIT app start and registers itself.
// The service only accepts calls from the HIT app's uid.
interface INodeHost {
    void register(IHitBridge bridge, String appVersion);
    void event(String kind, String json);
}
