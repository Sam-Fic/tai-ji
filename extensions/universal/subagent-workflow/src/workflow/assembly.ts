/**
 * workflow-next 域装配（B5 G5-1）。
 *
 * assembleWorkflowNext(deps)：组装 WorkflowEngine（幂等经进程槽）——九端口（ports.ts）
 * + effect 注册表（G4-2a 内置实现）+ 注入缝（dataDir / ownerProbes / createWorker /
 * publishEvent，测试与 G5-3 推送接线的同一入口）。槽内已有引擎时直接复用（reload 保活：
 * 在途 run 保持可控，不 new 第二个实例——装配槽纪律见 assembly-slot.ts）。
 *
 * bindWorkflowNextFactory(pi)：factory 期绑定 pi 句柄（src/index.ts 组合根唯一调用点；
 * G5-2 开关分支接入）。reload 后 session_start 重绑 mainSessionId。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { getLogger } from "@zhushanwen/pi-extension-logger";
import { configureCore } from "@zhushanwen/subagent-core";
import type { OwnerProbes, RunEventPublisherInput, WorkflowEngineOptions } from "@zhushanwen/subagent-core/workflow";
import { WorkflowEngine, type WorkflowEffectRegistry } from "@zhushanwen/subagent-core/workflow";

import { createPiHostServices } from "../host/pi-host.ts";
import { processSlot, setWorkflowNextHostHooks, type WorkflowNextHostHooks } from "./assembly-slot.ts";
import { createBuiltinEffectRegistry } from "./effect-registry.ts";
import { createWorkflowNextPorts } from "./ports.ts";
import { publishWorkflowNextEvent } from "./event-publisher.ts";

const logger = getLogger("workflow-next");

/** 装配依赖（全部可选；生产缺省 = 内置 effect 注册表 + 宿主事件诊断日志）。 */
export interface WorkflowNextAssemblyDeps { // oe-exempt:20261221:framework:域装配依赖注入契约（引擎注入缝先立，宿主/测试双实现）
  /** 数据根（缺省走 session 存储树解析链——C-proc-26 单通道）。 */
  dataDir?: string;
  /** owner 活性探针（测试注入 fake；生产走 file-lock 事实）。 */
  ownerProbes?: OwnerProbes;
  /** worker 工厂（测试注入 fake driver 用；生产走 WorkflowWorkerHost 缺省构造）。 */
  createWorker?: WorkflowEngineOptions["createWorker"];
  /**
   * 运行事件发布回调（RunRepository 事件提交点调用）。缺省 = 结构化诊断日志；G5-3
   * ingestion 挂线时注入真通道（marker 通道契约扩展归 G5-3/共享协议面，帧形状
   * {sessionId, runId, seq, event}）。推送是性能提示（ADR-0097）：丢失由消费方按
   * seq 缺口从 run log 补读收敛，本回调故障不反噬落盘主链。
   */
  publishEvent?: (input: RunEventPublisherInput) => void;
  /** effect 注册表（缺省 = 内置 5 handler；测试注入 fake registry 用）。 */
  effectRegistry?: WorkflowEffectRegistry;
}

/**
 * 缺省 publishEvent：接 SUBAGENT_LOG_MARKER 推送通道（B5 收口接线；ctx 由 lifecycle
 * session_start attach，非 rpc 模式 / 未 attach 时 publisher 内部 debug 留痕丢弃）。
 * 推送是提示（ADR-0097）：run log 是恢复源，丢失由消费方 seq 缺口冷读补读收敛。
 */
function defaultPublishEvent(input: RunEventPublisherInput): void {
  publishWorkflowNextEvent(input);
}

/**
 * 组装 workflow-next 引擎（幂等经进程槽；factory 期调用）。
 *
 * HostServices 宿主装配与 workflow2 同款单点：域独立装载形态不经组合根入口时
 * （独立 pi 加载 / 测试），缺 configureCore 会让孙进程扩展白名单等宿主端口落空。
 * configureCore 覆盖式写入，reload/factory 重跑语义不变。
 */
export function assembleWorkflowNext(deps: WorkflowNextAssemblyDeps = {}): WorkflowEngine {
  configureCore(createPiHostServices());
  const slot = processSlot();
  if (slot.assembly !== undefined) {
    logger.debug("[workflow-next] factory rerun: reusing the in-process engine (in-flight runs stay controllable)");
    return slot.assembly.engine;
  }
  const ports = createWorkflowNextPorts({
    effectRegistry: deps.effectRegistry ?? createBuiltinEffectRegistry(),
  });
  const publish = deps.publishEvent ?? defaultPublishEvent;
  const engine = new WorkflowEngine({
    ports,
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    ...(deps.ownerProbes !== undefined ? { ownerProbes: deps.ownerProbes } : {}),
    ...(deps.createWorker !== undefined ? { createWorker: deps.createWorker } : {}),
    // [B11 托盘边沿束同族] 事件发布故障隔离（不反噬落盘主链）+ 边沿推进本世代表面
    //（经槽取当前世代 hooks——G5-2 托盘接线后生效；未接线时为 no-op）。
    publishEvent: (input) => {
      try {
        publish(input);
      } catch (err) {
        logger.warn("[workflow-next] event publish failed (isolated; run log unaffected)", {
          runId: input.runId,
          seq: input.event.seq,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      slot.hooks?.scheduleTrayPush();
    },
  });
  slot.assembly = { engine, mainSessionId: undefined };
  // [B11 托盘边沿束] 端口边沿 → 表面重推（推进入口经槽取当前世代，见 assembly-slot
  // WorkflowNextHostHooks 注释）。包装不改变端口语义，只附加调度；hooks 未接线时 no-op。
  const originalDispatch = ports.dispatchAgent.bind(ports);
  ports.dispatchAgent = async (input) => {
    try {
      return await originalDispatch(input);
    } finally {
      slot.hooks?.scheduleTrayPush();
    }
  };
  const originalRegister = ports.registerPending.bind(ports);
  ports.registerPending = (input) => {
    slot.hooks?.scheduleTrayPush();
    originalRegister(input);
  };
  const originalUnregister = ports.unregisterPending.bind(ports);
  ports.unregisterPending = (id, reason) => {
    slot.hooks?.scheduleTrayPush();
    originalUnregister(id, reason);
  };
  const originalDeliver = ports.deliverSettlement.bind(ports);
  ports.deliverSettlement = (input) => {
    slot.hooks?.scheduleTrayPush();
    return originalDeliver(input);
  };
  return engine;
}

/** 本世代宿主钩子登记（factory 期由生命周期装配调用；reload 后由新世代覆盖）。 */
export function setHostHooks(hooks: WorkflowNextHostHooks): void {
  setWorkflowNextHostHooks(hooks);
}

/** factory 期绑定 pi 句柄与装配（index.ts / G5-2 开关分支唯一调用点）。 */
export function bindWorkflowNextFactory(pi: ExtensionAPI, engine: WorkflowEngine): void {
  const slot = processSlot();
  slot.pi = pi;
  // reload 后 session_start 会重绑；清空期间工具/命令 fail-fast（workflow2 同款语义）。
  if (slot.assembly !== undefined && slot.assembly.engine === engine) {
    slot.assembly.mainSessionId = undefined;
  }
}
