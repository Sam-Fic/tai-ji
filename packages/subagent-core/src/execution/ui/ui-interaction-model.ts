// src/execution/ui/ui-interaction-model.ts
//
// dialog / fire-and-forget method 分类的 re-export shim：实现体单源
// @zhushanwen/subagent-engine-sdk ui-types.ts（与 UiMethod 同地；引擎侧
// pi-subagent-cli 的 L1 队列与 host/askUser 两阶段登记同样消费该判据，判据不能
// 在 core/引擎两侧各留副本——两侧不一致会让 {ack:true}「两阶段第一段 ack」与
// fire-and-forget 终局应答 {ack:true} 同形碰撞）。core 内消费方（dialog-queue /
// ui-request-handler-factory / reverse-router）import 路径保持不变。
//
// dialog（占输入焦点，等响应，需透传 + 排队 + 两阶段 ack）：
//   select / confirm / input / editor → true
// fire-and-forget（纯展示/写入，子进程不等响应；单应答 {ack:true}）：
//   notify / setStatus / setWidget / setTitle / set_editor_text / 未知 method → false

export { DIALOG_METHODS, isDialogMethod } from "@zhushanwen/subagent-engine-sdk";
