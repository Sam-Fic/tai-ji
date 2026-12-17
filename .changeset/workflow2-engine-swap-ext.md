---
'@zhushanwen/pi-subagent-workflow': major
---

workflow 域重写为 workflow2 引擎：旧 LauncherDeps 编排域 48 个文件删除（workflow-events / jsonl-run-store / tool-workflow / tool-workflow-script / orchestration worker-message-pump 等），对模型面收敛为三个工具 workflow_run / subagent_batch / workflow_control 加 `/workflows` 命令；运行状态持久化改 journal 直写（`<sessionId>/workflow/runs/<runId>.jsonl` 单写者 + seq 链），session 替换/恢复非破坏语义与引擎装配 reload 幂等由锚点测试锁定。
