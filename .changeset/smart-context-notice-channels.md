---
"@zhushanwen/pi-smart-context": minor
---

系统消息通知通道三分（此前四类全走 nextTurn 队列 + display:true，导致用户在压缩完成后才收到「到阈值了」的过期判断）：

- 阈值提醒 / 压缩失败 / 手动压缩回执改走 user 通道（无 deliverAs + triggerTurn:false，空闲时同帧 append，对话流立刻可见；streaming 窗口内挂回合尾）
- agent 通道常驻内容（三条件自查 / 模型跨界 / downshift）改在 `before_agent_start` 投递那一刻用实时事实复核——用量未知、已压缩、不再越档的条目直接丢弃，不再把压缩前的「已越阈值」原样投出
- 压缩完成回执保留 nextTurn（一次性事实，不随后续状态失真）
- 档位序号按用户配置表的绝对位置计算（此前用本次越过列表的下标，单独越过 600K 会输出「第 1 档」）；序号经 `crossedTierOrdinals` 随用户行载荷下发，ui 不再自行推断
