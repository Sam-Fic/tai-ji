// src/execution/engine/client/mirror.ts
//
// spawnedChildren 状态镜像（W2 协议客户端，impl-plan §2.2「镜像失效语义」）。
//
// 协议化后引擎进程是子进程的持有方（spawn/杀链都发生在引擎侧），core 只持
// **状态镜像**：数据源 = 反向通道 `host/childSpawned` / `host/childStateChanged`。
// 消费方 = 引擎客户端（killAll 整体置死、孤儿收割快照、onChange → core 镜像的
// 桥接映射）；生命周期谓词读 core 侧镜像（host/spawned-children.ts 的
// hasLiveProcessHandleCore），不读本类。
//
// 失效语义（impl-plan §2.2 必写死）：
//   1. 未收 `childSpawned` 前 = 无句柄（getEntry undefined 等价）；
//   2. 引擎进程 exit / 重建 / dispose / killAll 时把该引擎**全部镜像项整体置死**
//      （killed=true + 状态广播）——否则 notify-host 60s 合并窗口挂住 /
//      桥接映射把死句柄登记为活（countInFlight 虚高）；
//   3. 置死广播后镜像清空，core 镜像读点回落「无句柄」。
//
// 载荷契约（SDK reverse-channels.ts）：`killed` 必含，判据
// `child !== undefined && !child.killed`——镜像项的 killed 语义与其同构。

import { getLogger } from "@zhushanwen/subagent-engine-sdk";

import { notifyChildProcessExited } from "../../ui/dialog-queue.ts";

const logger = getLogger("subagents");

/** 镜像项（childSpawned/childStateChanged 载荷的存储形态）。 */
export interface MirrorEntry {
  /** 引擎内一次性子进程 pid（镜像 key）。 */
  readonly pid: number;
  /** 归属 record id。 */
  readonly subagentId: string;
  /** running = 在跑；exited = 自然/被杀退出。 */
  state: "running" | "exited";
  /** 必含（判据 `child !== undefined && !child.killed`）；true = 已被杀/已终止。 */
  killed: boolean;
  exitCode?: number;
  signal?: string;
  /** 最近一次状态变更的墙钟时间戳（Date.now()，诊断范围）。 */
  updatedAt: number;
}

/** 镜像状态变更事件（广播载荷）。 */
export interface MirrorChangeEvent {
  reason: "childSpawned" | "childStateChanged" | "killedAll";
  /** killedAll = 整体置死（引擎 exit / 重建 / dispose / killAll）。 */
  pid?: number;
  subagentId?: string;
}

type MirrorListener = (event: MirrorChangeEvent) => void;

/**
 * spawnedChildren 状态镜像（per EngineClient 一份）。
 *
 * 镜像只是状态派生视图：本类不发信号、不杀进程（收割 = 引擎进程组级，见 EngineClient）；
 * 「整体置死」是对状态侧的批量标记 + 广播，使宿主侧桥接映射/通知/GC 立即回落安全态。
 */
export class SpawnedChildrenMirror {
  private readonly entries = new Map<number, MirrorEntry>();
  private readonly listeners = new Set<MirrorListener>();

  /** `host/childSpawned`：落项（此前该 record 无句柄——失效语义 1）。 */
  recordSpawned(pid: number, subagentId: string): void {
    this.entries.set(pid, {
      pid,
      subagentId,
      state: "running",
      killed: false,
      updatedAt: Date.now(),
    });
    this.emit({ reason: "childSpawned", pid, subagentId });
  }

  /** `host/childStateChanged`：更新项（载荷 killed 必含——类型层 required）。 */
  recordStateChanged(patch: {
    pid: number;
    subagentId: string;
    state: "running" | "exited";
    killed: boolean;
    exitCode?: number;
    signal?: string;
  }): void {
    const existing = this.entries.get(patch.pid);
    const entry: MirrorEntry = {
      pid: patch.pid,
      subagentId: patch.subagentId,
      state: patch.state,
      killed: patch.killed,
      exitCode: patch.exitCode ?? existing?.exitCode,
      signal: patch.signal ?? existing?.signal,
      updatedAt: Date.now(),
    };
    this.entries.set(patch.pid, entry);
    this.emit({ reason: "childStateChanged", pid: patch.pid, subagentId: patch.subagentId });
    // [SR-4 接线] 子进程退出 → 取消其挂起 dialog：原绑定点（宿主 spawn pi 子进程时代
    // 的 session-runner child close）随协议化消失（宿主不再持句柄），新落点 = 引擎经
    // host/childStateChanged 上报 → 本镜像消费。未接线时该子进程的 pending dialog 要
    // 占住队列串行位直到 30min 队列级超时（延迟清理，非死锁）。
    if (patch.state === "exited") notifyChildProcessExited(patch.pid);
  }

  /**
   * 失效语义 2 + 3：全部镜像项整体置死（killed=true + state=exited）→ 逐项广播 →
   * 清空 Map。调用点 = 引擎进程 exit / 重建 / dispose / killAll（EngineClient 统一编排）。
   */
  killAll(): void {
    if (this.entries.size === 0) {
      this.emit({ reason: "killedAll" });
      return;
    }
    for (const entry of this.entries.values()) {
      entry.killed = true;
      entry.state = "exited";
      entry.updatedAt = Date.now();
      this.emit({ reason: "killedAll", pid: entry.pid, subagentId: entry.subagentId });
      // [SR-4 接线] 引擎进程消亡 = 其全部子进程已死 → 逐 pid 取消挂起 dialog
      notifyChildProcessExited(entry.pid);
    }
    this.entries.clear();
  }

  /** 未收 childSpawned / 已被整体置死清空后 → undefined（无句柄等价，失效语义 1）。 */
  getEntry(pid: number): MirrorEntry | undefined {
    return this.entries.get(pid);
  }

  /** 快照（诊断/测试）。 */
  snapshot(): MirrorEntry[] {
    return [...this.entries.values()];
  }

  get size(): number {
    return this.entries.size;
  }

  /** 订阅状态广播（W6 notify/谓词接线点）。返回退订函数。 */
  onChange(listener: MirrorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: MirrorChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        // 广播监听器异常不阻断镜像主流程（监听器自身负责正式留痕）。
        logger.debug(
          `[spawned-children-mirror] listener threw for ${event.reason}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }
}
