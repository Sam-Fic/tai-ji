// src/execution/worktree/worktree-capability.ts
//
// worktree 隔离能力（设计 v13.1「附加能力：worktree 隔离」）——挂点三口契约 + 现有
// WorktreeManager 的适配实现。
//
// 为什么是「能力」而不是 record 字段：隔离是 spawn 的**可选附加能力**，随会话不随执行。
// 现状把三件生命周期动作散在派发段（create + 回填 record.worktreeHandle）、终态收尾
// （subagent-finalize Step0/3b 的 collectPatch + cleanup）与归档链（archiveWorktreeResources）
// 里，record 因此被迫持有 worktreeHandle/patchFile/hadWorktree 三个内存字段。本文件的
// 契约把「谁决定、谁执行、按什么顺序」收进一个模块，调用方只拿 cwd 与两个边沿回调：
//
//   workingDirOf(sessionId)                   执行目录（创建 / 复用 / 重建）
//   onExecutionSettled(sessionId, stopReason) 执行落定（patch 存档 + 保留/清理的唯一决策点）
//   release(sessionId)                        归档自清理（patch 前移序 + 清理 + 解绑）
//
// 本波只落契约与适配器，**不改 record 字段、不改现有消费方**（迁移随 C 档拆解波次执行）；
// 适配器语义对齐现有三处实现，使迁移是「换调用点」而不是「改语义」。
//
// 状态自持（设计原文）：「曾有隔离」的持久事实 = 会话 identity 条目的 worktree 标志，
// 由调用方注入读取（本模块不碰 record / 不碰持久化格式）；运行期绑定（sessionId →
// handle）在本模块内存表自持，跨重启 / 归档恢复由 `reconstruct` 自查重建。

import { bestEffort } from "../assembly/best-effort.ts";
import type { WorktreeHandle } from "../assembly/types.ts";
import type { WorktreeRebuildOutcome } from "./worktree-manager.ts";

/**
 * worktree 隔离能力的挂点契约（设计 v13.1 三口）。
 *
 * 键 = sessionId（C 档单 id 收敛前实现键即 record.id——两者同值，见 run/impact 开放点 5）。
 * 三个方法都不接收 record：能力不读模型字段，只吃 sessionId 与（落定时的）停止原因。
 */
export interface WorktreeCapability { // oe-exempt:20261209:wip:设计 v13.1「worktree 隔离」三口挂点契约本体——消费方接线随波 3（D1/C 档拆解）执行，届时按第二实现形态复核是否仍需独立接口
  /**
   * 本次执行的工作目录。已隔离 / 曾隔离 / 本次要求隔离 → 创建或重建 checkout 并返回其
   * 路径；未启用隔离 → undefined（调用方回落主仓 cwd，零隔离副作用）。
   *
   * 失败语义：重建三形态中「分支与备份都已消亡」不降级新建——静默新建会让调用方以为
   * 还在原来的工作区里（隔离语义失真）；抛错交调用方裁决（回落主仓 / 拒绝续聊）。
   * IO 错（git 失败等）同样直接抛（工具错误范围，响亮上报）。
   */
  workingDirOf(sessionId: string): Promise<string | undefined>
  /**
   * 执行落定边沿：把未提交改动快照成 patch（先于任何销毁），再按 stopReason 裁决
   * checkout 的保留 / 清理。dirty 判定与「要不要留分支给下次续聊」只在这一处决定
   * （F19 缺陷卡的落点——reaper 直删 dirty checkout 的修法在此收敛）。
   */
  onExecutionSettled(sessionId: string, stopReason: string | undefined): Promise<void>
  /**
   * 归档自清理：patch 前移（快照先于销毁的顺序约束在本方法内部保证）→ 清理 checkout
   * → 解绑。停机窗可 fire-and-forget（失败 best-effort 留痕，交 reaper 对账兜底）。
   */
  release(sessionId: string): Promise<void>
}

/** 适配器依赖（全部注入：能力不 import 持久化 / 路径推导实现）。 */
export interface WorktreeCapabilityDeps { // oe-exempt:20261209:wip:适配器注入面（WorktreeManager 子集 + 路径/事实推导注入）——单实现随波 3 接线复核，接线时若调用方只直传 manager 则收窄
  /** 现有 WorktreeManager（本波不改其内部实现）。 */
  manager: {
    reconstruct(repoPath: string, subagentId: string, patchFile?: string): Promise<WorktreeRebuildOutcome>
    collectPatch(handle: WorktreeHandle, patchFile: string): Promise<{ written: boolean }>
    cleanup(handle: WorktreeHandle, opts?: { keepBranch?: boolean }): Promise<void>
    create?(mainCwd: string, subagentId: string): Promise<WorktreeHandle>
  }
  /** 主仓库根目录（repo 锚点；现状 = 宿主进程 cwd，S5 修复后不从注册表反查）。 */
  mainCwd: () => string
  /**
   * 本会话是否需要隔离目录（两个事实的合一读口：spawn 时的 `worktree: true` 意图，
   * 或 identity 条目的「曾有隔离」标志——后者是跨重启的唯一持久事实源）。
   */
  isolationRequested: (sessionId: string) => boolean
  /** patch 备份落点（sessionsDir/<branch>.patch；随会话树回收，不随 checkout 销毁）。 */
  patchFileOf: (sessionId: string) => string
}

/**
 * 落定边沿的分支保留裁决（F19② 的策略矩阵，能力内单点）。
 *
 * - 保留分支：checkout 被清理后，下次续聊可经 `workingDirOf` 的 reconstruct 重建
 *   （分支就是重建依据）。现状 one-shot 终态走 `cleanup(handle)`（缺省删分支）→
 *   reconstruct 恒 degrade-reopen，与归档路径（keepBranch:true）不一致；能力化后统一。
 * - 代价：没有 checkout 的存活分支会堆积，回收判据属 F19 独立缺陷卡（本波登记不裁决），
 *   故当前取「保留优先」的保守侧。
 */
const KEEP_BRANCH_ON_SETTLED = true

/**
 * 创建适配器。返回的能力实例自持 sessionId → handle 绑定（运行期投影：handle 载体是
 * `pi-sub-<sessionId>` 分支 + 推导 checkout 路径，丢失可由 reconstruct 重建）。
 */
export function createWorktreeCapability(deps: WorktreeCapabilityDeps): WorktreeCapability {
  const bound = new Map<string, WorktreeHandle>()

  async function ensureCheckout(sessionId: string): Promise<WorktreeHandle> {
    const existing = bound.get(sessionId)
    if (existing !== undefined) return existing
    // 绑定丢失（跨重启 / 归档恢复 / 首次创建）：按命名约定 derived 分支重建。重建对
    // 「分支尚不存在」的首次创建形态不可用，由 create 承接（manager 可选注入——只读
    // 重建场景不需要写能力）。
    const outcome = await deps.manager.reconstruct(deps.mainCwd(), sessionId, deps.patchFileOf(sessionId))
    if (outcome.kind === "degrade-reopen") {
      if (deps.manager.create !== undefined) {
        // 从未创建过（无分支无备份）→ 正常首建；失败照常抛。
        const created = await deps.manager.create(deps.mainCwd(), sessionId)
        bound.set(sessionId, created)
        return created
      }
      throw new Error(
        `worktree rebuild unavailable for session ${sessionId}: ${outcome.reason}. ` +
          `Recovery: re-dispatch without worktree isolation, or restore branch pi-sub-${sessionId}.`,
      )
    }
    if (outcome.kind === "conflict") {
      // 形态②：patch apply 冲突——已重建为干净基线，原 patch 留档供人工恢复（提示面由
      // 调用方按能力回执注入，能力只保证不留悬空路径）。
      bestEffort(
        new Error(`worktree patch conflict for session ${sessionId}; patch kept at ${outcome.patchFile}`),
        "worktreeCapability.reconstruct",
      )
    }
    bound.set(sessionId, outcome.handle)
    return outcome.handle
  }

  /** 共享收尾链：快照先于销毁（checkout 一删，未提交改动就没有第二份来源）。 */
  async function settleAndCleanup(sessionId: string, stopReason: string | undefined, label: string): Promise<void> {
    const handle = bound.get(sessionId)
    if (handle === undefined) return
    try {
      await deps.manager.collectPatch(handle, deps.patchFileOf(sessionId))
    } catch (err) {
      // patch 失败不阻断清理链（否则 checkout 永远留着，比丢快照更糟）；失败留痕，
      // 续聊重建按形态①降级。
      bestEffort(err, `${label} collectPatch`)
    }
    try {
      await deps.manager.cleanup(handle, { keepBranch: KEEP_BRANCH_ON_SETTLED })
      bound.delete(sessionId)
    } catch (err) {
      // cleanup 失败 = checkout 残留，由 reaper 对账兜底（不进业务路径判定）。
      bestEffort(err, `${label} cleanup`)
    }
  }

  return {
    async workingDirOf(sessionId: string): Promise<string | undefined> {
      if (!deps.isolationRequested(sessionId)) return undefined
      return (await ensureCheckout(sessionId)).path
    },

    async onExecutionSettled(sessionId: string, stopReason: string | undefined): Promise<void> {
      await settleAndCleanup(
        sessionId,
        stopReason,
        `worktreeCapability.onExecutionSettled(stopReason=${stopReason ?? "none"})`,
      )
    },

    async release(sessionId: string): Promise<void> {
      await settleAndCleanup(sessionId, undefined, "worktreeCapability.release")
      bound.delete(sessionId)
    },
  }
}
