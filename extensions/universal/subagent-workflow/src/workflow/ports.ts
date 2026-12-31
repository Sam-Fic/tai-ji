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
 * - deliverSettlement：WORKFLOW_RESULT_CUSTOM_TYPE + id=notifyId 幂等键 +
 *   collectKey:[runId] + rejected 单次重提；details 严格贴合 workflow-result producer
 *   schema（含 artifactsDir / runLogPath），content 携带错误原文 / 结果摘要或 spill 文件
 *   绝对路径，使 collect_results 返回文本即可供模型直接读取结果与诊断位置。
 */

import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  PENDING_REGISTER_ENTRY_TYPE,
  PENDING_RESUMED_KEY,
  PENDING_UNREGISTER_ENTRY_TYPE,
  WORKFLOW_RESULT_CUSTOM_TYPE,
} from "@zhushanwen/extension-protocol";
import { getDeliveryPort } from "@zhushanwen/pi-notify/delivery-port";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import {
  getModelConfigService,
  getSubagentService,
  type AgentCallOpts,
  type AgentResult,
  type ModelInfo,
} from "@zhushanwen/subagent-core";
import {
  WorkflowOpError,
  workflowRunLogPath,
  workflowRunSpillDir,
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
      // 本钩子是 run 终态 / 中断 / shutdown 统一清理边沿（id = runId）：releaseWorkflowRunEngines
      // 按 parentRunId 收割本 run 残留 task pi 进程（不影响同服务其它并发 run）。成员复用热池只在 interrupted 保留——
      // 同进程 resume 核实与续写可直接复用热池绑定，跨进程绑定由 run log 持久化 fold 重建；
      // 其余终态（completed / failed / cancelled 及其它非 interrupted reason）才清理成员池。
      const service = getSubagentService();
      if (reason !== "interrupted") {
        service?.clearWorkflowMemberReusePool(id);
      }
      service?.releaseWorkflowRunEngines(id, `pending-unregister:${reason}`);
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
      // [B5 冻结裁决③] fail-closed：service 缺席 / agent step 名缺失 / 查询异常均返回 false。
      // 按 frontier agent 步的 name 交 SubagentService.findRunningWorkflowMembers 判定在跑
      // 成员（成员绑定池 + 记录域存活态由服务侧单源查询）：跨 step revive 复用同成员时
      // record.stepIndex 仍是首派步号，本地按 stepIndex 过滤会漏检在跑同名成员。
      const names: string[] = [];
      for (const step of input.steps) {
        if (step.kind !== "agent") continue;
        if (typeof step.name !== "string" || step.name === "") return false;
        names.push(step.name);
      }
      if (names.length === 0) return true;
      const service = getSubagentService();
      if (service === null) return false;
      try {
        const runningIds = await service.findRunningWorkflowMembers(input.runId, names);
        return runningIds.length === 0;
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

/** 内联 result 摘要（原文或紧凑 JSON；无内联 result → undefined，spill 路径由 buildNotifyContent 直写 Result file 行）。 */
function resultSummaryOf(input: SettlementDeliveryInput): string | undefined {
  if (input.result === undefined) return undefined;
  if (typeof input.result === "string") return input.result;
  try {
    return JSON.stringify(input.result) ?? String(input.result);
  } catch {
    return String(input.result);
  }
}

/** 终局通知可读正文：首行保持既有契约，随后按需附错误原文 / 结果摘要 / spill 绝对路径，末尾附 run log 绝对路径。 */
function buildNotifyContent(
  input: SettlementDeliveryInput,
  outcomeWord: "done" | "failed" | "cancelled",
  artifactsDir: string,
  runLogPath: string,
  summary: string | undefined,
): string {
  const lines = [buildNotifyFirstLine(input.workflowName, outcomeWord)];
  if (input.error !== undefined) lines.push(`Error: ${input.error}`);
  if (input.result !== undefined && summary !== undefined) lines.push(`Result: ${summary}`);
  if (input.resultSpill !== undefined) {
    lines.push(`Result file: ${join(artifactsDir, input.resultSpill.ref)}`);
    lines.push(`Artifacts dir: ${artifactsDir}`);
  }
  lines.push(`Run log: ${runLogPath}`);
  return lines.join("\n");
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
  const envDataDir = process.env.TAIJI_AGENT_DATA_DIR;
  const dataDir = envDataDir !== undefined && envDataDir !== "" ? envDataDir : undefined;
  const artifactsDir = workflowRunSpillDir(input.mainSessionId, dataDir);
  const runLogPath = workflowRunLogPath(input.mainSessionId, input.runId, dataDir);
  const summary = resultSummaryOf(input);
  // resultSummary 不进 details（与 content 的 Result 段冗余）；完整结果 / 错误原文 / spill 与 run log
  // 绝对路径统一由 content 承载，UI 与模型单点从 content 读取。
  const details = {
    runId: input.runId,
    name: input.workflowName,
    status: "done" as const,
    reason: reasonWord,
    // SettlementDeliveryInput 不携带步骤数（B4 契约不含 steps 计数）；步骤轨迹与事件流
    // 位置经 details.runLogPath 下发，本字段保持契约必填位 0（不读整份 run log 反推）。
    traceLength: 0,
    notifyId,
    outcome: outcomeWord,
    artifactsDir,
    runLogPath,
    // errorCode 省略（无生产消费方依赖该字段）：完整错误原文经 content 的 Error 段下发，
    // 避免把长错误文本塞入错误码字段或对文本做硬截断。
  };
  const content = buildNotifyContent(input, outcomeWord, artifactsDir, runLogPath, summary);
  const envelope = {
    payload: {
      kind: "custom" as const,
      customType: WORKFLOW_RESULT_CUSTOM_TYPE,
      content,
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
