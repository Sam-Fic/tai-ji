/**
 * 可续判定（inspectResumability 单一函数，纯函数零 IO）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §6.3（判定顺序）、§8.2（resumable 派生）。
 *
 * 为什么在这里只吃事实布尔量：模型目录 / 凭据校验、已落定信封与 spill 摘要可恢复性、
 * frontier 前一代子代理 / effect 是否已释放，都是需要 IO 或宿主端口的事实；本模块是
 * 纯函数，调用方（写事务 / 投影）查出事实后注入，判定顺序单源在此，消费方不自行推导
 * （UI / 工具 / 引擎共用同一裁决，避免三处各自判出不同结论）。
 *
 * 顺序不可换（§6.3 固定 1→4）：状态与归属优先于回放依据（终态 / 活 owner 的 run 即使
 * 回放依据也缺，报出的拒绝码仍应是 already_terminal / run_already_running）；回放依据
 * 优先于 frontier 释放，frontier 释放优先于模型可用（fail-closed 的第一因先报）。
 * 前两步任一不过都不去碰后两步的事实语义（事实由调用方无条件查出，本函数只做短路裁决）。
 */

import type { OwnerLiveness, ResumabilityResult, RunStatus } from "./types.ts";

/**
 * 可续判定输入事实（纯数据；调用方外部注入）。
 * - `ownerLiveness`：仅 running 用；缺省 / undefined 按 unknown fail-closed（无法证明
 *   owner 已死就不接管，§6.2）。
 * - `settledReplayable`：已落定步骤完整信封 + spill 摘要可恢复（第 2 步）。
 * - `frontierReleased`：frontier 前一代子代理 / effect 已释放（第 3 步；无 frontier 时
 *   调用方传 true，查询失败传 false —— 查询失败按「未释放」fail-closed）。
 * - `modelAvailable`：按 I8 优先级算出的 frontier 生效模型当前可用（第 4 步；无
 *   frontier 时调用方传 true）。
 */
export interface ResumabilityFacts { // oe-exempt:20261221:framework:B2 跨层契约类型（纯函数裁决输入，单实现常态）
  status: RunStatus;
  ownerLiveness?: OwnerLiveness;
  settledReplayable: boolean;
  frontierReleased: boolean;
  modelAvailable: boolean;
}

/** 可续判定：严格按 §6.3 的 1→4 步返回，全通过才 `{ resumable: true }`。 */
export function inspectResumability(facts: ResumabilityFacts): ResumabilityResult {
  // 第 1 步：状态与归属。
  switch (facts.status) {
    case "completed":
    case "failed":
    case "cancelled":
      return { resumable: false, code: "already_terminal" };
    case "running": {
      // 缺省 / undefined 按 unknown 处理（fail-closed：证明不了 owner 已死就不接管）。
      const liveness: OwnerLiveness = facts.ownerLiveness ?? "unknown";
      if (liveness === "alive") {
        return { resumable: false, code: "run_already_running", reason: "owner_alive" };
      }
      if (liveness === "unknown") {
        return { resumable: false, code: "run_already_running", reason: "owner_unknown" };
      }
      // dead：调用方事务内先收编为 interrupted，继续第 2-4 步。
      break;
    }
    case "interrupted":
      // 已停未结算：继续第 2-4 步。
      break;
  }

  // 第 2 步：已落定步骤的完整信封与 spill 摘要可恢复。
  if (!facts.settledReplayable) {
    return { resumable: false, code: "replay_unavailable" };
  }

  // 第 3 步：frontier 前一代子代理 / effect 已释放（查询失败按未释放，零写入）。
  if (!facts.frontierReleased) {
    return { resumable: false, code: "run_already_running", reason: "frontier_active" };
  }

  // 第 4 步：frontier 生效模型在当前目录 / 凭据下可用（不可用可先 setModel）。
  if (!facts.modelAvailable) {
    return { resumable: false, code: "model_unavailable" };
  }

  return { resumable: true };
}
