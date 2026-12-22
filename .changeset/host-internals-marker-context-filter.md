---
"@zhushanwen/pi-host-internals": major
---

宿主内部协议设施收敛（breaking，旧契约与旧模块移除，不保留别名）：

- 退役 client 消息 id 映射模块与 `taiji.client-msg-id` 宿主命令契约：`registerMsgIdMapper` 及 `taiji.client-msg-id` 契约整体移除（该映射不再由 pi 侧提供，消费方改用 outbox / 消息身份通道）。
- 新增 LLM 上下文投递标记过滤 `registerMarkerContextFilter`（挂 pi `context` 事件）：`<!--taiji:msg:...-->` 标记继续随文本落盘与透传，仅从 LLM 视野剥除（message 的 content 文本块与 summary 皆剥，只剥紧邻的单个前导分隔符；标记体宽松匹配，兼容新裸 uuid 与 legacy `u-` 前缀形态）。
