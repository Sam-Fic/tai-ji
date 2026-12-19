// src/interface/command/subagents.ts
//
// /subagents 命令。薄壳——打开 list overlay（等同原 /subagents list [<id>]）。
// 同名 tool（批量派发入口，模型调用点）见 interface/tool/tool-subagents.ts——两者无共享状态、无调用关系。
//
// 解析：args[0] 直接作可选 <id>（聚焦该 record）。
// RPC 模式（taiji GUI）：解析 cancel/message/start action 直接执行，不打开 TUI。
// message/start 为 GUI 定向消息通道（设计 §3.3.3）：GUI 经 client.prompt 短路
// extension 命令（不经主 agent LLM），TUI 分支不消费这两个 verb（行为零变化）。

import * as path from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import {
  getSubagentMessageResultsDir,
  getSubagentService,
  writeAtomicFileSync,
} from "@zhushanwen/subagent-core";
import { resolveMainSessionId } from "../../session-lifecycle.ts";
import { getLogger } from "@zhushanwen/pi-extension-logger";

const logger = getLogger("subagents");
import type { SubagentService } from "@zhushanwen/subagent-core";
import { displayAgentName } from "@zhushanwen/subagent-core";
import { messageHandler, startHandler } from "@zhushanwen/subagent-core";
import { SUBAGENT_DIRECTIVE_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import { parseSubagentRpcCommand } from "./command-actions.ts";
import type { SubagentRpcAction } from "./command-actions.ts";
import { LIST_LIMIT } from "../tui/list-shared.ts";
import { createSubagentsView } from "../tui/list-view.ts";

// subagent-directive customType 经 extension-protocol 单源（与 shared/runtime 消费侧
// 同源；等值锁 = src/__tests__/contract.notify-custom-types.test.ts）。定向消息留痕
// 载体语义见下方 emitSubagentDirective 注释。

/** subagent-directive entry 的 details 形状（GUI 定向气泡渲染契约）。 */
export interface SubagentDirectiveDetails {
  subagentId: string;
  slug: string;
  /** 消息方向：'user' = 用户 → subagent 定向（当前唯一方向，命名预留双向扩展）。 */
  direction: "user";
}

/**
 * 定向消息留痕：向主 session 落 subagent-directive custom_message entry。
 *
 * 按主 agent streaming 状态分流 sendMessage options。pi sendCustomMessage
 * 实装（agent-session.js，1.0.0 复核同构）：isStreaming 且无 deliverAs 时默认 agent.steer()——会把
 * 定向消息注入正在运行的主 agent LLM turn，违反「不经主 agent LLM 直达 subagent」。
 * 故按调用时刻的权威 streaming 状态（ctx.isIdle()，与 sendCustomMessage 内部
 * isStreaming 判据精确互补，含 agent_end 后 retry/continuation 窗口）分流：
 * - streaming（isMainAgentIdle=false）：传 { deliverAs: "nextTurn" }——消息入（g4-allow: 交互注入——GUI 定向消息留痕分流，非结果语义通知）
 *   pi 内存 _pendingNextTurnMessages 队列，下个 turn 注入主 agent 上下文；不打断、
 *   不 steer 当前 turn。注意：该队列不落 entry，留痕延迟到下个 turn
 * - 非 streaming（isMainAgentIdle=true）：不传 options——立即 append entry 留痕
 *   + message_start/end 双发（renderer live 链路即时可见，现状行为）
 * 两者都不传 triggerTurn——不产生新 turn（§3.3.8「留痕 ≠ 处理」的结构性保证）；
 * display:false 使 pi TUI 不渲染该 entry（GUI 侧由 §3.3.3a 定向气泡通路渲染）。
 */
function emitSubagentDirective(
  pi: Pick<ExtensionAPI, "sendMessage">,
  details: SubagentDirectiveDetails,
  text: string,
  isMainAgentIdle: boolean,
): void {
  pi.sendMessage(
    {
      customType: SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
      content: text,
      display: false,
      details,
    },
    isMainAgentIdle ? undefined : { deliverAs: "nextTurn" }, // g4-allow: 交互注入——/subagents GUI 定向消息留痕，非结果语义（C-ext-19 禁令边界，见 emitSubagentDirective JSDoc）
  );
}

/** RPC cancel 执行体（行为等价拆分自 handler，复杂度治理）。 */
async function rpcCancel(
  service: SubagentService,
  subagentId: string,
  ctx: ExtensionCommandContext,
  requestId?: string,
): Promise<void> {
  try {
    const ok = service.cancel(subagentId);
    if (!ok) {
      // 未命中/已终局：经结果文件传回（renderer 乐观翻边需回滚），notify 照旧留横幅。
      writeMessageResultFile(requestId, resolveMainSessionId(ctx), {
        scope: "error",
        error: { code: "subagent_cancel_not_found", message: `Subagent ${subagentId} not found or already finished` },
      });
    } else {
      // 成功也写回执（rpcMessage 成功先例同款）：runtime consume 侧把「文件不存在」
      // 一律判回执缺失抛 handler_error——成功路径不写 = 确定性 handler_error（todo
      // subagent-cancel-receipt-race：取消效果达成但 5/5 复现回执缺失）。消费侧
      // 宽容读：scope:'ok' 即成功，无 error 载荷需求。
      writeMessageResultFile(requestId, resolveMainSessionId(ctx), { scope: "ok" });
    }
    ctx.ui.notify(
      ok ? `Cancelled subagent ${subagentId}` : `Subagent ${subagentId} not found or already finished`,
      ok ? "info" : "warning",
    );
  } catch (err) {
    // service.cancel 内部 assertReady 在 session_shutdown 并发 dispose 时会抛。
    // 失败经结果文件传回（prompt 通道不携带命令异常，真机实测）——renderer
    // cancelSubagent 依赖 rejection 回滚乐观翻边（吞错会让乐观 idle 假成功落地）。
    writeMessageResultFile(requestId, resolveMainSessionId(ctx), {
      scope: "error",
      error: { code: "subagent_cancel_failed", message: String(err) },
    });
  }
}

/**
 * 请求作用域结果文件写入（subagent-composer 2026-10-18）：client.prompt 对命令
 * handler 异常**不拒绝**（真机实测——异常被 pi 转为 UI notify，prompt 照常 resolve），
 * composer 投递路径的失败契约（toast + restoreSegments 恢复草稿）必须经结果文件传回。
 * 载体与 /subagent-model 通道同款（getSubagentMessageResultsDir，写后读、读后即删）。
 * requestId 缺省（手动 prompt / 旧调用方）= 无回执，跳过写入（runtime 侧读不到
 * 文件按通道失败处理——仅发生在带 --req 的新调用方，旧调用方 runtime 侧同样不带
 * 读取，互不干扰）。
 */
function writeMessageResultFile(
  requestId: string | undefined,
  mainSessionId: string,
  content: Record<string, unknown>,
): void {
  if (requestId === undefined || !/^[\w-]{1,128}$/.test(requestId) || !mainSessionId) return;
  const resultsFile = path.join(getSubagentMessageResultsDir(mainSessionId), `${requestId}.json`);
  try {
    writeAtomicFileSync(resultsFile, JSON.stringify(content));
  } catch (err) {
    logger.warn(`[subagents] result file write failed (runtime will report channel failure): ${String(err)}`, {
      resultsFile,
    });
  }
}

/** RPC message 执行体（行为等价拆分自 handler，复杂度治理）。 */
async function rpcMessage(
  pi: ExtensionAPI,
  service: SubagentService,
  subagentId: string,
  text: string,
  ctx: ExtensionCommandContext,
  requestId?: string,
): Promise<void> {
  // GUI 定向消息（设计 §3.3.3）：不经主 agent LLM 直达 subagent。
  // one-shot 首条 message 自动升级 chatMode 的机制在 messageHandler 内（勿在此重复）。
  try {
    const result = await messageHandler(service, {
      subagentId: subagentId,
      text,
    });
    // 留痕（§3.3.3）：成功派发后才留痕——失败时不留痕，GUI 按 toast 错误重发。
    // ctx.isIdle() 按调用时刻分流（streaming → nextTurn 队列延迟留痕，见
    // emitSubagentDirective JSDoc），保证任何时刻都不 steer 主 agent 当前 turn
    emitSubagentDirective(
      pi,
      { subagentId: result.subagentId, slug: result.slug, direction: "user" },
      text,
      ctx.isIdle(),
    );
    writeMessageResultFile(requestId, resolveMainSessionId(ctx), {
      scope: "ok",
      subagentId: result.subagentId,
      slug: result.slug,
    });
    ctx.ui.notify(`Message accepted to subagent ${result.slug} (${result.subagentId})`, "info");
  } catch (err) {
    // 失败经结果文件传回（scope:error → runtime 抛分型错误 → WS error envelope →
    // renderer composer 投递路径 toast + restoreSegments 恢复草稿）。prompt 通道本身
    // 不携带命令异常（resolve 语义，真机实测），notify 只达 TUI/横幅不达回执面。
    writeMessageResultFile(requestId, resolveMainSessionId(ctx), {
      scope: "error",
      error: { code: "subagent_message_failed", message: String(err) },
    });
  }
}

/** RPC start 执行体（行为等价拆分自 handler，复杂度治理）。 */
async function rpcStart(
  pi: ExtensionAPI,
  service: SubagentService,
  slug: string,
  task: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  // GUI 定向新建（设计 §3.3.3）：万物可续（modeless），start 无续聊参数——
  // 续聊资格由引擎 conversation 能力轴在 message 面把关。
  try {
    const result = await startHandler(
      service,
      {
        slug,
        task,
      },
      // RPC 命令无外层 AbortSignal（GUI 请求生命周期不映射到 subagent 取消——
      // start 是 detached 后台语义，取消走 /subagents cancel）
      undefined,
    );
    emitSubagentDirective(
      pi,
      { subagentId: result.subagentId, slug: result.slug, direction: "user" },
      task,
      ctx.isIdle(),
    );
    ctx.ui.notify(`Started subagent ${result.slug} (${result.subagentId})`, "info");
  } catch (err) {
    // 同 rpcMessage：失败沿 prompt 通道抛回，GUI 依赖 rejection 呈现失败。
    throw err;
  }
}

/**
 * RPC 模式（taiji GUI）：解析后的 action 分发执行，不打开 TUI。
 * 行为等价拆分自 handler（fallow 圈复杂度 21 > 15）：三个执行体
 * （cancel/message/start）各自成函数，本函数只做 switch 分发 +
 * usage notify + exhaustiveness 断言。
 */
async function executeRpcAction(
  pi: ExtensionAPI,
  service: SubagentService,
  parsed: SubagentRpcAction,
  ctx: ExtensionCommandContext,
): Promise<void> {
  switch (parsed.action) {
    case "cancel":
      await rpcCancel(service, parsed.subagentId, ctx, parsed.requestId);
      return;
    case "cancel-missing-id":
      ctx.ui.notify("Usage: /subagents cancel <id>", "warning");
      return;
    case "message":
      await rpcMessage(pi, service, parsed.subagentId, parsed.text, ctx, parsed.requestId);
      return;
    case "message-missing-args":
      // 错误可操作：指明缺什么 + 完整 usage（全局规则 16）
      ctx.ui.notify(
        parsed.missing === "subagentId"
          ? "Usage: /subagents message <subagentId> <text> — subagentId is missing"
          : "Usage: /subagents message <subagentId> <text> — text is missing",
        "warning",
      );
      return;
    case "start":
      await rpcStart(pi, service, parsed.slug, parsed.task, ctx);
      return;
    case "start-missing-args":
      ctx.ui.notify(
        parsed.missing === "slug"
          ? "Usage: /subagents start <slug> <task> — slug is missing"
          : "Usage: /subagents start <slug> <task> — task is missing",
        "warning",
      );
      return;
    case "noop":
      // 无 action 或未知 action：GUI 端已屏蔽此 command 入口，此处兜底
      ctx.ui.notify("View subagents in the composer task tray", "info");
      return;
    default: {
      // exhaustiveness 断言：未来新增 action verb 忘加 case 时 tsc 报错
      const _exhaustive: never = parsed;
      throw new Error(`Unhandled subagent RPC action: ${String(_exhaustive)}`);
    }
  }
}

/** 注册 /subagents 命令（= list overlay）。 */
export function registerSubagentsCommand(pi: ExtensionAPI): void {
  pi.registerCommand("subagents", {
    description: "Subagents: /subagents [<id>] | /subagents cancel <id>",
    getArgumentCompletions(prefix: string) {
      const trimmed = prefix.trimStart();
      const parts = trimmed.split(/\s+/).filter(Boolean);

      // 第一级：cancel 动词（带尾随空格，选中后继续补 record id）
      if (parts.length <= 1) {
        return [
          { label: "cancel", value: "cancel ", description: "Cancel a running subagent" },
        ].filter((opt) => opt.label.startsWith(trimmed.toLowerCase()));
      }

      // 第二级：cancel 后补全当前 session 的 record id
      if (parts[0] === "cancel") {
        try {
          const service = getSubagentService();
          if (!service) return null;
          // collectRecords 合并内存(running) + 磁盘重建 record，按 mainSessionId 过滤。
          // cancel 只对 running 有效，但全部列出便于用户辨认（终态 record 会被 service 拒绝）。
          const records = service.queries.collectRecords(LIST_LIMIT);
          if (records.length === 0) return null;
          return records.map((r) => ({
            label: r.id,
            value: r.id,
            description: `${displayAgentName(r.agent)} [${r.status}]`,
          }));
        } catch {
          // 拿不到运行时数据（service disposed 等）→ 静默降级，补全失败不影响 command
          return null;
        }
      }
      return null;
    },
    handler: async (argsStr: string, ctx: ExtensionCommandContext) => {
      const service = getSubagentService();
      if (!service) {
        ctx.ui.notify("subagents execution runtime not ready (session not started)", "error");
        return;
      }

      // ── RPC 模式（taiji GUI）：解析 action 直接执行，不打开 TUI ──
      // hasUI 在 TUI 和 RPC 都为 true，不能用于区分；用 ctx.mode === "rpc" 判定 GUI 通道。
      if (ctx.mode === "rpc") {
        await executeRpcAction(pi, service, parseSubagentRpcCommand(argsStr), ctx);
        return;
      }

      // ── print/json 模式（headless）：不可交互 ──
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/subagents requires interactive mode", "error");
        return;
      }

      // ── TUI 模式：打开 list overlay（原逻辑不变）──
      const args = argsStr.trim().split(/\s+/).filter(Boolean);
      await createSubagentsView(service, ctx.ui.theme, ctx, args[0]);
    },
  });
}
