/**
 * run log 跨进程互斥锁封装（withRunLogLock）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §6.1（唯一写事务 mutateRun：
 * 拿不到锁立即返回 lock_held，不等待不重试，不设 stale 夺取）。
 *
 * 为什么只是薄封装：锁协议本身（属主记录、确定性判死接管、token 守卫释放）单源在
 * shared/file-lock（全仓跨进程锁唯一实现），本模块不复制协议、不读其私有状态，
 * 只把「拿不到锁」翻译成 workflow 操作面的稳定错误形状 WorkflowOpError("lock_held")，
 * 并保证临界区结束（正常返回或抛错）必释放。
 *
 * 时间纪律（ADR-0190）：不等待、不重试、不设超时、不做 stale 时间夺锁；锁被活属主
 * 持有时立即失败，由调用方把失败显式上报。
 */

import { basename } from "node:path";
import { acquireLockSync } from "../../shared/file-lock.ts";
import { WorkflowOpError } from "../application/errors.ts";

/** shared/file-lock 的冲突错误判别（其协议只用 code:"ELOCKED" 表示已被持有）。 */
function isLockHeldError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ELOCKED";
}

/** runId 从 run log 路径推导（`…/<runId>.jsonl`；仅用于错误文案的可操作定位）。 */
function runIdOfRunLogPath(runLogPath: string): string {
  return basename(runLogPath, ".jsonl");
}

/** fn 的结果或抛错（分开持有，保证释放锁不会掩盖 fn 的原始错误）。 */
type FnOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** 取锁并翻译冲突错误；非冲突错误（权限 / IO）原样透出，不伪装成 lock_held。 */
function acquireRunLogLock(runLogPath: string): () => void {
  try {
    return acquireLockSync(runLogPath);
  } catch (err) {
    if (!isLockHeldError(err)) throw err;
    const runId = runIdOfRunLogPath(runLogPath);
    throw new WorkflowOpError(
      "lock_held",
      `Run ${runId} run log lock is held: ${runLogPath}. This operation did not acquire the lock and did not wait. ` +
        `Recovery: retry after the owning process releases the lock; if you know no process holds it, ` +
        `inspect and remove ${runLogPath}.lock by hand — recovery is not time-based.`,
    );
  }
}

/**
 * 在 run log 跨进程锁内同步执行 fn。
 *
 * - 拿不到锁（ELOCKED）立即抛 WorkflowOpError("lock_held")，不调用 fn（零副作用）；
 * - 拿到锁后执行 fn，返回 / 抛错两条路径都释放锁；fn 的错误原样重抛（释放失败不得
 *   掩盖它，残留锁由下一次获取按属主死亡事实接管）。
 */
export function withRunLogLock<T>(runLogPath: string, fn: () => T): T {
  const release = acquireRunLogLock(runLogPath);
  const outcome: FnOutcome<T> = (() => {
    try {
      return { ok: true, value: fn() };
    } catch (error) {
      return { ok: false, error };
    }
  })();
  try {
    release();
  } catch (releaseError) {
    if (outcome.ok) throw releaseError;
    // 主错误优先：fn 的失败是调用方要看的根因，释放失败的诊断不得掩盖它。
    // 残留锁由属主死亡事实在下一次获取时接管（file-lock 协议）；此处只落诊断。
    process.stderr.write(
      `[workflow/run-lock] release failed for ${runLogPath}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}\n`,
    );
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/**
 * 在 run log 跨进程锁内异步执行 fn（冷事务 resume 需持锁 await 事实查询）。
 *
 * 与同步版共用同一把锁与同一 ELOCKED→WorkflowOpError("lock_held") 映射（不复制锁协议）；
 * 拿不到锁立即失败、不等待不重试；fn 的返回值 / 错误原样透传，释放失败不掩盖主错误。
 */
export async function withRunLogLockAsync<T>(runLogPath: string, fn: () => Promise<T>): Promise<T> {
  const release = acquireRunLogLock(runLogPath);
  let outcome: FnOutcome<T>;
  try {
    outcome = { ok: true, value: await fn() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  try {
    release();
  } catch (releaseError) {
    if (outcome.ok) throw releaseError;
    process.stderr.write(
      `[workflow/run-lock] release failed for ${runLogPath}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}\n`,
    );
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
