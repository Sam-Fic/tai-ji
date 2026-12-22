/**
 * workflow-next 域内部 barrel（extension 侧）——聚合 assembly / ports / lifecycle /
 * model-params 的对外导出（G5-2 工具/命令/托盘与 B6 runtime 接线的唯一消费面）。
 *
 * 与 core barrel（@zhushanwen/subagent-core/workflow，领域契约面）不混淆：本文件只
 * re-export 宿主适配产物，领域类型/引擎契约从 core 子入口 import。effect 注册表
 * （effect-registry.ts）刻意不在此导出——G4-2a 消费面（tests / assembly）已直接 import
 * 该文件，收口归属批次级裁决。
 */

export {
  assembleWorkflowNext,
  bindWorkflowNextFactory,
  setHostHooks,
  type WorkflowNextAssemblyDeps,
} from "./assembly.ts";

export {
  _resetWorkflowNextAssemblyForTest,
  getWorkflowNextAssembly,
  getWorkflowNextService,
  processSlot,
  requireMainSessionId,
  unbindMainSessionId,
  type WorkflowNextAssembly,
  type WorkflowNextHostHooks,
  type WorkflowNextProcessSlot,
} from "./assembly-slot.ts";

export {
  createWorkflowNextPorts,
  toDispatchResult,
} from "./ports.ts";

export {
  hasWorkflowNextLiveWriter,
  listNextRunIds,
  setupWorkflowNextLifecycle,
  type WorkflowNextLifecycleDeps,
} from "./lifecycle.ts";

export { resolveWorkflowModelParams, type WorkflowModelParams } from "./model-params.ts";
