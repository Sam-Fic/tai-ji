---
"@zhushanwen/session-delivery": minor
---

消息域内核收敛：删除合批（一条目一次 send）、五态状态机（收敛 pending|delivered 两态）、终局行族与三级判重（幂等重建归 outbox 记录）、corrupt-quarantine 隔离器（只读损坏评估 assessCorruptLines 保留）；DeliveryFailurePolicy 词表收敛为单值 'retain'（留队并上报）；DeliveryStore 端口收敛为 persist/ack/loadUndelivered/loadAll 最小面（loadAll 返回形状简化为 {records}）；条目状态类型更名 DeliveryEntryStatus 并新增 attempted 字段；新增导出消息 outbox 契约全部符号（OutboxMessage/OutboxState/OutboxStorage/takeStartupPlan 等，outbox.json 为用户消息未送达态唯一持久形态）。
