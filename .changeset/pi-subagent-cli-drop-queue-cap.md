---
'@zhushanwen/pi-subagent-cli': patch
---

fd3 raw mirror 写入器移除 1 MiB 写队列上限：帧只在 run 已结束与 fd3 通道真死两态丢弃，合法大帧（如 agent_end 全量历史载荷）不再被误丢，消除下游 seq 空洞降级的最大来源。
