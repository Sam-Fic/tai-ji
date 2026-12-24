---
"@zhushanwen/pi-delivery-port": minor
---

投递端口新增 `notifyPendingUnregistered`：pending 注销事实已落盘但无投递边沿的场景（如 interrupted 注销），只唤醒在途 collect 等待器复评快照（collectArm 第四态 unregistered-no-entry 结清），不改等待集、不触碰挂起缓冲；调用方须先落盘 pending:unregister 再调（顺序契约）。
