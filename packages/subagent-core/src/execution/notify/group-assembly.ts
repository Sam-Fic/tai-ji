// src/execution/notify/group-assembly.ts
//
// [subagent-domain-redesign §6.3 M2] 组交付面的 service 装配工厂（subagent-service 薄壳
// 消费——壳折算行数受 max-lines 门禁约束，装配闭包本体归 notify 域）。
//
// 交付面全同步（G6 / ADR-0190）：文件原子写 + 账本读 + port.deliver 无队列无定时器；
// 失败语义见 group-delivery / group-tracker（tracker 内部兜错留痕，store 边沿链不中断）。

import type { SubagentView } from "../assembly/types.ts";
import { groupCollectId } from "../domain/group-types.ts";
import { rebuildGroupMembers, GroupTracker, type TrackedGroupMember } from "./group-tracker.ts";
import { deliverGroupResult, type GroupDeliveryDeps } from "./group-delivery.ts";
import type { PiLike } from "./notify-host.ts";
import { bestEffortPiCall } from "../assembly/best-effort.ts";
import { getLogger } from "../../core/logger.ts";

const logger = getLogger("subagents");

/** 组交付面的宿主装配入参（全部惰性闭包——session 级状态运行时可变）。 */
export interface GroupAssemblyDeps { // oe-exempt:20261214:framework:service 装配入参契约（壳薄面单点装配——域契约单实现合法）
  /** 本进程派发者身份（归属判据 = parentSubagentId === baseline；根层 undefined）。 */
  baselineSubagentId(): string | undefined;
  /** 主 session entries 同步读（账本 + 交付序号事实源）。 */
  readLedgerEntries(): unknown[];
  /** 成员全文读取（单一入口 getFullRecord：内存直读 / 磁盘全量重建，§6.2 不截断源）。 */
  fullRecordOf(id: string): SubagentView | undefined;
  /** artifacts 目录（mainSessionId 树内分区，sessionArtifactsDir 同源闭包）。 */
  artifactsDir(): string;
  /** 组级 pending 注销宿主通道（notifyHost.emitPendingUnregister 透传）。 */
  unregisterPending(id: string, reason: string): void;
  /** pi 句柄现取（端口缺席降级直发；null = 直发静默跳过）。 */
  getPi(): PiLike | null;
}

/** 构造组跟踪器（service 构造器消费；边沿入口由 service 接线
 * `store.setMemberEdgeObserver((record, edge) => tracker.onMemberEdge(record, edge))`）。 */
export function createGroupTracker(deps: GroupAssemblyDeps): GroupTracker {
  return new GroupTracker({
    // 归属判据（G4）：根层恒 undefined（嵌套结构性不可能），仍走同一判据不特判。
    baselineSubagentId: deps.baselineSubagentId,
    // 账本 + 交付序号事实源（缺席 = 空账本——对账/交付不误判已覆盖）。
    readLedgerEntries: deps.readLedgerEntries,
    deliver: (request) => {
      const deliveryDeps: GroupDeliveryDeps = {
        fullRecordOf: deps.fullRecordOf,
        artifactsDir: deps.artifactsDir,
        dispatcherLabel: () => deps.baselineSubagentId() ?? "root",
        unregisterGroupPending: (groupId) => deps.unregisterPending(groupCollectId(groupId), "completed"),
        // 端口缺席降级直发（装配异常窗兜底——notifier 降级同款语义，无判重无耐久）。
        sendDirectFallback: (message) => {
          bestEffortPiCall(deps.getPi(), "group delivery direct fallback", (active) => {
            active.sendMessage(message, { triggerTurn: true });
          });
        },
      };
      deliverGroupResult(request, deliveryDeps);
    },
  });
}

/**
 * session_start 对账（§6.3 唯一非边沿入口）：从当前树 recordsDir 的 `.events` fold
 * 重建本派发者各组 → tracker 整表替换 → 对每组跑同一 due 判定 → 幂等键判重补投
 * （G5 事实派生键，重投不重复注入）。目录未定位（装配窗外异常调用）→ 对账不挂。
 */
export function runGroupSessionReconcile(
  tracker: GroupTracker,
  deps: { recordsDir(): string; baselineSubagentId(): string | undefined },
): void {
  let recordsDir: string;
  try {
    recordsDir = deps.recordsDir();
  } catch (err) {
    // 失败显式上报（事实驱动⑔）：跳过对账但不静默——留痕 + 指出自然重试时点
    // （下一 session_start 对账 / 任一成员边沿），不降级为吞错。
    logger.error(
      "[subagents] group reconcile skipped: recordsDir() threw; uncovered facts retried at next session_start or member edge",
      { detail: { err: err instanceof Error ? err.message : String(err) } },
    );
    return;
  }
  const rebuilt = rebuildGroupMembers(recordsDir, deps.baselineSubagentId());
  const byGroup = new Map<string, readonly TrackedGroupMember[]>();
  for (const [groupId, members] of rebuilt) byGroup.set(groupId, members);
  tracker.reconcileGroups(byGroup);
}
