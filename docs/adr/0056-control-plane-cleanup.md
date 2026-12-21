# ADR-0056 控制面只消费当前记录，停止每周问卷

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
