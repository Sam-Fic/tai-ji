/**
 * 静态 DAG 蓝图入口：scriptSource → WorkflowStaticDag | undefined。
 *
 * 上层（runtime 投影 / engine 视图）在 run 加载时调用一次并把结果挂在 run 级状态上，
 * 视图派生只透传——禁止在每次状态变更的派生路径上全量 acorn.parse。
 * 解析失败（parse_failed / unsupported）与 scriptSource 缺席如实返回 undefined：
 * 静态骨架是增强视图而非运行事实，缺席 = 渲染层回落列表，不造半个错误蓝图。
 */

import type { WorkflowStaticDag } from "@zhushanwen/extension-protocol/workflow-contract";
import { parseWorkflowDag } from "./workflow-dag-parser.ts";

export function parseStaticDag(scriptSource: unknown): WorkflowStaticDag | undefined {
  if (typeof scriptSource !== "string" || scriptSource.length === 0) return undefined;
  const result = parseWorkflowDag(scriptSource);
  if (!result.ok) return undefined;
  return result.dag;
}
