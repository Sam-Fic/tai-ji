// src/execution/engine/client/reverse-router.ts
//
// 反向请求（帧④）路由器（EngineClient 的内部模块，从 engine-client.ts 拆出——
// max-lines 纪律 + 职责域独立）。
//
// 通道二分（impl-plan §2.2 / 设计 §3.3 帧④注释；原「10s 应答检查 → 引擎故障杀链」
// 的时间窗已删——分发异常经 sendResponse 链与进程退出链自然收口）：
//   - 快答数据范围（host/log / host/streamDelta /
//     host/childSpawned / host/childStateChanged）：分发 + 回 {ok:true}；
//   - 人机交互通道（host/askUser）：ack 两阶段——收即回 {ack:true}，
//     handler 结果异步补帧②；未注入 handler → {unsupported:true}；
//   - 未知 host/* 通道 → {unsupported:true}（引擎自行降级，不重试）。
//     [permission 通道退役 2026-09-13] 原 host/permission 分支已删（两引擎
//     permissionMode=native 零 emit、core 零注入）。

import {
  getLogger,
  REVERSE_CHANNEL_TIMEOUT_CLASS,
  type HostAskUserParams,
  type HostChildSpawnedParams,
  type HostChildStateChangedParams,
  type HostLogParams,
  type HostStreamDeltaParams,
  type UiRequest,
} from "@zhushanwen/subagent-engine-sdk";

import type { SpawnedChildrenMirror } from "./mirror.ts";
import type { RunRoute } from "./engine-client.ts";
import { getHostUiRequestEndpoint } from "../host/host-ui-endpoint.ts";
import { isDialogMethod } from "../../ui/ui-interaction-model.ts";
import { getLogger as getCoreLogger } from "../../../core/logger.ts";

const logger = getLogger("subagents");

/** host/log info 帧的宿主落点（core facade）：宿主壳（pi-host）桥 extension-logger 文件
 *  日志（TAIJI_AGENT_EXT_LOG=1 托管恒注入即落盘）。debug/warn/error 维持 SDK facade
 *  （缺省 console 出口分级不变）；info 不走 SDK facade——其缺省 console 出口无 INFO 文件
 *  落点，且 console.log 会污染 RPC 模式宿主的协议 stdout。 */
const hostLogInfoFacade = getCoreLogger("subagents");

/** 路由器依赖范围（EngineClient 注入；全部单向引用，无回环持有）。 */
export interface ReverseRouterDeps {
  engineId: string;
  /** run 作用域通知路由表（EngineClient 持有，EngineClient 生命周期内同一引用）。 */
  runRoutes: Map<string, RunRoute>;
  /** childSpawned/childStateChanged 的镜像落点。 */
  mirror: SpawnedChildrenMirror;
  /** 帧②应答出口。 */
  sendResponse: (id: string, result: unknown) => boolean;
  /** 客户端是否已停机（停机后不再写帧）。 */
  isDisposed: () => boolean;
}

/** 帧④入口（EngineClient.handleLine 委托）。 */
export function routeReverseRequest(deps: ReverseRouterDeps, frame: { id: string; method: string; params: unknown }): void {
  if (frame.method === "host/askUser") {
    // [D3 槽现读] host/askUser 应答端在**消费时**经 host-ui-endpoint 槽现读，不在
    // EngineClient 构造期固化：cli 引擎单例跨 reload 存活（D2b 幂等重注册），adoption
    // 只更新槽、不重建 EngineClient——构造期固化会把在途 run 的反向请求路由到旧 ctx
    // 的 handler（assertActive 抛错 → {cancelled:true} 静默取消）。
    handleInteractionRequest(deps, frame, getHostUiRequestEndpoint(), (params) => (params as HostAskUserParams).request as UiRequest);
    return;
  }
  const timeoutClass = (REVERSE_CHANNEL_TIMEOUT_CLASS as Record<string, string | undefined>)[frame.method];
  if (timeoutClass === "data-plane") {
    handleDataPlaneRequest(deps, frame);
    return;
  }
  deps.sendResponse(frame.id, { unsupported: true });
}

/**
 * 人机交互通道 ack 两阶段（R9-2）：只对 dialog 类请求（select/confirm/input/editor）
 * 先回 `{ack:true}`，handler 结果异步补帧②。**不计时**——已 ack 的等待属人机交互异步
 * 等待，不参与任何 in-flight 超时；handler 永不 resolve（用户不答）也不判引擎故障。
 * handler 抛错兜底 `{cancelled:true}`（dialog-queue 应答链同款语义）。
 *
 * fire-and-forget 类（notify/setStatus/setWidget/setTitle/set_editor_text 及未知
 * method）不走两阶段：只发一帧终局结果（handler 转发后回 `{ack:true}`）。它们子进程
 * output() 完即返回、不等响应，若也先发第一段 `{ack:true}`，其终局 UiResponse 正是
 * 同形的 `{ack:true}`，引擎侧 settleReverse 无法区分（两帧都当「第一段 ack」）——
 * host/askUser pending 永挂、引擎 L1 FIFO 队首永久阻塞，后续 dialog 请求（含
 * ask_user select）永不转发（2026-12 subagent ask_user 生产静默挂起根因）。
 */
function handleInteractionRequest<P>(
  deps: ReverseRouterDeps,
  frame: { id: string; method: string; params: unknown },
  handler: ((input: P) => Promise<unknown>) | undefined,
  extract: (params: unknown) => P,
): void {
  if (handler === undefined) {
    // 未注入应答端（生产曾静默：引擎收 unsupported 自行降级，宿主侧零留痕——
    // subagent ask_user 生产静默挂起排障的关键缺口之一）。warn 留痕 + 恢复指引。
    logger.warn(
      `[engine-client:${deps.engineId}] ${frame.method} no host handler bound, answering {unsupported:true} ` +
        `(frameId=${frame.id}); recovery: check that subagent-workflow session_start initSession ` +
        `injected the uiRequestHandler (setHostUiRequestEndpoint)`,
    );
    deps.sendResponse(frame.id, { unsupported: true });
    return;
  }
  let input: P;
  try {
    input = extract(frame.params);
  } catch {
    deps.sendResponse(frame.id, { cancelled: true });
    return;
  }
  const method = (input as { method?: unknown } | null)?.method;
  if (typeof method === "string" && isDialogMethod(method)) {
    deps.sendResponse(frame.id, { ack: true });
  }
  void (async () => {
    try {
      const result = await handler(input);
      if (!deps.isDisposed()) deps.sendResponse(frame.id, result);
    } catch (err) {
      logger.warn(
        `[engine-client:${deps.engineId}] ${frame.method} handler failed, answering cancelled: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      if (!deps.isDisposed()) deps.sendResponse(frame.id, { cancelled: true });
    }
  })();
}

/**
 * 快答数据范围（R9-2 二分）：分发 + 回 {ok:true}（无应答时间窗）。分发抛错不判
 * 引擎故障（宿主回调 bug 不该杀引擎），仍回 {ok:true} + warn 留痕。
 */
function handleDataPlaneRequest(deps: ReverseRouterDeps, frame: { id: string; method: string; params: unknown }): void {
  void Promise.resolve()
    .then(() => dispatchDataPlane(deps, frame.method, frame.params))
    .then(
      () => {
        deps.sendResponse(frame.id, { ok: true });
      },
      (err: unknown) => {
        logger.warn(
          `[engine-client:${deps.engineId}] ${frame.method} dispatch failed (answering ok, host-side bug): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        deps.sendResponse(frame.id, { ok: true });
      },
    );
}

/** 数据范围单通道分发器（params 形态自证——发帧前引擎侧自检，分发层只做强转）。 */
type DataPlaneHandler = (deps: ReverseRouterDeps, params: unknown) => Promise<void> | void;

/** method → 分发器表（表外 method = 无操作；路由面准入已由 REVERSE_CHANNEL_TIMEOUT_CLASS 收敛为 data-plane）。
 *  [H1 U6] 旧轮次相位反向通道已随 chat 域相位机退役删除（交棒改 run 应答驱动）。 */
const DATA_PLANE_HANDLERS: Record<string, DataPlaneHandler> = {
  "host/log": (deps, params) => dispatchLog(deps, params as HostLogParams),
  "host/streamDelta": (deps, params) => dispatchStreamDelta(deps, params as HostStreamDeltaParams),
  "host/childSpawned": (deps, params) => dispatchChildSpawned(deps, params as HostChildSpawnedParams),
  "host/childStateChanged": (deps, params) => dispatchChildStateChanged(deps, params as HostChildStateChangedParams),
};

async function dispatchDataPlane(deps: ReverseRouterDeps, method: string, params: unknown): Promise<void> {
  await DATA_PLANE_HANDLERS[method]?.(deps, params);
}

function dispatchLog(deps: ReverseRouterDeps, p: HostLogParams): void {
  if (p.level === "info") {
    // info 落 core facade（宿主壳桥 extension-logger 文件日志，EXT_LOG=1 托管恒注入
    // 即落盘）；debug/warn/error 维持 SDK facade（缺省 console 出口分级不变）。
    hostLogInfoFacade.info(`[engine:${p.component}] ${p.message}`, p.data);
    return;
  }
  logger[p.level](`[engine:${p.component}] ${p.message}`, p.data);
}

async function dispatchStreamDelta(deps: ReverseRouterDeps, p: HostStreamDeltaParams): Promise<void> {
  // [H1 U6] 关联键收敛为 runId 单键（subagentId 分路随 chat 续聊轮 interact 面退役——
  // 续聊轮经 resume run 复用 runId）。无注册路由 = 该轮宿主消费方未挂
  //（诊断形态）——静默丢弃（数据范围已 ack，引擎侧不重发；路由缺席非引擎故障）。
  await deps.runRoutes.get(p.runId)?.onStreamDelta?.(p.delta);
}

/**
 * [Batch A 兼容读] 旧引擎反向通道载荷键 recordId（新键 subagentId）；写侧只写新键。
 */
function subagentIdOfChildPayload(p: { subagentId?: unknown }): string {
  if (typeof p.subagentId === "string" && p.subagentId.length > 0) return p.subagentId;
  const legacy = (p as { recordId?: unknown }).recordId;
  return typeof legacy === "string" ? legacy : "";
}

function dispatchChildSpawned(deps: ReverseRouterDeps, p: HostChildSpawnedParams): void {
  deps.mirror.recordSpawned(p.pid, subagentIdOfChildPayload(p));
  // POSIX 运行时组探测（W10 / A3 前提②）：任务子进程应与引擎同组（收割 =
  // 引擎进程组级 kill(-enginePid)）。kill(-pid, 0) 成功 ⟺ 该 pid 自成进程组
  // （setsid/detached 后代）⟺ 不在引擎收割组内 → 告警留痕（不判 fail——
  // detached 后代是设计 §3.9 已接受代价）。Windows 无外部判据（无 kill(-pid,0)
  // 等价物），仅 SDK 层 spawnEngineChild 形态保证，真机验证挂 A3 手动门。
  if (process.platform !== "win32" && typeof p.pid === "number") {
    try {
      process.kill(-p.pid, 0);
      logger.warn(
        `[engine-client:${deps.engineId}] childSpawned pid ${p.pid} leads its own process group `
          + `(not in the engine harvest group — one-generation children + in-group descendants `
          + `only; engine-detached descendants are an accepted cost per design §3.9)`,
      );
    } catch (err) {
      // ESRCH = pid 非组长 = 在引擎组内（预期形态）；其余 errno 同按预期形态
      // debug 留痕（组探测异常排查时的最低可见性，不判 fail）。
      logger.debug(
        `[engine-client:${deps.engineId}] childSpawned pid ${p.pid} group probe settled ` +
          `(${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
}

function dispatchChildStateChanged(deps: ReverseRouterDeps, p: HostChildStateChangedParams): void {
  deps.mirror.recordStateChanged({
    pid: p.pid,
    subagentId: subagentIdOfChildPayload(p),
    state: p.state,
    killed: p.killed,
    exitCode: p.exitCode,
    signal: p.signal,
  });
}
