// src/execution/service/model-switch-wiring.ts
//
// [subagent-model-switch §7.2/§7.4] setModel 生产 deps 的三个通道实现（装配点 =
// subagent-service.setModel deps 闭包；实现独立成文件 = 壳装配段保持单行委托，
// 编排本体 model-switch.ts 只依赖注入范围不持有装配实现）。
//
//   - assertRunNotTerminalForSwitch：run 非终局判定（§7.2 步骤①附加校验）——直读
//     run-settled 帧判终局（findRunSettledEvent 具名单点）；
//   - assertRunNotRunningForSwitch：run 活跃判定（§7.2 步骤①附加校验，dmg-r2-2）——
//     scanRunJournal fold lifecycle === "running" 在零转发零写位拒绝；
//   - persistRunOverrideForSwitch：run 级覆盖持久化（步骤③写侧）——持有者路由单写者
//     （dmg-r2-1：进程内引擎驻留 run 改道引擎写者，仅非驻留落磁盘写门）；
//   - listAcceptedMemberRunIdsForSwitch：已受理成员清单（§7.4 全量切走的转发）；
//   - resolveMemberEnginePortForSwitch：成员到引擎的转发（U5 ResolveMemberEnginePort
//     生产实装）——与派发链同一裁决单点与窗口实例解析。

import type { SubagentRecordStore } from "../persistence/record-store.ts";
import {
  findRunSettledEvent,
  findWorkflow2RunSettledEvent,
  resolveRunEventJournal,
  scanRunJournal,
  workflow2JournalPathFor,
} from "../persistence/run-event-journal.ts";
import type { ModelOverride } from "../domain/record-model.ts";
import { isWorkflowRunId } from "../../workflow2/domain/ids.ts";
import { reduce } from "../../workflow2/domain/reduce.ts";
import { setModelOnResidentWorkflowRun } from "../../workflow2/engine/engine.ts";
import { appendWorkflowJournalEvent } from "../../workflow2/storage/journal-store.ts";
import type { EnginePort } from "../engine/port.ts";
import { resolveEngineRouteId } from "../engine/common/session-view-service.ts";
import { resolveWorkflowWindowEnginePort } from "../engine/routing.ts";
import { DEFAULT_ENGINE_ID } from "../engine/registry.ts";
import type { SetModelCapableEnginePort } from "./run-model-switch-aggregate.ts";

/**
 * run 级全切的成员清单扫描上限（collectRecordsByParentRunId 的 limit 位）。一个 run
 * 的成员数 = 已派发步骤数（脚本内 agent() 调用），量级远低于此值；取宽裕上限防极端
 * 长 run 被截断漏切——截断漏掉的成员收不到覆盖转发且不进聚合应答（静默漏切，违背
 * 全切语义）。
 */
export const MODEL_SWITCH_MEMBER_LIST_LIMIT = 500;

/**
 * workflow run 非终局检查（§7.2 步骤①附加校验——终局 fail-fast，§7.5「run 已终局」
 * 行）。终局判法 = 直读 run-settled 帧（findRunSettledEvent 具名单点——不变量
 * 「终局 ⟺ 事件流存在 run-settled 帧」，转移表构造性保证；run-state-evidence 同款
 * 直读先例，不经编排层 fold 派生视图）。存在终局帧即拒绝，outcome 从 run-settled
 * 帧载荷取（与 fold 的 terminalOutcome fromEvent 同源）；无终局帧 = 未终局，
 * interrupted（可 resume）/ missing 放行。磁盘扫描 IO → async，编排层步骤①
 * await（写入前拦截）。
 */
export async function assertRunNotTerminalForSwitch(runId: string): Promise<void> {
  const scan = await scanRunJournal(runId);
  if (scan.format === "wf2") {
    const settled = findWorkflow2RunSettledEvent(scan.events);
    if (settled === undefined) return;
    throw new Error(
      `workflow run 已终局（${settled.outcome ?? "settled"}），无后续步骤可应用模型覆盖，` +
        `不可切换（runId=${runId}）`,
    );
  }
  const settled = findRunSettledEvent(scan.events);
  if (settled === undefined) return;
  throw new Error(
    `workflow run 已终局（${settled.outcome ?? "settled"}），无后续步骤可应用模型覆盖，` +
      `不可切换（runId=${runId}）`,
  );
}

/**
 * workflow run 活跃检查（§7.2 步骤①附加校验——running fail-fast，dmg-r2-2）：
 * running 是确定性可判条件（scanRunJournal 共享 reduce() fold 唯一权威判读），必须
 * 在步骤①（零转发零写）拒绝——拖延到步骤③写门（run_already_running）时成员已在
 * 步骤②转发、内存覆盖已写，rejected 应答与副作用矛盾，且 journal 未写、重启后覆盖
 * 丢失成员被旧 argv 压回。写门 run_already_running 保留作 ①③ 间竞态兜底。legacy
 * run（非 wf2 词表，lifecycle 判定不适用）与 wf2 保守空流（文件缺失 / 读失败）放行
 * （与 assertRunNotTerminalForSwitch 同款保守读语义；竞态由写门兜底）。磁盘扫描
 * IO → async，编排层步骤① await（写入前拦截）。
 */
export async function assertRunNotRunningForSwitch(runId: string): Promise<void> {
  const scan = await scanRunJournal(runId);
  if (scan.format !== "wf2" || scan.events.length === 0) return;
  const view = reduce(scan.events);
  if (view.lifecycle !== "running") return;
  throw new Error(
    `workflow run 正在运行，模型切换被拒绝（未转发任何成员、未写任何状态）——活跃 run 的 ` +
      `journal 由引擎写者独占，热切请走引擎侧模型切换通道，或等 run 中断/结束后再切（runId=${runId}）`,
  );
}

/**
 * run 级模型覆盖持久化（setModel 步骤③写侧）：
 * - wf2 runId（isWorkflowRunId）：旧 `.record.jsonl` journal 已退役——持有者路由单写者
 *   （dmg-r2-1）：进程内引擎驻留 run（running / interrupted 在引擎内存表内，runtime.writer
 *   独家持 seq）先改道引擎写者（与 engine.setModel 内存分支同一写通道），仅非驻留
 *   run 落安全追加写门（进程内串行 + 跨进程锁 + 锁内重读分配 seq + lifecycle 收口——
 *   running/terminal 拒绝保留作 ①③ 竞态与跨进程形态兜底，承接的合法态 = 非驻留
 *   interrupted 预置续跑模型）；
 * - 旧 runId：既有 `.record.jsonl` journal `model-override` 事件（行为不变）。
 */
export async function persistRunOverrideForSwitch(runId: string, override: ModelOverride): Promise<void> {
  if (isWorkflowRunId(runId)) {
    const journalPath = workflow2JournalPathFor(runId);
    if (journalPath === undefined) {
      throw new Error(
        `workflow2 journal path not resolvable for ${runId}: rootSessionId anchor unbound (before initSession). ` +
          `Recovery: call setPiWorkflowRootSessionId(sid) at session_start, then retry setModel.`,
      );
    }
    // 持有者路由（dmg-r2-1）：写门（锁内重读磁盘分配 seq）对进程内引擎驻留 run 追加
    // 即第二写者（引擎 stale 内存游标下一帧必落同 seq → stream_corrupted）——驻留且
    // 归属同源改道引擎写者，仅非驻留 run 才落磁盘写门。
    if (
      await setModelOnResidentWorkflowRun(
        journalPath,
        runId,
        override.ref.provider,
        override.ref.modelId,
        override.thinkingLevel,
      )
    ) {
      return;
    }
    await appendWorkflowJournalEvent(journalPath, {
      type: "model.overridden",
      provider: override.ref.provider,
      modelId: override.ref.modelId,
      ...(override.thinkingLevel !== undefined ? { thinkingLevel: override.thinkingLevel } : {}),
    });
    return;
  }
  const { journal } = resolveRunEventJournal();
  await journal.append(runId, {
    type: "model-override",
    model: { provider: override.ref.provider, modelId: override.ref.modelId },
    ...(override.thinkingLevel !== undefined ? { thinkingLevel: override.thinkingLevel } : {}),
    ts: override.setAt,
  });
}

/**
 * run 级已受理成员 runId 全量清单（§7.4 全量切走的转发）：collectRecordsByParentRunId
 * 四源合并（内存 ∪ 磁盘重建 ∪ entry ∪ manifest）——全状态不过滤，「已受理」判据 =
 * 成员 record 已创建（P9 异步窗口内的调用已有 record）；**不做宿主侧存活预判**（进程
 * 存活事实的权威在引擎侧，宿主 record 状态只是派生视图——已退出成员由引擎 not-active
 * 应答承接，§7.4）。rootSessionFilter 口径与 queries.collectRecordsByParentRunId
 * 一致（sessionRootId → sessionId → undefined 兜底，会话隔离红线）。
 */
export function listAcceptedMemberRunIdsForSwitch(
  store: Pick<SubagentRecordStore, "collectRecordsByParentRunId">,
  rootSessionFilter: string | undefined,
  runId: string,
): string[] {
  return store
    .collectRecordsByParentRunId(runId, MODEL_SWITCH_MEMBER_LIST_LIMIT, rootSessionFilter)
    .map((r) => r.id);
}

/**
 * 成员到引擎的转发（U5 ResolveMemberEnginePort 生产实装）：成员 record 引擎留痕 →
 * 与派发链同一裁决单点（resolveEngineRouteId）+ 同一窗口实例解析——pi 成员窗口键
 * = parentRunId（与 routeWorkflowEngine 的 piEngine 注入同源，run-orchestration
 * resolveChatEnginePort 窗口感知形态）；非 pi 成员走 resolveWorkflowWindowEnginePort
 * （shared-service 引擎透传 registry）。切换命中的进程与派发进程同源。
 *
 * 三源查找（D3 缺陷五）：getMutable（内存）→ findLightById（文件扫描）→
 * findByIdManifestFallback（manifest 兜底——zcode 成员无子 session 文件不在扫描集、
 * settle 后出内存，bound 物化的 manifest 是其磁盘唯一载体；缺兜底 = 无码 plain Error
 * 误入聚合失败名单分型 readback 失败）。
 *
 * 解析失败（成员 record 三源全 miss / parentRunId 留痕缺失）throw → 聚合归失败名单，
 * 不中断其余成员（run-model-switch-aggregate 契约）。capability not-applicable 判定
 * **不在此拦**——聚合层预检先于引擎调用（§8 场景 7 步骤④），unsupported 引擎成员
 * 必须到达预检落 not-applicable（拦在这里会错位进失败名单）；仅对「native 位 +
 * setModel 方法缺席」的装配损坏 fail-fast（native 位与方法同源条件实装，该组合
 * 只能是集成 bug，归失败名单）。返回断言的安全侧即本检查：非 native 引擎的
 * setModel 永不被聚合调用（预检分支先行）。
 */
export function resolveMemberEnginePortForSwitch(
  store: Pick<SubagentRecordStore, "getMutable" | "findLightById" | "findByIdManifestFallback">,
  resolveChatEnginePort: (windowKey?: string) => EnginePort,
  memberRunId: string,
): SetModelCapableEnginePort {
  const record =
    store.getMutable(memberRunId) ??
    store.findLightById(memberRunId) ??
    store.findByIdManifestFallback(memberRunId);
  if (record === undefined) {
    throw new Error(`workflow 成员 record 不存在，无法转发模型切换（memberRunId=${memberRunId}）`);
  }
  const parentRunId = record.parentRunId;
  if (parentRunId === undefined) {
    throw new Error(
      `workflow 成员 record 缺少 parentRunId 留痕，无法解析引擎窗口（memberRunId=${memberRunId}）`,
    );
  }
  const engineId = resolveEngineRouteId(record, record.id);
  const port =
    engineId === DEFAULT_ENGINE_ID
      ? resolveChatEnginePort(parentRunId)
      : resolveWorkflowWindowEnginePort(parentRunId, engineId);
  if (port.capabilities().setModel === "native" && typeof port.setModel !== "function") {
    throw new Error(
      `engine '${engineId}' declares capabilities.setModel=native but exposes no ` +
        `setModel method (memberRunId=${memberRunId}) — integration bug, report this`,
    );
  }
  return port as SetModelCapableEnginePort;
}
