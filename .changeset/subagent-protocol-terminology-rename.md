---
"@zhushanwen/extension-protocol": minor
"@zhushanwen/subagent-core": minor
"@zhushanwen/subagent-engine-sdk": minor
"@zhushanwen/zcode-subagent-cli": minor
"@zhushanwen/pi-subagent-cli": minor
---

子代理协议术语统一：record→subagent、journal→run log、rootSessionId→mainSessionId 等导出与 wire 契约字段同步改名（引擎身份 env 键、落盘 entry、错误载荷随之），协议新增 fresh run 预生成 sessionFile 字段并移除 host/handleReady 反向通道（sessionRef 改经 run 应答回传）；zcode 引擎新增旧 wire 键兼容读、退役引擎事件流水（会话读取降级 outcome-only）并把 session-db 迁至独立子目录，pi 引擎退役 read 回退链。
