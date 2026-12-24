# ADR-0058 控制面只消费当前记录，停止每周问卷

- 状态：已接受
- 日期：2026-12-21

## 背景

ADR-0017 的每周问卷已暂停，仍有独立落盘和调度路径。主会话 ID 在不同数据库中重复，按 ID 保存的时钟会串用。任务回执和唤醒类型散落在多个消费者中。

## 决策

撤销 ADR-0017 中的问卷部分。保留偏好、交互、通知评价、巡检采纳率和漏斗。主会话绑定运行环境，内置唤醒共享分类表，工具通过 details 传递动作 ID。只消费当前数据格式。

## 备选方案

逐次启动时猜测并修复历史记录可能选错渠道、事件提供者或停止原因，还会在启动时重复查找历史记录。

## 后果

上线前停写、备份，逐项核对。未满足时先在旧版完成迁移或手工转换。

- 确认 alter.advance-leases、alter.schedule.{digest,goal-review,reminder,feedback} 和 schedules.retiring 中的工作任务均已终止，无待重放的旧工具调用或巡检。将旧提醒及重复规则迁入 scheduled-tasks，核对 nextAt、暂停和取消状态，清除旧调度行。所有安排有 type 并已去掉 action，事件触发器保存唯一 eventSource。
- Tasks 每行有 context、createdAt、worker、thinking。用户停止的 interrupted/failed 行有 stopped=true。历史 finish 提示转为当前格式。派发回执需要 details.actionId 和可选的 queued。仍需接续的任务要核对其来源唤醒的 channel，否则文件默认走网页。
- 用户输入使用 alter.user-input，带 userChannel、source 和显示标签。旧 CLI、无元数据的报告和审批、send_message 及纯文本派发回执若需原样展示，先转换为当前条目和工具 details，否则历史展示会缺少分类或关联。
- digest-day.overflow 已清空或转存，核对摘要游标。巡检 history 有对应 lastDecision。memory.sqlite 已是条目格式，memory-prompt 为版本 1 或先清空该缓存。
- 导出 data/feedback.sqlite 到 data/archive/ 并验证后再删除。主库另有 feedback、feedback-outcomes 文档，如需保留也单独归档。保留 feedback-settings 的 heartbeatBias、triagePreference、permissionNotes 和 user-interaction，通知、巡检及其采纳记录不删除。清理 feishu-cards 中的问卷回执，只留下审批记录，避免旧卡被当作审批更新。清理待推送的问卷通知。

- 各端同步切换。记忆 PATCH 用 body、dueAt，搜索用 type。提醒从 schedules.create 创建。外部用户渠道先注册，文件投递按执行时可用的渠道校验。

## 如何验证

检查不同实例的时间和打断隔离、异构渠道投递、任务关联、调度重启、记忆读写和评分统计，确认没有问卷路由、订阅和新落盘。

## 平台层上线前提

- 停止并清空在途插件派发任务。插件和节点声明均须移除 agent。根文档 host-grants 已记录需要保留的授权，未决定的权限按现有默认声明处理。历史未知能力不参与授权或账本展示，plugin-ai 只读取插件 ID、日期、额度和用量，旧额外工具不生效。无需重写文档。
- plugins/registry.json 中所有版本和待审批清单及对应安装包均使用 read、write、irreversible。每个已安装版本具有明确的 userApproved 和完整的 sources 轮询状态（包括 baseline、seen、nextPollAt）。每个版本有 installedAt，待审批项已保存 staged 目录。旧包重新安装审批。
- settings.json 有效覆盖已并入 config/user.yaml，ALTER_APPROVAL_MODEL 仅 on 或 off。usage.jsonl 已导入 usage.sqlite，另核对 partial 文件的坏行。当日主动用量记录须有 proactive=true，建议在 Brain 时区跨日后切换，并先结束在途巡检任务。
- model-capabilities.json 的环境模型覆盖和学习结果已并入 models.json 的 envModels 数组，每项为 `{"id":"模型名","overrides":{"maxTokens":1024},"learnedTextOnly":true}`，后两个字段按需填写。切换 opaque 模式仍需清除历史私有模型标识。
- Hub 已有 plans、quotaUsage（含旧 trialUsage）、users.planId（已折算旧额度）、brain（允许 none/cloud/local）、brainTokenHash、brainTrust、brainPrevious、gatewaySettings.defaultPlanId 和 registration、invites.uses 和 maxUses（已计入历史使用）、pairingCodes.purpose。modelUsage.source 接受 node、instance、brain。
- 本地 Brain 已配置 ALTER_LLM_ALIASES 和 hub/main、hub/task 等当前别名。管理员的外部 Brain 未设置 ALTER_USER_ID 时默认使用 admin，Hub 将 admin. 前缀的节点令牌路由到主管理员的 Brain，无需重新配对。网关支持 cancel-setup、节点模型接口和显式 upgrade。节点配置已移除 adapters，已有任务 runner.picked 明确为 auto 或 explicit。节点重新上报执行器清单后，历史使用情况相同时优先选择 priority 较高的执行器，同优先级沿用上报顺序。
