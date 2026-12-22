// src/execution/lifecycle/lifecycle-predicates.ts
//
// 执行状态派生谓词。
//
// [U2 两态迁移] 永久会话模型状态机 = running | idle（终态概念删除）。活进程判据读
// core 侧 spawnedChildren 状态镜像（engine/host/spawned-children.ts，活进程句柄是否
// 存在），不新增状态记录。
//
// [D1c isResumable 退役] 「可续聊」曾实现为派生谓词（旧判据「running 且无活进程」，
// U5/D4 后收窄为 status === 'idle'）。两态收敛后它恒等于 `status === 'idle'`，唯一
// 非冗余消费点 subagent-lifecycle.closeSubagent 的死分支（running 门内判 idle 恒假，
// 导致「running 但无在途回合」落进 closeAfterRound 挂起、归档无限期推迟）——分支判据
// 改直读在途回合，谓词随之删除；notify-host 的同名子句被前置 `status !== 'idle'` 短路
// 吸收，一并删除（行为不变）。续聊准入直读 status，不再经派生层。

// [W6 拆依赖] 活进程句柄读点改经 core 侧 spawnedChildren 状态镜像公共部分
// （engine/host/spawned-children.ts），不再深路径 import inproc pi 引擎目录 内部——
// 行为不变（镜像 ∪ inproc 权威 map 并读，见该文件头注释的过渡桥语义）。
import { hasLiveProcessHandleCore } from "../engine/host/spawned-children.ts";

/**
 * 活进程句柄是否存在（回合在途的旁证谓词；在途回合的权威判据 = Continuation activeRunId）。
 *
 * [W6] 改读 core 侧状态镜像（engine/host/spawned-children.ts 的 hasLiveProcessHandleCore：
 * 镜像项存在且未 killed = 有活进程句柄；迁移期内建 pi 的 inproc 权威 map 并读兜底）。
 * 回合末进程随 agent_settled 回收 / 被 kill 后镜像项置死或移除 = 无活进程
 * （等待续聊态 / 跨重启重建同理）。
 */
export function hasLiveProcessHandle(subagentId: string): boolean {
  return hasLiveProcessHandleCore(subagentId);
}
