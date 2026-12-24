// src/execution/persistence/run-event-log.ts
//
// workflow run log 的统一读面（新域 run log：`<sid>/workflow/runs/<runId>.jsonl`）。
//
// 为什么在这里：读面是持久化原语（路径推导 + 保守读），消费方
// （`execution/service/workflow-dispatch.ts` 的成员复用绑定折叠、`run-state-evidence.ts`
// 的终局证据）本就在本层或上层——实现留在编排层会迫使持久化层反向 import 编排层。
// 依赖方向：本模块只 import 新域 workflow 的 domain/persistence 叶子模块，不 import 编排层。
import { existsSync } from "node:fs";
import { join } from "node:path";

import { getLogger } from "../../core/logger.ts";
import { isWorkflowRunId } from "../../workflow/domain/ids.ts";
import type { WorkflowRunEvent } from "../../workflow/domain/events.ts";
import { readRunLogEvents } from "../../workflow/persistence/run-log-store.ts";
// 模块锚 = 进程级当前 mainSessionId 绑定的 session 存储树 runs 目录
//（`<root>/<rootSid>/workflow/runs/`）。
import { listWorkflowRunsDirs, resolvePiWorkflowRunsDir } from "../assembly/workflow-state-root.ts";

const runLogLogger = getLogger("run-event-log");

/** 读面失败留痕（每 runId/失败面至多一条 warn——不抛派发主链也不刷屏）。 */
const readWarned = new Set<string>();

function warnReadOnce(key: string, message: string): void {
  if (readWarned.has(key)) return;
  readWarned.add(key);
  runLogLogger.warn(message);
}

/**
 * run log 路径解析：显式 runsDir 优先，缺省经进程锚 resolvePiWorkflowRunsDir()
 *（SessionBaselines.initSession 绑定 mainSessionId）。非法 runId 或锚未绑定 → undefined
 *（调用方按保守空读处理，不向派发主链抛错）。
 */
function runLogPathFor(runId: string, runsDir?: string, dataDir?: string): string | undefined {
  if (!isWorkflowRunId(runId)) return undefined;
  let dir: string;
  if (runsDir !== undefined && runsDir !== "") {
    dir = runsDir;
  } else {
    try {
      dir = resolvePiWorkflowRunsDir(undefined, dataDir);
    } catch (err) {
      warnReadOnce(
        `path:${runId}`,
        `workflow run log path not resolvable for ${runId} (mainSessionId anchor unbound) — treating as empty: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }
  return join(dir, `${runId}.jsonl`);
}

/** 统一读面结果（只含事件流）。 */
export interface RunLogScan {
  events: readonly WorkflowRunEvent[];
}

/**
 * run log 统一读面：新域运行日志保守读（非法 runId 恒合法空流）。
 * 路径不可解 / 文件缺失 / 读失败（损坏/断档/IO）→ 合法空流（读失败 warn-once 留痕），
 * 不向派发主链抛错。`runsDir` 缺省经进程锚推导。
 */
export async function scanRunLog(runId: string, runsDir?: string): Promise<RunLogScan> {
  const path = runLogPathFor(runId, runsDir);
  if (path === undefined || !existsSync(path)) return { events: [] };
  try {
    return { events: readRunLogEvents(path) };
  } catch (err) {
    warnReadOnce(
      `read:${runId}`,
      `workflow run log read failed for ${runId} (${path}) — treating as empty: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { events: [] };
  }
}

/** 单个 run log 文件 → run.created 首事件 mainSessionId（缺位/读失败归 undefined）。 */
function readRunMainSessionIdFrom(path: string | undefined): string | undefined {
  if (path === undefined || !existsSync(path)) return undefined;
  try {
    for (const event of readRunLogEvents(path)) {
      if (event.type === "run.created" && event.mainSessionId !== "") return event.mainSessionId;
    }
  } catch (err) {
    warnReadOnce(
      `owner:${path}`,
      `workflow run owner lookup failed (${path}) — treating as unknown: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return undefined;
}

/**
 * run 归属会话 id 解析（deps.getRunMainSessionId 装配本体）：读 run.created 首帧
 * mainSessionId。两级解析：① 进程锚目录；② 未命中再扫 session 存储树一级各 runs 目录
 * （进程切会话换锚后，在途 run 日志仍在原归属会话树）。非合法 runId / 未命中 / 读失败
 * 返回 undefined（调用方回落当前会话解析档位表），不抛进派发主链。
 */
export async function workflowRunMainSessionId(
  runId: string,
  dataDir?: string,
): Promise<string | undefined> {
  if (!isWorkflowRunId(runId)) return undefined;
  const anchored = readRunMainSessionIdFrom(runLogPathFor(runId, undefined, dataDir));
  if (anchored !== undefined) return anchored;
  try {
    for (const dir of await listWorkflowRunsDirs(dataDir)) {
      const found = readRunMainSessionIdFrom(join(dir, `${runId}.jsonl`));
      if (found !== undefined) return found;
    }
  } catch (err) {
    warnReadOnce(
      `owner-scan:${runId}`,
      `workflow runs dir scan failed for owner lookup of ${runId} — treating as unknown: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return undefined;
}
