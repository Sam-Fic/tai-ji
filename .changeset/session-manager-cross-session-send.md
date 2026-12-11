---
'@zhushanwen/extension-protocol': minor
'@zhushanwen/pi-rpc': minor
'@zhushanwen/pi-host-internals': minor
---

跨会话 agent 文本改走 pi custom_message：新增 session-manager-cross-send 契约（customType + details 来源 schema + assertCrossSessionSendDetails），extension-protocol 导出 SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE；pi-rpc 新增内部命令帧构造 buildInternalCustomMessageParams（对接 host-internals 的 `__taiji_cross_session_send__` 命令，桥接 pi RPC 命令面缺失的 custom message 能力）。
