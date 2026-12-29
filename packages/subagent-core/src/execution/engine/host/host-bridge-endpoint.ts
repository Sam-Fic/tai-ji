// src/execution/engine/host/host-bridge-endpoint.ts
//
// core 壳侧 Host Bridge 孙 bootstrap 应答端登记处（Host Bridge 全量迁移 §8）。
//
// 接线链路：引擎进程（pi-subagent-cli）经协议帧④ host/openHostBridge /
// host/bridgeReady 反向请求 → EngineClient reverse-router → 本登记处 getter
// （消费时现读）→ 壳（subagent-workflow session_start）注入的 handler → 主 pi 的
// Host Bridge 通道（host.issue_child_bootstrap / awaitChildBridgeReady）。
//
// 缺失语义：未登记 / standalone 无通道 → reverse-router 回 {unsupported:true}，
// 引擎走 legacy 降级（不重试）。与 host-ui-endpoint 同用 globalThis 槽防 jiti
// 双路径加载分裂。

import type {
  HostBridgeReadyParams,
  HostBridgeReadyResult,
  HostOpenHostBridgeParams,
  HostOpenHostBridgeResult,
} from "@zhushanwen/subagent-engine-sdk";
import { GLOBAL_SLOT_KEYS } from "../../../shared/global-slots.ts";

export type HostBridgeEndpoint = {
  openChildBridge(
    params: HostOpenHostBridgeParams,
  ): Promise<HostOpenHostBridgeResult | { unsupported: true }>;
  awaitChildReady(
    params: HostBridgeReadyParams,
  ): Promise<HostBridgeReadyResult | { unsupported: true }>;
};

const ENDPOINT_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.hostBridgeEndpoint);

export function setHostBridgeEndpoint(endpoint: HostBridgeEndpoint | undefined): void {
  Reflect.set(globalThis, ENDPOINT_SLOT_KEY, endpoint);
}

export function getHostBridgeEndpoint(): HostBridgeEndpoint | undefined {
  const value: unknown = Reflect.get(globalThis, ENDPOINT_SLOT_KEY);
  return typeof value === "object" && value !== null ? (value as HostBridgeEndpoint) : undefined;
}
