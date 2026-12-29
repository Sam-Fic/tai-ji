// src/host-bridge-bootstrap.ts
//
// 孙 pi 独立 Host Bridge bootstrap（Host Bridge 全量迁移 §8）。
//
// 时序：host/openHostBridge（引擎 → 主 pi，主 pi 经自身 Host Bridge 调
// host.issue_child_bootstrap）→ 校验孙进程 get_commands 含 bootstrap 内部命令（未注册
// fail-fast，绝不把 slash 文本发给 LLM）→ stdin 写 bootstrap 内部命令（独立票据）→
// host/bridgeReady 长等待（runtime 收到孙进程有效 hello 后结算，无墙钟超时）。
// 宿主回 {unsupported:true}（旧宿主 / standalone）→ legacy 降级（不重试）；required
// 模式下未 READY 不发任务 prompt（由调用方按 ok:false 直接失败）。

import type { ChildProcess } from "node:child_process";
import {
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  encodeBootstrapArg,
  type BridgeBootstrapPayload,
} from "@zhushanwen/extension-protocol/host-bridge";

import { sendGetCommandsCommand, sendHostBridgeBootstrapCommand } from "./stdin-writer.ts";

export type ChildBridgeBootstrapCallbacks = {
  openHostBridge?: (params: {
    subagentId: string;
    runId: string;
    rootSessionId?: string;
    callerSessionId?: string;
    childPid?: number;
  }) => Promise<unknown>;
  bridgeReady?: (params: { processInstanceId: string }) => Promise<unknown>;
};

type ChildGrant = {
  address: string;
  runtimeEpoch: string;
  processInstanceId: string;
  ticket: string;
  rootSessionId: string;
  subagentId: string;
  runId: string;
  depth: number;
};

export type ChildBootstrapResult =
  | { ok: true; bridged: boolean }
  | { ok: false; reason: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isUnsupported(v: unknown): boolean {
  return isRecord(v) && v.unsupported === true;
}

function isGrant(v: unknown): v is ChildGrant {
  if (!isRecord(v)) return false;
  return (
    typeof v.address === "string" &&
    typeof v.runtimeEpoch === "string" &&
    typeof v.processInstanceId === "string" &&
    typeof v.ticket === "string" &&
    typeof v.rootSessionId === "string" &&
    typeof v.subagentId === "string" &&
    typeof v.runId === "string" &&
    typeof v.depth === "number"
  );
}

/** 读 get_commands 应答中的命令名集合；畸形返回 undefined（调用方 fail-fast）。 */
function commandNamesOf(data: unknown): string[] | undefined {
  if (!isRecord(data)) return undefined;
  const commands = data.commands;
  if (!Array.isArray(commands)) return undefined;
  const names: string[] = [];
  for (const c of commands) {
    if (isRecord(c) && typeof c.name === "string") names.push(c.name);
  }
  return names;
}

function verifyBootstrapCommand(
  child: ChildProcess,
  addResponseListener: (id: string, resolver: (data: unknown) => void) => void,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      child.removeListener("exit", onExit);
      resolve(ok);
    };
    const onExit = (): void => settle(false);
    child.once("exit", onExit);
    try {
      const id = sendGetCommandsCommand(child);
      addResponseListener(id, (data) => {
        const names = commandNamesOf(data);
        settle(names !== undefined && names.includes(HOST_BRIDGE_BOOTSTRAP_COMMAND));
      });
    } catch {
      settle(false);
    }
  });
}

export async function bootstrapChildHostBridge(args: {
  child: ChildProcess;
  subagentId: string;
  runId: string;
  childPid: number;
  callbacks: ChildBridgeBootstrapCallbacks;
  addResponseListener: (id: string, resolver: (data: unknown) => void) => void;
  required: boolean;
}): Promise<ChildBootstrapResult> {
  const { callbacks, required } = args;
  if (callbacks.openHostBridge === undefined || callbacks.bridgeReady === undefined) {
    return required
      ? { ok: false, reason: "host bridge unavailable: host does not expose child bootstrap" }
      : { ok: true, bridged: false };
  }
  let grantRaw: unknown;
  try {
    grantRaw = await callbacks.openHostBridge({
      subagentId: args.subagentId,
      runId: args.runId,
      childPid: args.childPid,
    });
  } catch (err) {
    return {
      ok: false,
      reason: `host/openHostBridge failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (isUnsupported(grantRaw)) {
    return required
      ? { ok: false, reason: "host bridge unsupported by host (legacy host)" }
      : { ok: true, bridged: false };
  }
  if (!isGrant(grantRaw)) {
    return { ok: false, reason: "host/openHostBridge returned a malformed grant" };
  }
  const grant = grantRaw;
  const verified = await verifyBootstrapCommand(args.child, args.addResponseListener);
  if (!verified) {
    return { ok: false, reason: "child pi does not expose the host bridge bootstrap command" };
  }
  const payload: BridgeBootstrapPayload = {
    address: grant.address,
    runtimeEpoch: grant.runtimeEpoch,
    processInstanceId: grant.processInstanceId,
    ticket: grant.ticket,
    kind: "subagent",
    rootSessionId: grant.rootSessionId,
    subagentId: grant.subagentId,
    runId: grant.runId,
    depth: grant.depth,
  };
  try {
    sendHostBridgeBootstrapCommand(
      args.child,
      `/${HOST_BRIDGE_BOOTSTRAP_COMMAND} ${encodeBootstrapArg(payload)}`,
    );
  } catch (err) {
    return {
      ok: false,
      reason: `child bootstrap write failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // MF-4②：等待与子进程 exit 竞态结算（事件驱动，无 timer）——子进程未连 socket 即死
  // 时 runtime 无从发 child.ready_failed，等待永挂；exit 事实在引擎进程侧，race 结算。
  let onExitOnce!: (code: number | null, signal: NodeJS.Signals | null) => void;
  const exitOnce = new Promise<never>((_, reject) => {
    onExitOnce = (code, signal) => {
      reject(new Error(`child exited before bridge ready (code=${String(code)}, signal=${String(signal)})`));
    };
    args.child.once("exit", onExitOnce);
  });
  const detachExitWatcher = (): void => {
    args.child.removeListener("exit", onExitOnce);
  };
  try {
    await Promise.race([
      callbacks.bridgeReady({ processInstanceId: grant.processInstanceId }),
      exitOnce,
    ]);
  } catch (err) {
    detachExitWatcher();
    return {
      ok: false,
      reason: `child bridge not ready: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  detachExitWatcher();
  return { ok: true, bridged: true };
}
