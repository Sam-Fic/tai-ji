/**
 * workflow-next 引擎九端口兑现（WorkflowPorts 的 pi 宿主半边）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §5（操作）与 §6.4
 * （模型解析与回放）。与旧域先例的差异点逐条注明：
 * - resolveModel：不只断言目录（旧域 assertModelAvailable），而是经宿主现有解析
 *   服务整体裁决（canonical + scoped 白名单 + 目录 + 凭据 + 档位四象限）；selection
 *   缺省走 ctxModel 兜底，缺席抛 WorkflowOpError("model_unavailable")（B5 冻结裁决⑥）；
 *   **禁读 modelOverrides 内存表**（D7：宿主派发链不再读任何 run 级覆盖——本文件从不
 *   调 getModelOverride / 传 userOverride，解析输入只来自引擎固化的 selection）。
 * - dispatchAgent：生效模型由引擎固化在 input.model（step.started 已落盘），派发串 =
 *   `${provider}/${modelId}` 字面；不再有 inheritThinkingLevel 独立通道（档位在固化
 *   模型内）；usage 只迁原始计数（不迁 cost / totalTokens——D11 派生不落盘）。
 * - areFrontierStepsReleased：查询失败按「未释放」fail-closed 返回 false（B5 冻结裁决③，
 *   与旧域先例的「返回空集放行」相反）。
 * - deliverSettlement：平移旧域先例（WORKFLOW_RESULT_CUSTOM_TYPE + id=notifyId
 *   幂等键 + collectKey:[runId] + rejected 单次重提）；outcome 词表在信封 details 处
 *   适配（domain completed/failed/cancelled → 契约 outcome done/failed/cancelled、
 *   reason completed/failed/aborted）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  PENDING_REGISTER_ENTRY_TYPE,
  PENDING_RESUMED_KEY,
  PENDING_UNREGISTER_ENTRY_TYPE,
  WORKFLOW_RESULT_CUSTOM_TYPE,
} from "@zhushanwen/extension-protocol";
import { getDeliveryPort } from "@zhushanwen/pi-delivery-port";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import {
  getModelConfigService,
  getSubagentService,
  type AgentCallOpts,
  type AgentResult,
  type ModelInfo,
} from "@zhushanwen/subagent-core";
import {
  WorkflowOpError,
  type AgentDispatchInput,
  type AgentDispatchResult,
  type AgentStepOpts,
  type ModelSelection,
  type SettlementDeliveryInput,
  type StepOutcomeEnvelope,
  type TokenCounters,
  type WorkflowEffectRegistry,
  type WorkflowPorts,
} from "@zhushanwen/subagent-core/workflow";

import { processSlot } from "./assembly-slot.ts";
import { createEffectPort } from "./effect-registry.ts";

const logger = getLogger("workflow-next");

/** effect 两方法（hasEffect / runEffect）由 G4-2a 的内置注册表端口承接。 */
function effectPortOf(registry: WorkflowEffectRegistry): Pick<WorkflowPorts, "hasEffect" | "runEffect"> {
  return createEffectPort(registry);
}

/**
 * 沙箱 AgentStepOpts → Subagent 域 AgentCallOpts 的唯一映射点（旧域同名先例的
 * next 形态）。两个类型不共用（映射即隔离的证据面）。生效模型以引擎固化值整体覆写：
 * 脚本声明的 opts.model/thinkingLevel 已按 I8 优先级参与过固化，派发串必须与
 * step.started.model 一致（回放判据），不再二次走候选链。
 */
function toAgentCallOpts(opts: AgentStepOpts, model: ModelSelection): AgentCallOpts {
  const schema = opts.schema;
  if (schema !== undefined && (typeof schema !== "object" || schema === null || Array.isArray(schema))) {
    throw new Error(
      `agent step "${opts.name}" schema must be a JSON object when present (got ${typeof schema}); dispatch rejected`,
    );
  }
  return {
    prompt: opts.prompt,
    description: opts.name,
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    model: `${model.provider}/${model.modelId}`,
    ...(model.thinkingLevel !== undefined ? { thinkingLevel: model.thinkingLevel } : {}),
    ...(schema !== undefined ? { schema: schema as Record<string, unknown> } : {}),
  };
}

/** usage 原始计数换算（input/output 缺席归零；cacheRead/cacheWrite 缺席保持缺席；不迁 cost / totalTokens）。 */
function usageOf(usage: NonNullable<AgentResult["usage"]>): TokenCounters {
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  return {
    input,
    output,
    ...(usage.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
    ...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
  };
}

/** AgentResult → AgentDispatchResult 信封原料（失败以返回值表达，不抛）。 */
export function toDispatchResult(result: AgentResult): AgentDispatchResult {
  const ok = result.error === undefined;
  const envelope: StepOutcomeEnvelope = ok
    ? {
        ok: true,
        value: result.parsedOutput !== undefined ? result.parsedOutput : result.content,
        rawText: result.content,
      }
    : {
        ok: false,
        error: { code: result.failureKind ?? "step_failed", message: result.error ?? "dispatch failed" },
      };
  return {
    envelope,
    ...(result.subagentId !== undefined ? { subagentId: result.subagentId } : {}),
    ...(result.usage !== undefined ? { usage: usageOf(result.usage) } : {}),
  };
}

/** ModelInfo → ModelSelection（registry 全等条目，provider/id 为 canonical 原文）。 */
function toSelection(model: ModelInfo, thinkingLevel: string | undefined): ModelSelection {
  return {
    provider: model.provider,
    modelId: model.id,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
}

/** resolveModel 的 ctxModel 兜底失败文案（B5 冻结裁决⑥：可操作、零写入语义由引擎承接）。 */
function hostDefaultModelUnavailable(reason: string): WorkflowOpError {
  return new WorkflowOpError(
    "model_unavailable",
    `No host default model available for workflow steps (${reason}). Recovery: switch the main agent to a model with configured auth, or pass an explicit model.`,
    { reason: "model_unavailable" },
  );
}

/**
 * 组装九端口（幂等性归 assembly 的槽；本工厂每世代调用一次，端口闭包持有本世代 pi
 * 句柄经槽动态取用——reload 后旧引擎的端口边沿仍推进新世代宿主）。
 */
export function createWorkflowNextPorts(deps: {
  effectRegistry: WorkflowEffectRegistry;
}): WorkflowPorts {
  const effects = effectPortOf(deps.effectRegistry);
  const ports: WorkflowPorts = {
    workspace: () => process.cwd(),
    log: (level, message, data) => {
      if (level === "error") logger.error(`[workflow-next] ${message}`, data);
      else if (level === "warn") logger.warn(`[workflow-next] ${message}`, data);
      else logger.debug(`[workflow-next] ${message}`, data);
    },
    ...effects,
    resolveModel({ selection }) {
      const service = getModelConfigService();
      if (service === null) {
        throw new WorkflowOpError(
          "model_unavailable",
          "Model catalog unavailable: ModelConfigService is not initialized (before session_start). Recovery: retry after the session fully starts.",
          { reason: "model_unavailable" },
        );
      }
      if (selection === undefined) {
        // 缺省 = 宿主 ctxModel 兜底（session_start 注入 / model_select 刷新的会话缓存）；
        // 缓存缺席时宿主解析服务抛「No available model …」，映射为 model_unavailable 可操作文案。
        try {
          const resolved = service.resolveModel("", undefined, undefined);
          return toSelection(resolved.model, resolved.thinkingLevel);
        } catch (err) {
          throw hostDefaultModelUnavailable(err instanceof Error ? err.message : String(err));
        }
      }
      // 显式 selection：provider/modelId 字面进宿主解析服务（canonical 全等 + scoped
      // 白名单 + 目录 + 凭据 + 档位四象限——缺省最高档 / 不可用钳最高档都在服务内裁决）。
      // 只传 override 形参、不传 userOverride：modelOverrides 内存表整链不触达（D7）。
      const ref = `${selection.provider}/${selection.modelId}`;
      const resolved = service.resolveModel(
        "",
        {
          model: ref,
          ...(selection.thinkingLevel !== undefined ? { thinkingLevel: selection.thinkingLevel } : {}),
        },
        undefined,
      );
      return toSelection(resolved.model, resolved.thinkingLevel);
    },
    async dispatchAgent(input: AgentDispatchInput): Promise<AgentDispatchResult> {
      const service = getSubagentService();
      if (service === null) {
        return {
          envelope: {
            ok: false,
            error: {
              code: "service_unavailable",
              message:
                "workflow agent dispatch unavailable: subagent service not initialized (session_start assembly failed). Recovery: check extension startup logs, then re-issue the run.",
            },
          },
        };
      }
      const result = await service.executeWorkflowAgent(
        toAgentCallOpts(input.opts, input.model),
        input.runId,
        input.signal,
        undefined,
        undefined,
        input.stepIndex,
      );
      return toDispatchResult(result);
    },
    registerPending({ id, name, resumed }) {
      withPi(slotPi(), "pending:register", (active) => {
        active.events.emit(PENDING_REGISTER_ENTRY_TYPE, {
          id,
          type: "workflow",
          name,
          ...(resumed === true ? { [PENDING_RESUMED_KEY]: true } : {}),
        });
      });
    },
    unregisterPending(id, reason) {
      // 本钩子是 run 终态 / 中断 / shutdown 统一清理边沿（id = runId）：同步释放该 run 的
      // 成员复用内存缓存（纯内存 Map 删除不抛；resume 时 lookup 会从 run log 自动 fold 重建）。
      getSubagentService()?.clearWorkflowMemberReusePool(id);
      // 单写者：与 registerPending 对称，本端口只发事件，落盘归 pending-notifications
      // 的 PENDING_UNREGISTER 监听器（id 活跃性判重 + REASON_STATUS_MAP 映射——四词表
      // interrupted/completed/failed/cancelled 已登记，reason 直传）。
      withPi(slotPi(), "pending:unregister emit", (active) => {
        active.events.emit(PENDING_UNREGISTER_ENTRY_TYPE, { id, reason });
      });
    },
    deliverSettlement(input: SettlementDeliveryInput): boolean {
      return deliverSettlement(input);
    },
    areFrontierStepsReleased: async (input) => {
      // [B5 冻结裁决③] 与旧域先例（空集放行）相反：service 缺席 / 查询异常按
      // 「未释放」fail-closed 返回 false——resume 的 frontier 事实查询失败不得放行重派
      //（重派撞派发链会把断点步打永久 failed；零写入拒绝后，释放完成重发 resume 即可）。
      //
      // [P1-5] 只对 kind === "agent" 的 frontier 查子代理表（effect frontier 无子代理直接放行）；
      // 不再按 name 经复用池猜绑定（step.started 不带 subagentId，旧名绑定会误绑更早 attempt）。
      // 子代理记录真实字段（SubagentView / SubagentState，非 origin.parentRunId——origin 是字符串
      // "workflow" | "tool"）：parentRunId 与 stepIndex 均为顶层字段；记录本身无 attempt 字段，
      // 故按 (parentRunId, stepIndex) 归组后取 startedAt 最大（turnIndex 次之）的记录代表最近一次
      // attempt（新建 attempt 产生新记录；同记录 revive 续写时其 status 即最新回合态）。
      // 存活判据 = 域占用谓词 `status === "running" && stopReason === undefined`（带停因的 running
      // 为已落定展示态，不算在途）。记录缺 stepIndex（存量/tool 来源）不与 frontier 步关联。
      const agentSteps = input.steps.filter((step) => step.kind === "agent");
      if (agentSteps.length === 0) return true;
      const service = getSubagentService();
      if (service === null) return false;
      try {
        const records = service.queries.collectRecordsByParentRunId(input.runId, Number.MAX_SAFE_INTEGER);
        for (const step of agentSteps) {
          const candidates = records
            .filter((rec) => rec.parentRunId === input.runId && rec.stepIndex === step.stepIndex)
            .sort((a, b) => (b.startedAt - a.startedAt) || ((b.turnIndex ?? 0) - (a.turnIndex ?? 0)));
          const latest = candidates[0];
          if (latest === undefined) continue;
          if (latest.status === "running" && latest.stopReason === undefined) return false;
        }
        return true;
      } catch (err) {
        logger.warn("[workflow-next] frontier release query failed — treated as NOT released (fail-closed)", {
          runId: input.runId,
          reason: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    },
  };
  return ports;
}

// ── 内部工具 ─────────────────────────────────────────────────────────────────

/** 槽内 pi 句柄（reload 世代语义：端口闭包经槽动态取用，不用创建期闭包快照）。 */
function slotPi(): ExtensionAPI | undefined {
  return processSlot().pi;
}

/**
 * pi 句柄 stale 防御的 best-effort 执行（旧域同名先例平移）：旧装配对已替换
 * session 的触碰留痕不冒泡。
 */
function withPi<T>(pi: ExtensionAPI | undefined, label: string, fn: (active: ExtensionAPI) => T): T | undefined {
  if (pi === undefined) {
    logger.warn(`[workflow-next] ${label} skipped: pi handle not bound (before session_start)`);
    return undefined;
  }
  try {
    return fn(pi);
  } catch (err) {
    logger.warn(`[workflow-next] ${label} failed (best-effort)`, { reason: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/** 终局通知 content 首行（与既有通知契约同族；outcome 用契约词）。 */
function buildNotifyFirstLine(workflowName: string, outcomeWord: "done" | "failed" | "cancelled"): string {
  return `Workflow '${workflowName}' finished: ${outcomeWord}`;
}

/** 领域终局 → 通知契约词表（details.outcome / details.reason 两字段的一次性映射点）。 */
function outcomeWordsOf(outcome: SettlementDeliveryInput["outcome"]): {
  outcomeWord: "done" | "failed" | "cancelled";
  reasonWord: "completed" | "failed" | "aborted";
} {
  switch (outcome) {
    case "completed":
      return { outcomeWord: "done", reasonWord: "completed" };
    case "failed":
      return { outcomeWord: "failed", reasonWord: "failed" };
    case "cancelled":
      return { outcomeWord: "cancelled", reasonWord: "aborted" };
  }
}

/**
 * 终局通知投递（旧域 deliverSettlement 平移）：notifyId 幂等键（wf-done:<runId>，
 * 首投与补投同键）+ collectKey:[runId]（collect 挂起判定的债权键）；rejected 未登记
 * 受理 → 立即单次重提原 envelope，再 rejected → false 交生命周期对账边沿按同幂等键补投。
 * accepted（已受理）与 swallowed（幂等判重）都算已交付。
 */
function deliverSettlement(input: SettlementDeliveryInput): boolean {
  const { outcomeWord, reasonWord } = outcomeWordsOf(input.outcome);
  const notifyId = input.notifyId;
  const details = {
    runId: input.runId,
    name: input.workflowName,
    status: "done" as const,
    reason: reasonWord,
    // 步骤数不可从 SettlementDeliveryInput 派生（B4 契约不含 steps 计数）；权威轨迹 =
    // run log（runLogPath 字段经 G5-3 读面下发），本字段仅为契约必填位。
    traceLength: 0,
    notifyId,
    outcome: outcomeWord,
    ...(input.error !== undefined ? { errorCode: input.error } : {}),
  };
  const envelope = {
    payload: {
      kind: "custom" as const,
      customType: WORKFLOW_RESULT_CUSTOM_TYPE,
      content: buildNotifyFirstLine(input.workflowName, outcomeWord),
      display: true,
      details,
    },
    id: notifyId,
  };
  const port = getDeliveryPort();
  if (port === undefined) {
    // 端口缺席 = 未受理：对账边沿（session_start / agent_settled / 切回）按同幂等键补投。
    logger.warn("[workflow-next] delivery port not bound — settlement notify not delivered (notify reconcile edge will re-deliver)", {
      runId: input.runId,
      notifyId,
    });
    return false;
  }
  const result = port.deliver(envelope, { collectKey: [input.runId] });
  if (result.kind === "rejected") {
    // 处置阶梯①：立即单次重提原 envelope（同幂等键；rejected 未登记受理，重提合法）。
    const retryPort = getDeliveryPort();
    const retry = retryPort?.deliver(envelope, { collectKey: [input.runId] });
    if (retry === undefined || retry.kind === "rejected") {
      logger.warn(
        "[workflow-next] settlement notify rejected twice; recovery handed to the notify reconcile edge (session_start / agent_settled / resume)",
        { runId: input.runId, notifyId, outcome: input.outcome },
      );
      return false;
    }
  }
  return true;
}
