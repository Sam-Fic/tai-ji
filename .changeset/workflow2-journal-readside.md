---
'@zhushanwen/pi-session-reader': minor
---

workflow 读侧改 journal 直读：workflow 运行记录不再经旧 run-events/record 文件族解析，改读 workflow2 journal JSONL（seq 链校验，损坏 fail-visible），运行折叠 / 事件投影 / token 统计随新事件模型对齐。
