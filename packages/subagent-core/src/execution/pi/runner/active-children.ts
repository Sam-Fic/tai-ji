// task pi 活跃子进程登记表（D1：进程内 runner 的活跃子进程账本）。
//
// 为什么是实例私有工厂而不是模块级 Map：登记表的生命周期必须与 PiRunnerPort 实例
// 对齐——pi 宿主进程内每个 port 实例只负责自己拉起的 task pi；模块级全局表会让
// dispose() 变成「杀掉整个 pi 进程内所有实例的活跃 task pi」的全局杀开关
// （原实现生产零调用 dispose 正是因为这个语义不安全）。实例化后 dispose 只杀
// 本实例登记的子进程，语义安全且生命周期自洽，调用方才敢真正接线它。

import type { ChildProcess } from "node:child_process";

import { getLogger } from "../../../core/logger.ts";
import { killPiProcess, KillSignalError } from "@zhushanwen/pi-rpc";
import {
  registerSpawnedChildForRecord,
  unregisterSpawnedChildForRecord,
} from "../process/spawned-children.ts";

const logger = getLogger("session-runner");

/** 单个 PiRunnerPort 实例私有的活跃 task pi 子进程账本（按 subagentId 键控）。 */
export interface ActiveChildRegistry {
  register(subagentId: string, child: ChildProcess): void;
  unregister(subagentId: string, child: ChildProcess): void;
  get(subagentId: string): ChildProcess | undefined;
  /** dispose 语义：杀掉本实例登记的全部活跃 task pi（已退出的仅注销）。 */
  killAll(): Promise<DisposeReapTally>;
}

export interface DisposeReapTally {
  killed: string[];
  finished: string[];
  leaked: Array<{ subagentId: string; pid: number | undefined; reason: string }>;
}

export function createActiveChildRegistry(): ActiveChildRegistry {
  const activeChildren = new Map<string, ChildProcess>();
  return {
    register(subagentId, child) {
      activeChildren.set(subagentId, child);
      registerSpawnedChildForRecord(subagentId, child);
    },
    unregister(subagentId, child) {
      if (activeChildren.get(subagentId) === child) activeChildren.delete(subagentId);
      unregisterSpawnedChildForRecord(subagentId, child.pid);
    },
    get(subagentId) {
      return activeChildren.get(subagentId);
    },
    async killAll(): Promise<DisposeReapTally> {
      const tally: DisposeReapTally = { killed: [], finished: [], leaked: [] };
      for (const [subagentId, child] of activeChildren) {
        if (child.exitCode !== null || child.signalCode !== null) {
          tally.finished.push(subagentId);
          activeChildren.delete(subagentId);
          unregisterSpawnedChildForRecord(subagentId, child.pid);
          continue;
        }
        try {
          const outcome = await killPiProcess(child);
          if (outcome.status === "signal-delivered") tally.killed.push(subagentId);
          else tally.finished.push(subagentId);
        } catch (err) {
          tally.leaked.push({
            subagentId,
            pid: child.pid,
            reason: err instanceof KillSignalError ? err.reason : "unexpected-error",
          });
        }
        activeChildren.delete(subagentId);
        unregisterSpawnedChildForRecord(subagentId, child.pid);
      }
      if (tally.killed.length > 0 || tally.leaked.length > 0) {
        // dispose 收尾日志：killed = 已发 SIGKILL 的，leaked = kill 链抛错未确认死亡的
        // （收终归人：残余进程由用户手动停止/强制退出处置，本侧只留证据不自动重试）。
        const leakedDetail = tally.leaked
          .map((l) => `${l.subagentId}(pid=${String(l.pid)}, reason=${l.reason})`)
          .join(", ");
        logger.warn(
          `[session-runner] dispose killAll: killing ${tally.killed.length} [${tally.killed.join(", ")}], ` +
            `finished ${tally.finished.length}, leaked ${tally.leaked.length}` +
            (leakedDetail !== "" ? ` [${leakedDetail}]` : "") +
            (tally.finished.length > 0 ? `; ${tally.finished.length} already-exited record(s) unregistered only [${tally.finished.join(", ")}]` : ""),
        );
      }
      return tally;
    },
  };
}
