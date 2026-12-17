/**
 * b7-probe-ext.ts — B7 探针专用辅助 pi 扩展（探针资产，非产品实现；仅被
 * b7-origin-revoke-lifecycle.mjs 经 --extension 装载）。
 *
 * 职责：把 pi 内不可从 RPC 直达的面暴露成机器可读出口——
 * - probe_workflow_gate 工具：Origin Gate 四面事实（默认 list 隐藏 / includeWorkflow
 *   可见 / subagent_message 硬拒）经真实 SubagentService + 真实 core handler 采集；
 * - probe_nav 命令：ctx.navigateTree（树导航 = 桌面撤回/编辑信令与裸 pi 同路），
 *   返回 {cancelled} —— running 态被 session_before_tree 门取消、中断后放行的观测面；
 * - probe_reload 命令：ctx.reload()（session_shutdown(reload) + session_start(reload)）
 *   的唯一 RPC 触发点。
 * （原 probe_reconcile 命令随 workflow-notify-reconcile.ts 孤儿模块删除退役：
 *   workflow 域通知对账现由 lifecycle 的 engine redeliverSettlement 链承接，
 *   三边沿 = session_start / agent_settled / 切回。）
 *
 * 机器可读通道 = ctx.ui.notify（RPC 模式产出 extension_ui_request 事件，探针解析）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// 探针扩展位于 scripts/probes/（仓内但非 workspace 包目录）：包名 specifier 不在
// 该目录的解析链上 → 相对路径直引仓内包源（显式 .ts；与仓内 TS 源码同树）。
import { getSubagentService } from "../../../packages/subagent-core/src/index.ts";
// subagent-actions-core 非 package exports 子径 → 同款相对路径直引。
import { listHandler, messageHandler } from "../../../packages/subagent-core/src/execution/assembly/subagent-actions-core.ts";

/** 列表返回上限（探针只关心门禁差异，不翻全量历史）。 */
const LIST_LIMIT = 50;

/** 单项列表的最小投影（JSON 通道瘦身；origin/parentRunId 是 gate 断言键）。 */
type ItemProjection = {
	subagentId: string;
	state: string;
	status: string;
	origin?: string;
	parentRunId?: string;
};

function projectItems(result: unknown): ItemProjection[] {
  // ListHandlerResult 形状 = { response: { running, items } }（subagent-actions-core）。
  const items = ((result as { response?: { items?: Array<Record<string, unknown>> } }).response?.items
		?? (result as { items?: Array<Record<string, unknown>> }).items
		?? []) as Array<Record<string, unknown>>;
  return items.map((item) => ({
    subagentId: String(item.subagentId ?? ""),
    state: String(item.state ?? ""),
    status: String(item.status ?? ""),
    ...(typeof item.origin === "string" ? { origin: item.origin } : {}),
    ...(typeof item.parentRunId === "string" ? { parentRunId: item.parentRunId } : {}),
  }));
}

export default function b7ProbeExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "probe_workflow_gate",
    label: "Probe Workflow Gate",
    description: "B7 probe: collect Origin Gate facts via the real SubagentService handlers.",
    parameters: Type.Object({}),
    async execute() {
      const service = getSubagentService();
      if (service === null) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: "service unavailable" }) }] };
      }
      // 默认面（含已完结——成员在 run 终局后仍可断言过滤）；显式放行面对照。
      const defaultList = listHandler(service, { includeFinished: true, limit: LIST_LIMIT });
      const includeList = listHandler(service, { includeFinished: true, includeWorkflow: true, limit: LIST_LIMIT });
      const debug = {
        rawAllInclude: service.queries.collectRecords(LIST_LIMIT, "all", true).length,
        rawAllDefault: service.queries.collectRecords(LIST_LIMIT, "all", false).length,
        rawRunningInclude: service.queries.collectRecords(LIST_LIMIT, "running", true).length,
      };
      const defaultItems = projectItems(defaultList);
      const includeItems = projectItems(includeList);
      // workflow 成员识别 = 列表差集（默认过滤是 gate 的行为本身：origin 过滤在
      // collectRecords 已生效——default 排除、include 放行；list item 的 origin 元数据
      // 字段在 getFullRecord 合并路径丢失，不作为识别键）。
      const defaultIds = new Set(defaultItems.map((item) => item.subagentId));
      const workflowMembers = includeItems.filter((item) => !defaultIds.has(item.subagentId));
      const hiddenByDefault = workflowMembers.length > 0 && workflowMembers.every((member) => !defaultIds.has(member.subagentId));
      let message: { rejected: boolean; message: string };
      const firstMember = workflowMembers[0];
      if (firstMember === undefined) {
        message = { rejected: false, message: "no workflow member visible with includeWorkflow:true" };
      } else {
        try {
          await messageHandler(service, { subagentId: firstMember.subagentId, text: "b7 probe ping" });
          message = { rejected: false, message: "message accepted (gate missing)" };
        } catch (err) {
          message = { rejected: true, message: err instanceof Error ? err.message : String(err) };
        }
      }
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            defaultCount: defaultItems.length,
            includeCount: includeItems.length,
            workflowMembers,
            hiddenByDefault,
            message,
            debug,
            includeItemsRaw: includeItems,
          }),
        }],
      };
    },
  });

  pi.registerCommand("probe_nav", {
    description: "B7 probe: navigate the session tree to the given entry id and report {cancelled}",
    handler: async (args, ctx) => {
      const targetId = args.trim();
      try {
        const result = await ctx.navigateTree(targetId);
        ctx.ui.notify(`PROBE_NAV ${JSON.stringify({ targetId, cancelled: result.cancelled === true })}`, "info");
      } catch (err) {
        ctx.ui.notify(`PROBE_NAV ${JSON.stringify({ targetId, error: err instanceof Error ? err.message : String(err) })}`, "error");
      }
    },
  });

  pi.registerCommand("probe_reload", {
    description: "B7 probe: reload the extension runtime (session_shutdown(reload) + session_start(reload))",
    handler: async (_args, ctx) => {
      // reload 后旧实例的 ctx/ui 已失效（notify 静默丢失）——完成信号由
      // /probe_ping 在新 runtime 上应答（探针轮询该 ack）。
      ctx.ui.notify("PROBE_RELOAD_BEGIN", "info");
      await ctx.reload();
    },
  });

  pi.registerCommand("probe_ping", {
    description: "B7 probe: liveness ping on the current extension runtime",
    handler: async (_args, ctx) => {
      ctx.ui.notify("PROBE_PING ok", "info");
    },
  });
}
