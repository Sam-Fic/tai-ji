// src/execution/pi/process/spawned-children.ts
//
// core 侧 spawnedChildren 状态镜像（W6 建立；[W3 chat 域收尾] 去除 inproc 过渡桥，
// 纯镜像形态——设计 §3.8 D2 归属裁定的终态：spawnedChildren Map + 子进程收割的
// 持有方 = 引擎进程，core 只持状态派生视图）。
//
// 本文件是 core 侧的公共消费方：
//   - subagent-service / subprocess-agent-runner 的注册与镜像记账调用改经本模块，
//     不深路径引入引擎内部（R3 S-C / R1 MF-5 改线落点）；
//   - lifecycle-predicates（hasLiveProcessHandle / isResumable）读本模块读点。
//
// [W3] 数据源两路（协议化形态）：① cli 引擎经 host/childSpawned / childStateChanged
// 反向通道上报（client/mirror.ts 落本镜像——失效语义同构）；② 历史调用点
// （cancel/close/idle timer/watchdog 的 killRecordChildWithEscalation）写镜像置死位。
// 置死位同时发子进程退出通知（child-exit-notifier 的 notifyChildProcessExited）——这是
// 「子进程已死 → 取消其挂起 dialog」的事件通道根因点：镜像写死位与通知同地发生，
// dialog 队列不靠事后镜像对账兼容（对账点降为未登记队列等漏网情形的安全网）。
// 实际进程终止**不经本模块**——子进程活在引擎进程内，终止经协议 interact
// cancel/close / run 域 cancel 帧承载（宿主侧杀链 = EngineClient killAll 进程组收割，
// 见 remote-engine abort 分级）。inproc 委托（session-runner Map 并读/委托杀）随
// inproc pi 引擎目录 删除消亡。

import type { ChildProcess } from "node:child_process";
import { GLOBAL_SLOT_KEYS } from "../../../shared/global-slots.ts";
import { getLogger } from "../../../core/logger.ts";
import { notifyChildProcessExited } from "../../ui/child-exit-notifier.ts";

const logger = getLogger("subagents");


export interface SpawnedChildMirrorEntry {
  /** 引擎侧一次性子进程 pid（诊断范围；subagentId 才是镜像 key）。 */
  pid?: number;
  /** 必含判据（`child !== undefined && !child.killed` 同构）：true = 已被杀/已终止。 */
  killed: boolean;
  /** 最近一次状态变更的墙钟时间戳（诊断范围）。 */
  updatedAt: number;
}

/**
 * core 侧 spawnedChildren 状态镜像（进程级单例，globalThis[Symbol.for] 持有防 jiti
 * 双路径加载分裂——registry.ts 同款惯例）。镜像只是状态派生视图：不发信号、不杀进程
 * （收割 = 引擎进程组级，见文件头）。
 */
class CoreSpawnedChildrenMirror {
  private readonly entries = new Map<string, SpawnedChildMirrorEntry>();

  /** 落项 / 覆盖（同 subagentId 重 spawn = 覆盖旧句柄，与引擎侧 Map 同语义）。 */
  register(subagentId: string, child: { pid?: number; killed: boolean }): void {
    this.entries.set(subagentId, {
      pid: child.pid,
      killed: child.killed,
      updatedAt: Date.now(),
    });
  }

  /**
   * 单项置死（杀链入口：killRecordChildWithEscalation 途经）。
   *
   * 置死位同时发退出通知（该条 pid）：本方法就是「这个子进程已死」这一事实的落盘点，
   * 通知与事实同地发生，不靠消费侧事后对账补。已在死位的条目重复置死不重发。
   * 引擎上报链（client/mirror.ts）另侧已发同款通知——幂等（该 pid 无 pending 即 no-op）。
   */
  markKilled(subagentId: string): void {
    const entry = this.entries.get(subagentId);
    if (entry === undefined || entry.killed) return;
    entry.killed = true;
    entry.updatedAt = Date.now();
    if (entry.pid !== undefined) notifyChildProcessExited(entry.pid);
  }

  unregister(subagentId: string, pid?: number): void {
    const entry = this.entries.get(subagentId);
    if (entry === undefined || (pid !== undefined && entry.pid !== pid)) return;
    this.entries.delete(subagentId);
    if (entry.pid !== undefined && !entry.killed) notifyChildProcessExited(entry.pid);
  }

  
  killAll(): void {
    const pids = [...this.entries.values()]
      .map((entry) => entry.pid)
      .filter((pid): pid is number => pid !== undefined);
    this.entries.clear();
    for (const pid of pids) notifyChildProcessExited(pid);
  }

  getChildByRecord(subagentId: string): SpawnedChildMirrorEntry | undefined {
    return this.entries.get(subagentId);
  }

  /** 句柄存活谓词（镜像侧；判据与引擎侧 `!child.killed` 同构）。 */
  hasLiveProcessHandle(subagentId: string): boolean {
    const entry = this.entries.get(subagentId);
    return entry !== undefined && !entry.killed;
  }

  /** 快照（诊断/测试）。 */
  snapshot(): Array<SpawnedChildMirrorEntry & { subagentId: string }> {
    return [...this.entries.entries()].map(([subagentId, entry]) => ({ subagentId, ...entry }));
  }

  /** 测试隔离专用（生产禁用——进程级全局状态）。 */
  clear(): void {
    this.entries.clear();
  }
}

const MIRROR_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.coreSpawnedChildrenMirror);

function coreMirrorSlot(): CoreSpawnedChildrenMirror {
  let slot = Reflect.get(globalThis, MIRROR_SLOT_KEY) as CoreSpawnedChildrenMirror | undefined;
  if (!slot) {
    slot = new CoreSpawnedChildrenMirror();
    Reflect.set(globalThis, MIRROR_SLOT_KEY, slot);
  }
  return slot;
}

/** core 侧镜像访问点（诊断/测试；生产读点走下方公共 API）。 */
export function coreSpawnedChildrenMirror(): CoreSpawnedChildrenMirror {
  return coreMirrorSlot();
}

// ── 公共部分 API（subagent-service / SAR 消费）─────────────────────────

/**
 * 子进程注册（宿主记账回调 EngineRunContext.onChildSpawned 的落点）：写镜像。
 * 引擎经 host/childSpawned 上报的形态经 client/mirror 落同一张镜像（单源）。
 */
export function registerSpawnedChildForRecord(subagentId: string, child: ChildProcess): void {
  coreMirrorSlot().register(subagentId, { pid: child.pid, killed: child.killed });
}

export function unregisterSpawnedChildForRecord(subagentId: string, pid?: number): void {
  coreMirrorSlot().unregister(subagentId, pid);
}


/**
 * 仅同步内存镜像标记（killed=true + child-exit 通知）——不杀任何进程。
 * 为什么叫 mark 不叫 kill：实际终止由调用方前一行 record.controller?.abort() 触发
 * spawn abort listener 的 kill 链（SIGTERM+SIGKILL 背靠背）；本函数只让镜像与事实一致，
 * 供 dialog-queue / lifecycle-predicates 等镜像读侧立即看到「已死」。
 * @param source 仅入日志用途（定位哪个收终路径置的标记）。
 */
export function markChildExitedInMirror(subagentId: string, source: string): void {
  logger.debug(`[subagents] child marked exited in mirror: ${subagentId} (via ${source})`);
  coreMirrorSlot().markKilled(subagentId);
}

/**
 * 全量镜像置死记账（诊断/测试辅助；生产 SubagentService.dispose 已改走 runnerPort.dispose
 * 真杀本实例 task pi，镜像移除交由子进程 close unregisterChild）：镜像整体置死。
 *
 * 命名如实标注语义（只动镜像记账，不发任何进程信号）——真实回收链 = PiRunnerPort
 * dispose / cancel 的实例账本 killPiProcess + close unregisterChild。
 */
export function markAllSpawnedChildrenDead(): number {
  const before = coreMirrorSlot().snapshot().length;
  coreMirrorSlot().killAll();
  return before;
}

/**
 * 句柄存活读点（lifecycle-predicates 的 hasLiveProcessHandle / isResumable 消费）。
 * 镜像是唯一数据源（host/childSpawned 上报 + 终止意图置死位）。
 */
export function hasLiveProcessHandleCore(subagentId: string): boolean {
  return coreMirrorSlot().hasLiveProcessHandle(subagentId);
}

/** 测试隔离：清镜像。 */
export function _resetCoreSpawnedChildrenMirrorForTest(): void {
  coreMirrorSlot().clear();
}
