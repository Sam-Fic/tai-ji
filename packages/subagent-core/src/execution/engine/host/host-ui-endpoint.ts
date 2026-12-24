// src/execution/engine/host/host-ui-endpoint.ts
//
// core 壳侧 host/askUser 应答端登记处（W6，R3 MF-A / impl-plan §2.6 末条）。
//
// 接线链路：引擎进程经协议帧④ host/askUser 反向请求 → EngineClient reverse-router
// （W2 已交付，ack 两阶段 R9-2 语义）→ 本登记处的 getter（**消费时现读**，D3——
// 非 EngineClient 构造期固化）→ SubagentService init/initSession.uiRequestHandler
// （[D4-④] 唯一注入入口，应答处理复用 ui-request-handler-factory / dialog-queue
// 应答链路；chat 域 UI 请求同样经本通道，关联键 = spawn 轮 runId）。
//
// 为什么是登记处 + 消费时现读而非构造期传参固化：① EngineClient 在 discovery
// portFactory 内构造（惰性，首次 getEngine），构造点拿不到 Service 实例——进程级
// endpoint 槽位把「handler 何时注册」（session_start）与「EngineClient 何时构造」
// （首次引擎使用，晚于 session_start）解耦；② [D3] cli 引擎单例跨 reload 存活
// （registry D2b 幂等重注册不 dispose），adoption 只更新本槽、不重建 EngineClient
// ——若构造期固化，在途 run 的 host/askUser 会路由到旧 ctx 的 handler（assertActive
// 抛错 → {cancelled:true} 静默取消）。globalThis[Symbol.for] 持有防 jiti 双路径
// 加载分裂（registry.ts 同款惯例）。

import type { UiRequestHandler } from "@zhushanwen/subagent-engine-sdk";
import { GLOBAL_SLOT_KEYS } from "../../../shared/global-slots.ts";

/** handler 缺失态（reverse-router 缺失分支的日志判据）：
 *  - headless = 显式清空（壳在 headless 下把 ui-request-handler-factory 的 undefined 传成
 *    null，设计内不注入 → 降级 {unsupported:true} 是预期形态）；
 *  - unregistered = 从未登记 / 复位（GUI 壳接线缺口，reverse-router 走 warn + 恢复指引）。 */
type HostUiEndpointAbsence = "headless" | "unregistered";

type EndpointSlot = {
  handler: UiRequestHandler | undefined;
  absence: HostUiEndpointAbsence;
  /** handler 缺失 warn 去重集（key = engineId）：per-engineId 一次；注入 handler 或复位时清空。 */
  missingWarned: Set<string>;
};

const ENDPOINT_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.hostUiRequestEndpoint);

function endpointSlot(): EndpointSlot {
  let slot = Reflect.get(globalThis, ENDPOINT_SLOT_KEY) as EndpointSlot | undefined;
  if (!slot) {
    slot = { handler: undefined, absence: "unregistered", missingWarned: new Set<string>() };
    Reflect.set(globalThis, ENDPOINT_SLOT_KEY, slot);
  }
  return slot;
}

/** 登记壳侧应答端（SubagentService 在 uiRequestHandler 三态写点同步调用：init / initSession / dispose）。
 *  absence 只在 handler === undefined 时生效（headless 显式清空 vs unregistered）；
 *  写入即重置缺失告警去重（下次缺失重新出声）。 */
export function setHostUiRequestEndpoint(
  handler: UiRequestHandler | undefined,
  absence: HostUiEndpointAbsence = "unregistered",
): void {
  const slot = endpointSlot();
  slot.handler = handler;
  slot.absence = handler === undefined ? absence : "unregistered";
  slot.missingWarned.clear();
}

/** 三态 handler 值（null / undefined / 值）→ 槽写点的唯一映射（构造期 init 与 initSession
 *  两处写点共用单源，防两处各自手写缺失态判定漂移）：
 *  - null = 显式清空 = headless（宿主设计内不注入 → debug，不 warn）；
 *  - undefined = 未接线 = unregistered（GUI 接线缺口 → warn + 恢复指引）；
 *  - 值 = 注入（absence 槽置 unregistered，handler 在场时无意义）。 */
export function syncHostUiRequestEndpoint(uiRequestHandler: UiRequestHandler | null | undefined): void {
  setHostUiRequestEndpoint(
    uiRequestHandler ?? undefined,
    uiRequestHandler === null ? "headless" : "unregistered",
  );
}

/** 读壳侧应答端（reverse-router host/askUser 消费时现读；undefined → 引擎收 {unsupported:true} 自行降级）。 */
export function getHostUiRequestEndpoint(): UiRequestHandler | undefined {
  return endpointSlot().handler;
}

/** 读 handler 缺失态（reverse-router 缺失分支区分 headless 设计内降级与 GUI 接线缺口）。 */
export function getHostUiRequestEndpointAbsence(): HostUiEndpointAbsence {
  return endpointSlot().absence;
}

/** 缺失告警去重（per engineId 一次）：返回 true = 本次应出声（首次），false = 已出过声。
 *  去重集住槽内：跨 dist 主/子入口 bundle 共享，且 setHostUiRequestEndpoint 写入即清。 */
export function markHostUiRequestEndpointMissingWarned(engineId: string): boolean {
  const slot = endpointSlot();
  if (slot.missingWarned.has(engineId)) return false;
  slot.missingWarned.add(engineId);
  return true;
}

/** 测试隔离：清空登记（含缺失态与告警去重集）。 */
export function _resetHostUiRequestEndpointForTest(): void {
  const slot = endpointSlot();
  slot.handler = undefined;
  slot.absence = "unregistered";
  slot.missingWarned.clear();
}
