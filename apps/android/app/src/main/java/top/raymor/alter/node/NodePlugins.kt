package top.raymor.alter.node

import top.raymor.alter.node.core.NodePluginRegistry
import top.raymor.alter.node.core.PluginHost
import top.raymor.alter.node.hit.HitPlugin
import top.raymor.alter.node.phone.PhonePlugin

internal fun nodePlugins(host: PluginHost) = NodePluginRegistry(listOf(
    HitPlugin(host),
    PhonePlugin(host),
))
