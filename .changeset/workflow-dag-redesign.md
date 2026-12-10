---
"@zhushanwen/subagent-core": minor
"@zhushanwen/pi-subagent-workflow": minor
---

workflow DAG 可视化事实化重设计（ADR-0213）。公共导出面新增：WorkflowDagFindingSummary / WorkflowDagPhaseCertainty 两个类型导出；parseWorkflowDag 语义扩展（phaseCertainty sound-or-multi 四态、unsupported 错误臂、新节点 kind）。引擎侧：worker 原生链式签名 agent(name, persona).ask()（PRE 模块级 registerAskSchemas 注册表 + __invalidAsk 契约）、帧名过滤适配 Bun blob: 形态、batch/fan-out 内核反转为纯数据（buildMemberCalls/settleMembers）；方言分析单源 = 包内 analyzeWorkflowScript（lintScript / parseWorkflowDag 消费，不在公共导出面；lintScript 为基线已有导出）。pi-subagent-workflow 扩展的工具面随引擎签名与方言门禁同步（generate/run 拒绝越方言脚本）。
