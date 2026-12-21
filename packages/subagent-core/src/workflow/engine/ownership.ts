/**
 * 执行归属（ExecutionOwner）活性判定：三态 alive | dead | unknown。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §2.2（ExecutionOwner）、
 * §6.2（owner 与崩溃收编）、§8.2（ownerAlive 派生）。
 *
 * 为什么分纯核心 + 真实绑定两层：判定规则是「进程存活事实 + pid 复用防伪」的组合，
 * 全部输入可由 probes 注入 → 三态矩阵在单测层用 fake probes 穷举且零 IO；生产路径
 * 绑定 shared/file-lock 的判活原语（全仓单源，不另写一套 ps / kill 调用）。
 *
 * 判定纪律（§6.2 + ADR-0122 事实驱动）：
 * - 只认确定性事实（kill(pid,0) 存活 + start time 相等），不做时间推测、不读锁文件、
 *   不写盘、不做任何时间窗等待；
 * - unknown = 无法证明 owner 已死（fail-closed）：调用方据此一律拒绝变更 op，绝不
 *   猜测成 dead 去接管（双持写同一 run log 会让同一 seq 出现两条事件）。
 */

import type { ExecutionOwner, OwnerAlive, OwnerLiveness } from "../domain/types.ts";
import { isPidAlive, readPidStartTimeSec } from "../../shared/file-lock.ts";

/** 判活探针端口（生产绑定 shared/file-lock；测试注入 fake）。 */
export interface OwnerProbes { // oe-exempt:20261221:framework:G3-2 进程探针端口（生产真实实现 + 测试 fake 双实现）
  /** pid 是否存活（kill(pid,0) 语义）。 */
  isPidAlive(pid: number): boolean;
  /** 读 pid 启动时刻（epoch 秒）；读不到返回 undefined。 */
  readStartTimeSec(pid: number): number | undefined;
}

/**
 * 纯核心判定：按 owner 记录与进程事实给出三态活性。
 *
 * 规则顺序（任一前置不成立即 fail-closed，不进入下一步猜测）：
 * 1. pid 非正整数 → unknown（记录损坏；不猜测）；
 * 2. kill 判死 → dead（进程已不存在，pid 不可能被复用成同一个进程）；
 * 3. 记录缺 pidStartTimeSec → unknown（活 pid 可能已被复用，无法证明是原 owner，
 *    设计 / 类型注释已约定缺失即 fail-closed）；
 * 4. 读不到当前 pid 的 start time → unknown（无法比对）；
 * 5. start time 相等 → alive；不等 → dead（原 owner 已死，pid 被复用）。
 */
export function classifyOwnerLiveness(owner: ExecutionOwner, probes: OwnerProbes): OwnerLiveness {
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) {
    return "unknown";
  }
  if (!probes.isPidAlive(owner.pid)) {
    return "dead";
  }
  if (owner.pidStartTimeSec === undefined) {
    return "unknown";
  }
  const actualStartTimeSec = probes.readStartTimeSec(owner.pid);
  if (actualStartTimeSec === undefined) {
    return "unknown";
  }
  return actualStartTimeSec === owner.pidStartTimeSec ? "alive" : "dead";
}

/** 真实探针绑定：判活 / start time 读原语全仓单源 shared/file-lock。 */
const REAL_PROBES: OwnerProbes = {
  isPidAlive: (pid) => isPidAlive(pid),
  readStartTimeSec: (pid) => readPidStartTimeSec(pid),
};

/** 生产入口：用真实探针判定 owner 活性（三态）。 */
export function isOwnerAlive(owner: ExecutionOwner): OwnerLiveness {
  return classifyOwnerLiveness(owner, REAL_PROBES);
}

/** 三态 → 派生展示字段 ownerAlive（true | false | "unknown"）；unknown 不折算成 false。 */
export function toOwnerAlive(liveness: OwnerLiveness): OwnerAlive {
  switch (liveness) {
    case "alive":
      return true;
    case "dead":
      return false;
    case "unknown":
      return "unknown";
  }
}

/**
 * 当前进程的执行归属记录（run.created / run.resumed 的 owner 载荷）。
 * start time 读不到时省略字段——读侧按「缺失 → unknown」fail-closed，不塞假值。
 */
export function currentExecutionOwner(): ExecutionOwner {
  const pidStartTimeSec = readPidStartTimeSec(process.pid);
  return { pid: process.pid, ...(pidStartTimeSec !== undefined ? { pidStartTimeSec } : {}) };
}
