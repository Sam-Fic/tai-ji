// src/execution/__tests__/group-delivery-fixtures.ts
//
// 组交付测试共享假体（纯逻辑，零文件系统——本文件被默认池与门控池两侧测试文件
// 同时消费，命中 FS 判据会把默认侧文件整文件连坐进集成池，禁引入 mkdtemp）。

import type { DeliveryPortHandle } from "../../core/notify-ports.ts";
import type { GroupDeliveryDeps } from "../notify/group-delivery.ts";
import type { TrackedGroupMember } from "../notify/group-tracker.ts";
import type { GroupResultFileMember } from "../persistence/group-result-file.ts";

/** 假投递端口（记录 envelope + collectKey + 幂等吞）。 */
export function makeFakePort() {
  const seen = new Set<string>();
  const envelopes: Array<{ id: string | undefined; collectKey: string[] | undefined; content: string; details: Record<string, unknown> }> = [];
  const handle: DeliveryPortHandle = {
    deliver(envelope, opts) {
      const id = envelope.id ?? "gen";
      if (seen.has(id)) return { kind: "swallowed" as const, reason: "seen" };
      seen.add(id);
      const payload = envelope.payload as { content: string; details: Record<string, unknown> };
      envelopes.push({ id: envelope.id, collectKey: opts?.collectKey, content: payload.content, details: payload.details });
      return { kind: "accepted" as const, id };
    },
    flush: () => {},
  };
  return { handle, envelopes, seen };
}

/** 成员事实便捷构造。 */
export function fact(over: Partial<TrackedGroupMember> & { id: string }): TrackedGroupMember {
  return { reopenGeneration: 0, turn: 1, status: "idle", slug: over.id, agent: "worker", startedAt: 1000, ...over };
}

/** deps 假体（成员全文来自内存表；artifactsDir 由调用方注入）。 */
/** deps 假体（成员全文来自内存表；artifactsDir 由调用方注入）。fulls 值类型 =
 *  GroupDeliveryDeps.fullRecordOf 的窄面（[conformance MF-2] lastRound 判据子集）。 */
export function makeDeps(dir: string, fulls: Record<string, { result?: string; error?: string; lastTurn?: { failure?: { raw?: string } | undefined }; sessionFile?: string; startedAt?: number; endedAt?: number; model?: string; slug?: string; agent?: string }> = {}): GroupDeliveryDeps {
  return {
    fullRecordOf: (id) => fulls[id],
    artifactsDir: () => dir,
    dispatcherLabel: () => "root",
    unregisterGroupPending: () => {},
    sendDirectFallback: () => {},
  };
}

/** 成员全文便捷构造（含多行长正文）。 */
export function bodyOf(lines: number, seed = "x"): string {
  return Array.from({ length: lines }, (_, i) => `${seed} line ${i + 1}`).join("\n");
}

export function fileMember(over: Partial<GroupResultFileMember> & { index: number; subagentId: string; body: string }): GroupResultFileMember {
  return {
    slug: over.subagentId,
    agent: "worker",
    status: "ok",
    reopenGeneration: 0,
    turn: 1,
    ...over,
  };
}
