// src/execution/persistence/run-event-log.ts
//
// run 事件运行日志的统一读面（纯 workflow2 读面）。
//
// 为什么在这里：读面是持久化原语（路径推导 + 保守读 + 尾向折叠原语），消费方
// （`execution/persistence/run-state-evidence.ts`、`execution/service/workflow-dispatch.ts`、
// `execution/service/model-switch-wiring.ts`）本就在本层或上层——实现留在编排层会迫使
// 持久化层反向 import 编排层（execution → orchestration 值边）。依赖方向：本模块只
// import workflow2 存储层与 shared 词表，不 import 编排层。
//
// [Batch 3b legacy `.record.jsonl` 读面收缩] 旧格式（主机侧 run 记录流）读/写半边已随
// 一次性 purge 整体删除：本模块只读 workflow2 run log（`<sid>/workflow/runs/<runId>.jsonl`，
// 进程内锚定 mainSessionId 绑定的 session 存储树）。非 wf2 runId 一律按合法空流处理
//（旧 run 详情不再渲染——已裁决接受的降级口径）。
import { existsSync } from "node:fs";

import { getLogger } from "../../core/logger.ts";
import { isWorkflowRunId } from "../../workflow2/domain/ids.ts";
import type { WorkflowRunEvent as Workflow2RunEvent } from "../../workflow2/domain/types.ts";
import { readRunLogEvents, workflowRunLogPathIn } from "../../workflow2/storage/run-log-store.ts";
import type { WorkflowModelOverride } from "../../shared/run-event-contracts.ts";
// 模块锚 = 进程级当前 mainSessionId 绑定的 session 存储树 runs 目录
//（`<root>/<rootSid>/workflow/runs/`）。
import { listWorkflowRunsDirs, resolvePiWorkflowRunsDir } from "../assembly/workflow-state-root.ts";

const runLogLogger = getLogger("run-event-log");

/** wf2 读面失败留痕（每 runId/失败面至多一条 warn——不抛派发主链也不刷屏）。 */
const wf2ReadWarned = new Set<string>();

function warnWf2ReadOnce(key: string, message: string): void {
  if (wf2ReadWarned.has(key)) return;
  wf2ReadWarned.add(key);
  runLogLogger.warn(message);
}

/**
 * wf2 run log 路径解析：显式 runsDir 优先，缺省经进程锚 resolvePiWorkflowRunsDir()
 *（SessionBaselines.initSession 绑定 mainSessionId）。非 wf2 runId 或锚未绑定 → undefined
 *（调用方按保守空读处理，不向派发主链抛错）。
 */
export function workflow2RunLogPathFor(runId: string, runsDir?: string): string | undefined {
  if (!isWorkflowRunId(runId)) return undefined;
  if (runsDir !== undefined && runsDir !== "") return workflowRunLogPathIn(runsDir, runId);
  try {
    return workflowRunLogPathIn(resolvePiWorkflowRunsDir(), runId);
  } catch (err) {
    warnWf2ReadOnce(
      `path:${runId}`,
      `workflow run log path not resolvable for ${runId} (mainSessionId anchor unbound) — treating as empty: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

/**
 * wf2 run log 读结果：readOk 判别「合法空」与「读失败」——readOk=true 时 events
 * 为真实读取产物（文件缺失 / 非 wf2 runId / 锚未绑定 = 合法空流）；readOk=false =
 * 读失败（损坏/断档/IO，events 恒空）。负缓存类决策必须只对 readOk=true 的空流
 * 登记，读失败不得与真空流同判（同判会把该 run 的后续重建查询永久短路）。
 */
export type Workflow2RunEventsRead =
  | { readOk: true; events: readonly Workflow2RunEvent[] }
  | { readOk: false; events: readonly Workflow2RunEvent[] };

/**
 * wf2 run log 保守读（非 wf2 runId 恒空）：路径不可解/读失败（损坏/断档/IO）
 * → warn-once 留痕，不向派发主链抛错；读失败经 readOk=false 显式暴露给负缓存决策
 * 方。读取沿用 run-log-store 严格读（撕裂尾自愈、中段损坏/断档硬拒）。
 */
function readWorkflow2RunEventsDetailed(runId: string, runsDir?: string): Workflow2RunEventsRead {
  if (!isWorkflowRunId(runId)) return { readOk: true, events: [] };
  const path = workflow2RunLogPathFor(runId, runsDir);
  if (path === undefined) return { readOk: true, events: [] };
  if (!existsSync(path)) return { readOk: true, events: [] };
  try {
    return { readOk: true, events: readRunLogEvents(path) };
  } catch (err) {
    warnWf2ReadOnce(
      `read:${runId}`,
      `workflow run log read failed for ${runId} (${path}) — treating as empty: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { readOk: false, events: [] };
  }
}

/** 统一读面结果（只含事件流）。 */
export interface RunLogScan {
  events: readonly Workflow2RunEvent[];
}

/** 带读状态的结果（读失败显式暴露给负缓存决策方）。 */
export interface RunLogScanWithReadStatus extends RunLogScan {
  readOk: boolean;
}

/**
 * run log 统一读面：wf2 运行日志保守读（非 wf2 runId 恒合法空流）。
 * `runsDir` 缺省经进程锚推导。
 */
export async function scanRunLog(runId: string, runsDir?: string): Promise<RunLogScan> {
  const { events } = readWorkflow2RunEventsDetailed(runId, runsDir);
  return { events };
}

/**
 * run log 读状态扩展读面（覆盖重建负缓存的专用消费方）：readOk=false = 读失败
 *（跳过负缓存登记，下次重扫自然重试）。
 */
export async function scanRunLogWithReadStatus(
  runId: string,
  runsDir?: string,
): Promise<RunLogScanWithReadStatus> {
  const read = readWorkflow2RunEventsDetailed(runId, runsDir);
  return { events: read.events, readOk: read.readOk };
}

/**
 * wf2 事件流 → 最新模型覆盖记账值（路由 fold 语义：最新一条 `model.overridden`
 * 生效，无覆盖 undefined；尾向首条命中即返回）。
 */
export function latestWorkflow2ModelOverride(
  events: readonly Workflow2RunEvent[],
): WorkflowModelOverride | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type !== "model.overridden") continue;
    return {
      model: { provider: event.provider, modelId: event.modelId },
      ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
      ts: event.ts,
    };
  }
  return undefined;
}

/**
 * wf2 事件流 → 终局事件（`run.settled` 存在即终局；单终局不变量下至多一事件）。
 */
export function findWorkflow2RunSettledEvent(
  events: readonly Workflow2RunEvent[],
): Extract<Workflow2RunEvent, { type: "run.settled" }> | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type === "run.settled") return event;
  }
  return undefined;
}


/**
 * [C-P8 成员派发锚定] wf2 run 归属会话 id 解析（deps.getRunMainSessionId 装配本体）：
 * run.created 首事件的 mainSessionId（run 归属的权威记录字段）。两级解析：① 进程锚
 * 目录（常态命中——run 与进程同会话时代）；② 锚目录未命中再扫 session 存储树一级
 * 各 runs 目录（同进程切会话 /new|/resume 换锚后，在途 run 的运行日志仍在原归属
 * 会话树——枚举与启动收编链同源 listWorkflowRunsDirs）。
 *
 * 非 wf2 runId / 两级皆未命中 / 读失败（损坏、IO）→ undefined：调用方回落无 sid
 * 解析（既有行为），不向派发主链抛错；读失败 warn-once 留痕（与 wf2 保守读同通道）。
 */
export async function wf2RunMainSessionId(runId: string): Promise<string | undefined> {
  if (!isWorkflowRunId(runId)) return undefined;
  const anchored = readRunMainSessionIdFrom(workflow2RunLogPathFor(runId));
  if (anchored !== undefined) return anchored;
  for (const dir of await listWorkflowRunsDirs()) {
    const found = readRunMainSessionIdFrom(workflowRunLogPathIn(dir, runId));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 单个 run log 文件 → run.created 首事件 mainSessionId（文件缺位/读失败归 undefined，warn-once 留痕）。 */
function readRunMainSessionIdFrom(path: string | undefined): string | undefined {
  if (path === undefined || !existsSync(path)) return undefined;
  try {
    for (const event of readRunLogEvents(path)) {
      if (event.type === "run.created") return event.mainSessionId;
    }
  } catch (err) {
    warnWf2ReadOnce(
      `owner:${path}`,
      `workflow2 run owner lookup failed (${path}) — treating as unknown: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return undefined;
}
