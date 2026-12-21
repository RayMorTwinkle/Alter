# P1-B 上线前核对

以下是部署条件，尚未核对生产。先备份，缺项请离线补齐再切换。

- 停止并清空在途插件派发任务。插件和节点声明均须移除 agent。根文档 host-grants 已记录需要保留的授权，未决定的权限按现有默认声明处理。历史未知能力不参与授权或账本展示，plugin-ai 只读取插件 ID、日期、额度和用量，旧额外工具不生效。无需重写文档。
- plugins/registry.json 中所有版本和待审批清单及对应安装包均使用 read、write、irreversible。每个已安装版本具有明确的 userApproved 和完整的 sources 轮询状态（包括 baseline、seen、nextPollAt）。每个版本有 installedAt，待审批项已保存 staged 目录。旧包重新安装审批。
- settings.json 有效覆盖已并入 config/user.yaml，ALTER_APPROVAL_MODEL 仅 on 或 off。usage.jsonl 已导入 usage.sqlite，另核对 partial 文件的坏行。当日主动用量记录须有 proactive=true，建议在 Brain 时区跨日后切换，并先结束在途巡检任务。
- model-capabilities.json 的环境模型覆盖和学习结果已并入 models.json 的 envModels 数组，每项为 `{"id":"模型名","overrides":{"maxTokens":1024},"learnedTextOnly":true}`，后两个字段按需填写。切换 opaque 模式仍需清除历史私有模型标识。
- Hub 已有 plans、quotaUsage（含旧 trialUsage）、users.planId（已折算旧额度）、brain（允许 none/cloud/local）、brainTokenHash、brainTrust、brainPrevious、gatewaySettings.defaultPlanId 和 registration、invites.uses 和 maxUses（已计入历史使用）、pairingCodes.purpose。modelUsage.source 接受 node、instance、brain。
- 本地 Brain 已配置 ALTER_LLM_ALIASES 和 hub/main、hub/task 等当前别名。外部管理员 Brain 的 ALTER_USER_ID 须为 Hub 中该账号的真实 ID。节点令牌使用真实用户 ID 前缀，旧 admin 前缀需重新配对。网关支持 cancel-setup、节点模型接口和显式 upgrade。节点配置已移除 adapters，已有任务 runner.picked 明确为 auto 或 explicit。执行器优先级相同时取节点上报顺序。
