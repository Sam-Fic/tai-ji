// src/execution/worktree/worktree-registry.ts
//
// 全局 worktree 注册表：跨 repo 记录所有活 pi-sub-* worktree。
//
// 取代旧的 per-cwd 扫描 + .session mapping sidecar 链。
// 旧 reaper 的两个根本缺陷由此消除：
//   1. 触发覆盖：旧 scan 扫「当前 cwd 对应的 repo」，workspace 根 / 非 git 目录启动时
//      rev-parse 报错整个挂掉；且 tmpdir 下的 checkout 永远不会被 pi cwd "看到"。
//      → 新 scan 遍历全局注册表，不依赖 cwd 是否 git repo。
//   2. 判据脆弱：旧 scan 用 .finalized/.cancelled 终态 marker 作主判据，进程崩溃时
//      无人写终态 → 孤儿永久泄漏。→ 新判据：pid 死活一条判到底。
//
// 并发模型：
//   - 跨进程互斥（D5a）：add/remove 的 load→mutate→save 全程持
//     shared/file-lock 中立目录锁（<worktrees.json>.lock，协议登记 data-source-registry.md §6）。
//     锁不可用（ELOCKED）时降级为无锁 RMW + warn——注册表是 best-effort 数据，
//     降级不比锁前更差，条目丢失由 reaper 对账兜底（worktree-manager scan 的
//     双向 diff，见 reconcileWithPhysical）。
//   - 同步 IO（readFileSync/writeFileSync）持锁执行：锁内临界区毫秒级，
//     sync 锁 + sync IO 组合在单线程 event loop 内无 interleaving。
//   - 原子写：tmp+rename 统一走 shared/atomic-write（U6b），防写一半崩溃产生损坏 JSON。

import * as fs from "node:fs";
import * as path from "node:path";

import { getLogger } from "../../core/logger.ts";
import { writeAtomicFileSync } from "../../shared/atomic-write.ts";
import { acquireLockSync } from "../../shared/file-lock.ts";

import { bestEffort } from "../assembly/best-effort.ts";

const logger = getLogger("subagents");

/** 防误清宽限期（ms）：pid=0 注册表条目 / 未登记的 checkout 残留超过此阈值才判
 *  孤儿清理（正常路径 add 恒写宿主 pid，pid=0 只来自历史遗留或异常路径）。 */
export const SPAWN_GRACE_MS = 60_000;

/** JSON 缩进空格数（可读性 + diff 友好）。 */
const JSON_INDENT = 2;

/**
 * 锁参数（[甲类裁决] 时间机制删除后的形态）：无 stale 时间夺锁（属主死亡经
 * owner.json CAS 接管——确定性事实，非时间窗，ADR-0190）；获取重试已删（锁被占
 * = 另一写方在途，立即显式失败，不退避等待）。互斥由 shared/file-lock 的
 * mkdir 原子协议保证（协议登记 data-source-registry.md §6）。
 */

/** 注册表 JSON 顶层结构的运行时类型检查。 */
function isRegistryData(value: unknown): value is { entries: WorktreeEntry[] } {
  return (
    typeof value === "object" &&
    value !== null &&
    "entries" in value &&
    Array.isArray(value.entries)
  );
}

/**
 * 注册表条目：一条 = 一个活 worktree。
 * 字段全部来自 WorktreeHandle + session-runner 已捕获的 child.pid，零新数据源。
 */
export interface WorktreeEntry {
  /** 主仓库根目录（git -C <repo> 操作目标）。 */
  readonly repo: string;
  /** 分支名（"pi-sub-<subagentId>"）。 */
  readonly branch: string;
  /** checkout 目录（tmpdir 下，= WorktreeHandle.path）。 */
  readonly checkout: string;
  /** 孤儿判据 pid（宿主 core 进程 pid——回收责任在 core，宿主死 = 无主；正常路径
   *  add 恒写宿主 pid）。0 = 历史遗留条目/异常路径（超 SPAWN_GRACE 宽限后判孤儿）。 */
  readonly pid: number;
  /** 创建时间戳（ms，SPAWN_GRACE 判据 + 调试用）。 */
  readonly createdAt: number;
}

/**
 * 全局 worktree 注册表。
 *
 * 文件位置：<agentDir>/subagents/worktrees.json（repo 无关层级，跨 repo 共享）
 * 格式：{ "entries": WorktreeEntry[] }
 */
export class WorktreeRegistry {
  private readonly filePath: string;

  constructor(agentDir: string) {
    this.filePath = path.join(agentDir, "subagents", "worktrees.json");
  }

  /**
   * 新增条目（create 成功后调，pid = 宿主进程 pid——孤儿判据锚定宿主死活）。
   * 同 branch 已存在则覆盖（防残留覆盖）。
   * 跨进程锁内 RMW（D5a）；锁降级路径见 mutate。
   */
  async add(entry: WorktreeEntry): Promise<void> {
    await this.mutate((entries) => {
      const idx = entries.findIndex((e) => e.branch === entry.branch);
      if (idx >= 0) {
        entries[idx] = entry;
      } else {
        entries.push(entry);
      }
    });
  }

  /**
   * 移除条目（cleanup/reaper 清理后调）。
   * branch 不存在则忽略（幂等）。
   */
  async remove(branch: string): Promise<void> {
    await this.mutate(
      (entries) => {
        const filtered = entries.filter((e) => e.branch !== branch);
        if (filtered.length !== entries.length) {
          entries.length = 0;
          entries.push(...filtered);
        }
      },
      { branch },
    );
  }

  /**
   * 锁内 RMW 统一入口：withLock(load → mutate → save)。
   *
   * 降级语义（对齐本类既有 best-effort 约定——注册表写失败不阻断 create/cleanup
   * 主流程）：锁获取失败（重试耗尽 ELOCKED 等）→ warn + 无锁执行同一段 RMW
   * （= D5a 之前的 last-write-wins 行为，条目丢失由 reaper 对账兜底），
   * 不抛错、永不 reject（调用方含 session-runner 的 fire-and-forget 回调）。
   */
  private async mutate(
    mutate: (entries: WorktreeEntry[]) => void,
    context?: { branch?: string },
  ): Promise<void> {
    const run = (): void => {
      const entries = this.load();
      mutate(entries);
      this.save(entries, context);
    };
    try {
      await this.withLock(() => {
        run();
      });
    } catch (lockErr) {
      // 锁不可用（ELOCKED 重试耗尽 / 锁目录损坏等）：降级无锁 RMW。
      // 竞争窗口内可能丢条目（旧缺陷形态），由 reaper 对账（scan 双向 diff）收敛。
      logger.warn("[worktree] registry lock unavailable, degraded to lock-free RMW", {
        ...(context ?? {}),
        err: lockErr instanceof Error ? lockErr.message : String(lockErr),
      });
      try {
        run();
      } catch (err) {
        bestEffort(err, "worktree registry degraded RMW");
      }
    }
  }

  /**
   * shared/file-lock 中立目录锁的直用点（旧锁实现带 stale 钳位 2s 时间夺锁，
   * 违反 ADR-0190 且非零依赖，已迁离；本锁协议与 resume 锁同源单实现）。锁协议：
   *   - 锁目录路径 = <目标文件>.lock（与 resume 锁同族，路径形态不变——
   *     与 runtime 侧/extension 侧 file-lock 语义互不干扰，各自独立目标）
   *   - 属主死亡（SIGKILL 残锁）经 owner.json pid/start-time CAS 原地接管
   *   - 锁被活属主持有 → 同步抛 ELOCKED（调用方 mutate 降级无锁 RMW + warn）
   */
  private withLock(fn: () => void): void {
    // acquireLockSync 内部自建父目录（mkdir recursive）
    const release = acquireLockSync(this.filePath);
    try {
      fn();
    } finally {
      try {
        release();
      } catch (unlockErr) {
        // 释放失败不外抛（对齐被替换的旧锁实现 finally catch 语义）；
        // 残留锁目录由属主死亡事实在下一次 acquire 接管。
        logger.debug("worktree registry unlock failed (ignorable)", {
          detail: { err: unlockErr instanceof Error ? unlockErr.message : String(unlockErr) },
        });
      }
    }
  }

  /**
   * 加载全部条目（reaper 遍历用）。
   * 文件不存在 / 解析失败 / IO 错误 → 返回空数组（视为无活 worktree）。
   */
  load(): WorktreeEntry[] {
    try {
      const raw = fs.readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      if (isRegistryData(parsed)) {
        return parsed.entries;
      }
      return [];
    } catch {
      // 文件不存在（首次运行）/ 解析失败（损坏）/ IO 错误 → 空注册表
      return [];
    }
  }

  /**
   * 原子写入全部条目（shared/atomic-write 统一原语，U6b 迁移——sync 档
   * writeAtomicFileSync；写失败时原语清理残留 tmp，消除旧实现「write 成功但
   * rename 失败漏清 tmp」缺陷）。
   * best-effort：写入失败不阻断主流程（create/cleanup 的 git 操作已执行，
   * 注册表与 git 状态的短暂不一致靠下次 reaper 对账收敛）。
   * 写盘失败时 warn 日志（带 branch 上下文，可观测留痕——条目丢失的泄漏由
   * reaper 对账兜底，此处提供诊断线索）。
   */
  private save(entries: WorktreeEntry[], context?: { branch?: string }): void {
    try {
      writeAtomicFileSync(this.filePath, JSON.stringify({ entries }, null, JSON_INDENT));
    } catch (err) {
      bestEffort(err, "worktree registry save");
      logger.warn(
        "[worktree] registry save failed; entry lost, reaper reconcile will converge",
        { ...(context ?? {}), err: err instanceof Error ? err.message : String(err) },
      );
    }
  }
}
