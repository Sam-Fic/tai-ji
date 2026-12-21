---
"@zhushanwen/pi-subagent-workflow": major
---

跟随子代理协议术语统一（journal→run log、rootSessionId→mainSessionId），breaking：旧导出移除、不保留别名。

导出改名：
- `JournalReporter`→`LogReporter`、`JournalReporterOpts`→`LogReporterOpts`、`createJournalReporter`→`createLogReporter`
- `JournalViewBuffer`→`RunLogViewBuffer`、`BufferedJournalEvent`→`BufferedRunLogEvent`、`Workflow2JournalSubscriber`→`Workflow2RunLogSubscriber`、`subscribeWorkflow2JournalEvents`→`subscribeWorkflow2RunLogEvents`
- `resolveRootSessionId`→`resolveMainSessionId`、`requireRootSessionId`→`requireMainSessionId`、`bindRootSessionId`→`bindMainSessionId`、`unbindRootSessionId`→`unbindMainSessionId`
