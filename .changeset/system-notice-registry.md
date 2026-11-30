---
"@zhushanwen/extension-protocol": minor
---

新增系统消息通知契约词表与查表入口（customType 集合双轨是本表要消灭的漂移源，消费侧统一走查表函数）：

- `SYSTEM_NOTICES` 登记表：全部 custom message 通知的 (customType, source) 二元组登记（受众 / 通道 / 可见性 / 载荷形态 / 去抖 / owner / 触发条件七项必填），机器检查 `scripts/check-system-notice-contract.mjs` 消费同一张表
- `systemNoticeOf(customType, source)` / `systemNoticesOf(audience)`：消费侧唯一查表入口（此前 shared 侧手写 `COMPLETE_NOTIFY_CUSTOM_TYPES` 集合，现从登记表派生）
- smart-context 通知契约：`SMART_CONTEXT_NOTICE_CUSTOM_TYPE` / `COMPACTION_ENTRY_APPENDED_SOURCE` 常量 + `parseSmartContextNoticeDetails` / `parseCompactionPersistSignal` 防御性解析（写侧扩展 / 读侧 runtime 与 ui 同源消费）
