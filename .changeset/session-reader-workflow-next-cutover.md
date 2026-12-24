---
"@zhushanwen/pi-session-reader": minor
---

workflow 读面切换 workflow-next：发现链改为 runs 目录运行日志直扫（`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/`），tool-handler 与 discovery 对齐新契约；旧 workflow2 注册条目读面退役（workflow2 引擎会话的 runs 目录不再被误读）。
