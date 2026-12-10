---
'@zhushanwen/subagent-core': major
'@zhushanwen/pi-subagent-workflow': minor
'@zhushanwen/pi-subagent-cli': minor
'@zhushanwen/pi-delivery-port': minor
---

投递语义统一（v13.1）：subagent-core 结果重建单点 rebuildResult + record 事件 status 投影一致性 + ExecutionRecord 聚合拆解（record-round-* 事件改名 record-execution-*，读侧兼容旧名）；subagent-workflow 新增 message_manage 撤回/编辑工具面（pending/landed 两层，显式忙拒语义）；pi-subagent-cli 输出重建规则与 core 单点对齐（镜像注释）。投递端口（delivery-port 禁改豁免适配）扩 loadAll/markOk 两方法供重放与送达凭据落盘。行为面由 tree-plant 交付流程全量门禁覆盖（41 条机器变异锚 + 真机 case）。

**subagent-core breaking（外部消费方迁移）**：
- 删 `isResumable` 值导出（无兼容别名）：「可续聊」不再是指针谓词——续聊准入改读 record `status` + 存活判据（hasLiveProcessHandle），语义见 lifecycle-predicates D1c 退役注。
- `ExecutionRecord` 类型改名 `RecordExecutionState`（无兼容别名）：外部消费方 import 同步改名，字段结构不变。
- type 最终由 merge 阶段人工确认，此处先按 breaking 事实标 major。
