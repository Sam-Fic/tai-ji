// src/protocol/reverse-channels.ts
//
// 5 反向通道（引擎 → core，帧④，必须应答）载荷与超时二分。设计权威源：
// 设计 §3.3 方法集表 host/* 行 + impl-plan §2.1「反向通道集」与「反向请求超时二分」。
// 通道集合集为终态词表（ReverseChannel ⟷ REVERSE_CHANNELS 双向锁见协议宪法）；历史
// 通道删除的分类学（C 型死成员等）与出处 = docs/adr/decisions.md ADR-0071，本头注
// 只载终态不载逐次删改史。
//
// 演进政策（通道域）：新增反向通道 = additive 面不 bump 版本，但须过新增门槛——
// 消费方 + 降级路径（旧宿主回 {unsupported:true}，引擎自身降级）+ 能力位绑定三件齐，
// 无消费方不进协议（占位先行即违宪，判据 6/7 把关）；A 型同形改名默认 additive 双读，
// B 型机制替换同批合法（对端同仓 + ADR 登记），major 与 minor 协商触发条件见
// ADR-0071。判据（字段/载体归属）全文 = engine-protocol.ts 头注；新通道按关联键总纲
// 选键——subagentId = 子代理镜像键（childSpawned/childStateChanged）、runId = 渲染与
// 事件路由键（streamDelta/askUser）、host/log 无关联键；通道注释点名消费方。
//
// 应答约定：数据范围类回 {ok:true}；host/askUser 走 ack 分岔——仅 dialog 类请求
// （select/confirm/input/editor，判据单源 = ui-types.ts 的 isDialogMethod）走 ack 两阶段：
// 先回 {ack:true}，结果异步到达（R9-2：已 ack 的等待不计入任何 in-flight 超时；ADR-0047
// 静默 ≠ 卡死）；fire-and-forget 类（notify/setStatus/setWidget/setTitle/set_editor_text 及
// 未知 method）只回一帧终局结果，其终局 UiResponse 本即 {ack:true}（若也先发第一段 ack，
// 两帧同形不可区分——引擎 pending 永挂 / L1 队首阻塞 2026-12 subagent ask_user 事故）；
// pi 侧交互模型判据的实装锚点见 ui-types.ts 头注。该 ack 分岔属 B 型机制替换，不保旧引擎
// 兼容，登记 ADR-0222（docs/adr/decisions.md）。
// 未实现或宿主未知的通道回 {unsupported:true}——宽容语义③（条文权威 = ADR-0071）：
// 宿主遇未知 host/* 通道（新引擎发旧宿主未实现的通道）一律回 {unsupported:true}，
// 由 askUser 语境泛化到全通道；发送方引擎按自身降级路径走，不重试。

import type { ReverseRequestTimeoutClass } from "./engine-protocol.ts";
import type { LogLevel } from "../logger.ts";
import type { UiRequest, UiResponse } from "../ui-types.ts";

/**
 * 反向通道名联合（恰好 5 个；REVERSE_CHANNELS 常量数组与之同源互证）。
 */
export type ReverseChannel =
  | "host/log"
  | "host/askUser"
  | "host/streamDelta"
  | "host/childSpawned"
  | "host/childStateChanged"
  | "host/openHostBridge"
  | "host/bridgeReady";

/**
 * 通道名全集（运行时顺序化枚举；与 ReverseChannel 的同源关系由测试断言）。
 */
export const REVERSE_CHANNELS = [
  "host/log",
  "host/askUser",
  "host/streamDelta",
  "host/childSpawned",
  "host/childStateChanged",
  "host/openHostBridge",
  "host/bridgeReady",
] as const satisfies readonly ReverseChannel[];

/**
 * 通道二分归属（数据范围 / 人机交互）。实现归 W2 EngineClient（路由准入表——
 * 数据范围走分发器表，interaction 走 ack 分岔：dialog 类两阶段 ack / fire-and-forget
 * 类单帧终局；原「超时二分」的时间语义已删，类型名保留 = 协议词表兼容）。
 */
export const REVERSE_CHANNEL_TIMEOUT_CLASS: Record<ReverseChannel, ReverseRequestTimeoutClass> = {
  "host/log": "data-plane",
  "host/streamDelta": "data-plane",
  "host/childSpawned": "data-plane",
  "host/childStateChanged": "data-plane",
  "host/askUser": "interaction",
  "host/openHostBridge": "data-plane",
  "host/bridgeReady": "data-plane",
};

// ============================================================
// 通道载荷（params）
// ============================================================

/** host/log：引擎日志落宿主日志（对齐 core HostServices.log 调用范围）。 */
export interface HostLogParams {
  /** 日志级别（类型 SSOT = ../logger.ts 的 LogLevel）。 */
  level: LogLevel;
  component: string;
  message: string;
  data?: unknown;
}

/** host/askUser：UI 请求经反向通道送达宿主（core 壳侧 uiRequestHandler 应答）。 */
export interface HostAskUserParams {
  runId: string;
  /** Pi extension_ui_request 平铺形态（类型 SSOT = SDK ui-types.ts，core 反向 re-export）。 */
  request: UiRequest;
}

/** host/askUser 的最终结果（dialog 类 = ack 两阶段第二阶段异步帧②的 result；
 *  fire-and-forget 类 = 唯一一帧终局结果）。 */
export type HostAskUserResult = UiResponse;

/**
 * host/streamDelta：UI 实时通道（双通道之一；与 event 通知并行的渲染加速面）。
 *
 * 关联键恒为 runId（runId 由 core 在 run 帧分配）；[H1] chat 续聊轮经 resume run
 * 复用 runId 关联（原 subagentId 关联键随 interact 面退役删除）。
 */
export interface HostStreamDeltaParams {
  runId: string;
  delta: string;
}

/**
 * host/childSpawned：引擎内一次性子进程 pid 上报。
 * 用途 = isResumable 镜像谓词 + 诊断留痕；**不供杀链/收割**（v6 已删按 pid 补杀，
 * 收割只靠进程组）；常驻进程不报（归 dispose）。
 */
export interface HostChildSpawnedParams {
  pid: number;
  subagentId: string;
}

/**
 * host/childStateChanged：childSpawned 的状态侧（core 侧镜像数据源，
 * hasLiveProcessHandle/isResumable 同步读镜像，不跨进程查询）。
 * **killed 必含**（判据 `child !== undefined && !child.killed`）——类型层 required。
 */
export interface HostChildStateChangedParams {
  pid: number;
  subagentId: string;
  state: "running" | "exited";
  /** 必含：true = 已被杀/已终止（镜像置死判据）。 */
  killed: boolean;
  exitCode?: number;
  signal?: string;
}

/**
 * host/openHostBridge：孙 pi 独立 bootstrap 签发（engine → 主 pi；主 pi 经自身
 * Host Bridge 调 `host.issue_child_bootstrap`）。应答 = HostOpenHostBridgeResult，
 * 宿主不支持时回 `{unsupported:true}`（引擎走 legacy 降级，不重试）。
 */
export interface HostOpenHostBridgeParams {
  /** run 关联键（孙 Session 身份回填用） */
  runId: string;
  subagentId: string;
  rootSessionId?: string;
  callerSessionId?: string;
  childPid?: number;
}

export interface HostOpenHostBridgeResult {
  address: string;
  runtimeEpoch: string;
  processInstanceId: string;
  ticket: string;
  rootSessionId: string;
  subagentId: string;
  runId: string;
  depth: number;
}

/**
 * host/bridgeReady：孙 pi READY 长等待（engine → 主 pi）。宿主收到孙进程有效
 * hello 后结算 `{ready:true}`；READY 前断连/被撤销回 error（明确失败）。
 * 不设超时（ADR-0190）。
 */
export interface HostBridgeReadyParams {
  processInstanceId: string;
}

export interface HostBridgeReadyResult {
  ready: true;
}
