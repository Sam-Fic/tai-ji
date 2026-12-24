---
"@zhushanwen/pi-host-internals": patch
---

marker 上下文过滤器对不含 `content` 字段的消息直接原样返回（`!("content" in message)` 早退），不再把消息断言成带 `content` 的形状后读取。
