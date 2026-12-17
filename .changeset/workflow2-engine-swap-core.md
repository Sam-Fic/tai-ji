---
'@zhushanwen/subagent-core': major
---

workflow 编排域换代（workflow2 引擎）：barrel 删除旧编排域全部导出（runWorkflow / abortRun / resumeRun / Budget / Trace / AgentCall / WorkflowRun / DoneReason / parseWorkflowDag / lintScript / WorkerHostImpl / generateWorkflowScript / ALL_RUN_OUTCOMES 等约 60 个符号），旧 LauncherDeps 编排世界退役；新增 `./workflow2` 语义子入口（引擎装配 / journal 存储 / 骨架解析 / 沙箱静态检查 / 领域类型），barrel 新增 collapseToSingleLine。proper-lockfile 依赖移除——跨进程锁改零依赖 src/shared/file-lock.ts 目录锁协议（属主 pid+starttime CAS 接管）。
