---
'@zhushanwen/pi-session-manager': minor
---

session-manager 工具跨会话互操作化：`list_my_sessions` 改名 `list_sessions` 并列出全部会话（最近活跃倒序、默认过滤归档可参数打开、search 子串检索、limit/offset 分页，回包 total/hasMore）；send/history/status/abort/delete/archive 对任意会话开放（运行时不再限定 agent 自己创建的子会话，不存在/已删除/已归档统一报 target session not found）；delete_session 保留 USER-INITIATED ONLY 文案约束。注意：调度模式预设 allowlist 已随改名同步；用户自定义预设里写的旧工具名 `list_my_sessions` 会失效，改名为 `list_sessions` 即恢复。
