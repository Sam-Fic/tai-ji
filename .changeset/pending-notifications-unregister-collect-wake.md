---
"@zhushanwen/pi-pending-notifications": minor
---

collect_results 收取链两修：① pending 注销顺序契约——unregister entry 同步落盘后才经投递端口唤醒 collect 等待器（保证第四态复评能读到注销记录；落盘失败跳过唤醒）；② 批量收取去重（appendCollectedUnique）+ 未收齐 id 的复评重收，消除跨来源重复条目与漏收。
