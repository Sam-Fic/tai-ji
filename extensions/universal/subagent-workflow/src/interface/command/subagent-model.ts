// src/interface/command/subagent-model.ts
//
// /subagent-model 命令——chat 域子代理模型切换的宿主触达通道消费端
// （subagent-model-switch §7.1.1 通道，U6；workflow run 级切换归 workflow_control
// setModel，不经本命令）。内部 RPC 命令：runtime 网关适配器经
// client.prompt("/subagent-model <单行JSON>") 短路本 handler（不经主 agent LLM，
// pi _tryExecuteExtensionCommand 主路径对 / 前缀先行执行）。
//
// 通道契约（§7.1.1 四要素）：
// - 载荷 = 单行 JSON {requestId, subagentId, provider, modelId, thinkingLevel?}；
// - 执行 = 本进程直调宿主 setModel 编排（service.setModel，§7.2 单一三步）；
// - 回执 = 一切结果（SetModelReply 两 scope / 错误 envelope）写结果文件
//   `<root>/<rootSid>/subagents/model-switch/<requestId>.json` 后正常返回——**全程不抛**；
//   runtime 出站点在 handler 返回后读文件一次（写后读，无轮询无监视）。
// - 结果文件承载 core SetModelReply 形状（scope 判别）——extension 不依赖
//   @taiji/shared，wire 三形态映射归 runtime 适配器（依赖方向的唯一合法位置）。
//
// TUI 分支不存在：本命令是 GUI 通道专用内部命令，非交互入口（照 /subagents RPC
// verb 的 GUI 屏蔽先例，TUI 手敲仅得指引提示）。

import * as path from "node:path";

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import {
  getSubagentModelSwitchResultsDir,
  getSubagentService,
  writeAtomicFileSync,
} from "@zhushanwen/subagent-core";
import type { ModelSwitchTarget, SetModelReply } from "@zhushanwen/subagent-core";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";

const logger = getLogger("subagents");

/**
 * requestId 文件名白名单：`[\w-]{1,128}`（与 core record id 白名单同式——防路径穿越；
 * 生产源 = runtime randomUUID，字符集 ⊆ 白名单，本式仅防御畸形通道输入）。
 */
const REQUEST_ID_PATTERN = /^[\w-]{1,128}$/;

/** 错误 envelope 形状（结果文件内的失败承载；code 值域 = 本文件错误分型常量族）。
 *  scope: "error" = 网关 mapResultFileToWireReply 的分派判别键（D3-A4 缺陷修复：
 *  缺 scope 时域内失败被「scope 未知」通道错误吞掉，真实 code/recovery 丢失）。 */
interface SubagentModelEnvelope { // oe-exempt:20261006:framework:通道结果信封契约形状（单命令单载体，单实现常态）
  scope: "error";
  error: { code: string; message: string; recovery: string };
}

/** /subagent-model 命令的依赖注入点（注册点装配生产实现，单测注入桩）。 */
export interface SubagentModelCommandDeps { // oe-exempt:20261006:framework:命令 handler 依赖注入点（注册点装配，单实现常态）
  /** 宿主 setModel 编排单例（session_start 前 null——envelope 分型承接）。 */
  getService: () => ReturnType<typeof getSubagentService>;
  /**
   * 根会话 id（信箱分区键）：[session-store-layout-inversion D2/D3] 信箱落
   * `<root>/<rootSid>/subagents/model-switch/`——宿主进程当前 session id
   * （pi SDK ctx.sessionManager.getSessionId()），与 records/sessions 同树。
   */
  resolveMainSessionId: () => string;
}

/** 载荷解析三态（显式判别：无 requestId = 无法命名结果文件，与字段校验失败分流）。 */
type ParsedPayload =
  | { ok: true; requestId: string; payload: SubagentModelPayload }
  | { ok: false; requestIdMissing: true }
  | { ok: false; requestIdMissing: false; requestId: string; validationMessage: string };

/** 载荷结构（wire 契约 §7.1.1：subagentId 必填，provider/modelId 必填；workflow run 级
 *  切换归 workflow_control setModel，不走本通道）。字段经逐项 typeof 抽取组装。 */
interface SubagentModelPayload { // oe-exempt:20261006:framework:通道载荷契约形状（单命令单载体，单实现常态）
  requestId: string;
  subagentId?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

/** 非空字符串字段抽取（undefined = 缺失或类型不符，二者同判缺失）。 */
function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * 解析单行 JSON 载荷（§7.1.1 要素 1）。requestId 缺失/非法 → requestIdMissing（无法
 * 命名结果文件，本侧零回执——runtime 出站点超时路径承接通道失败，仅日志留痕）；
 * 其余字段校验失败在 requestId 在场时落 envelope（invalid_payload 分型）。
 */
function parsePayload(argsStr: string): ParsedPayload {
  let raw: unknown;
  try {
    raw = JSON.parse(argsStr.trim());
  } catch {
    return { ok: false, requestIdMissing: true };
  }
  if (typeof raw !== "object" || raw === null) return { ok: false, requestIdMissing: true };
  return parsePayloadObject(raw);
}

/**
 * 已解析对象的载荷解析（命令路与桥接路共用的同一字段抽取/校验面）：桥接 params
 * 本就是对象（runtime 直传解码后原文，无单行 JSON 环节），经本函数与命令路共享
 * requestId 白名单 + 必填字段校验 + recordId 兼容读。
 */
export function parsePayloadObject(raw: unknown): ParsedPayload {
  const obj = raw as Record<string, unknown>;
  const requestId = nonEmptyString(obj.requestId);
  if (requestId === undefined || !REQUEST_ID_PATTERN.test(requestId)) {
    return { ok: false, requestIdMissing: true };
  }
  const payload: SubagentModelPayload = {
    requestId,
    // [Batch A 兼容读] 旧 runtime 载荷键 recordId（新键 subagentId；写侧只写新键）
    subagentId: nonEmptyString(obj.subagentId) ?? nonEmptyString(obj.recordId),
    provider: nonEmptyString(obj.provider),
    modelId: nonEmptyString(obj.modelId),
    thinkingLevel: nonEmptyString(obj.thinkingLevel),
  };
  const validationMessage = validatePayload(payload);
  if (validationMessage !== undefined) {
    return { ok: false, requestIdMissing: false, requestId, validationMessage };
  }
  return { ok: true, requestId, payload };
}

/** 载荷字段校验（requestId 之外的域内畸形 → envelope invalid_payload 的 message 文案）。 */
function validatePayload(payload: SubagentModelPayload): string | undefined {
  if (payload.subagentId === undefined) {
    return "payload 缺 subagentId（chat 域子代理 id；workflow run 级切换用 workflow_control setModel）";
  }
  if (payload.provider === undefined) {
    return "payload 缺 provider（canonical ref 的 provider 段）";
  }
  if (payload.modelId === undefined) {
    return "payload 缺 modelId（canonical ref 的 modelId 段）";
  }
  return undefined;
}

/**
 * 结果文件写入（唯一出站原语，永不抛）：writeAtomicFileSync（tmp+rename，防 runtime
 * 读到半文件）+ 目录递归建。写失败 = 通道回执丢失（runtime 超时路径承接），日志留痕。
 */
function writeResultFile(resultsFile: string, content: string): void {
  try {
    writeAtomicFileSync(resultsFile, content);
  } catch (err) {
    logger.warn(`[subagent-model] result file write failed (runtime will report channel timeout): ${toErrorMessage(err)}`, {
      resultsFile,
    });
  }
}

/** 提取引擎分型错误码（EngineError 载荷 .code——分型值域校验交由 runtime 侧）。 */
function errorCodeOf(err: unknown): string | undefined {
  // `in` 收窄（TS 4.9+）：Error & Record<"code", unknown>，零断言读载荷。
  if (!(err instanceof Error) || !("code" in err)) return undefined;
  const code: unknown = err.code;
  return typeof code === "string" && code !== "" ? code : undefined;
}

/** invalid_payload envelope 的恢复文案（命令路结果文件与桥接路直返共用同一份）。 */
export const INVALID_PAYLOAD_RECOVERY = "修正 subagent.setModel 载荷后重试（runtime 协议范围问题，正常使用不可达）";

/** 域内失败 envelope 的恢复文案（§7.5 通道行：生效状态未知不虚构）。 */
const SWITCH_FAILED_RECOVERY = "重试切换（覆盖替换幂等）；当前生效状态以面板与记录链为准";

/** 错误 envelope 构造（命令路与桥接路的唯一分型出口）。 */
export function errorEnvelope(code: string, message: string, recovery: string): SubagentModelEnvelope {
  return { scope: "error", error: { code, message, recovery } };
}

/**
 * 执行内核（/subagent-model 命令与 Host Bridge `subagent.model_set` 延迟方法共用
 * ——禁止第二套逻辑）：payload 校验 → 宿主 setModel 编排 → 结构化结果（core
 * SetModelReply 或错误 envelope，与命令路结果文件内容同形）。**全程不抛**——一切
 * 异常 catch 后落错误 envelope；校验失败同落 envelope（invalid_payload 分型）。
 * 回执承载形态分家在调用方：命令路写结果文件（runtime 写后读），桥接路直接返回
 * 本对象（runtime 跳过结果文件读取路径）。
 */
export async function runSubagentModelSwitch(
  deps: Pick<SubagentModelCommandDeps, "getService">,
  payload: SubagentModelPayload,
): Promise<SetModelReply | SubagentModelEnvelope> {
  const validationMessage = validatePayload(payload);
  if (validationMessage !== undefined) {
    return errorEnvelope("invalid_payload", validationMessage, INVALID_PAYLOAD_RECOVERY);
  }

  try {
    const service = deps.getService();
    if (!service) {
      return errorEnvelope(
        "subagent_runtime_not_ready",
        "subagent 执行运行时未就绪（session 未启动或已 dispose）",
        "先在该会话派发一条消息启动 subagent 运行时，再重试切换",
      );
    }

    // 目标组装：subagentId → chat 域（getRecordForAction 同 message/close 的统一入口——
    // 含归属校验与冷查）；workflow run 级切换归 workflow_control setModel。
    const target: ModelSwitchTarget = {
      domain: "chat",
      record: service.chatActions.getRecordForAction(payload.subagentId as string),
    };

    const thinkingLevel = payload.thinkingLevel as string | undefined;
    return await service.setModel(
      target,
      { provider: payload.provider as string, modelId: payload.modelId as string },
      thinkingLevel,
    );
  } catch (err) {
    // §7.5 通道行同族语义：域内失败如实落 envelope（生效状态未知不虚构——消息携带
    // 宿主编排错误原文，恢复动作照通道行）。
    return errorEnvelope(errorCodeOf(err) ?? "subagent_model_switch_failed", toErrorMessage(err), SWITCH_FAILED_RECOVERY);
  }
}

/**
 * RPC 执行体（§7.1.1 要素 2）：payload 校验 → 宿主 setModel → 结果文件。
 * **全程不抛**——一切异常 catch 后落错误 envelope；校验失败同落 envelope。
 */
export async function runSubagentModelRpc(
  deps: SubagentModelCommandDeps,
  argsStr: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const parsed = parsePayload(argsStr);
  if (!parsed.ok) {
    if (parsed.requestIdMissing) {
      // requestId 不可用 = 无关联回执面：日志留痕即可，runtime 超时按通道失败应答
      //（结果文件名 = requestId，载荷缺失时本侧无从落文件）。
      logger.warn("[subagent-model] payload unparseable or requestId missing — no result file, runtime timeout path will report");
      ctx.ui.notify("/subagent-model payload requires requestId — request dropped", "warning");
      return;
    }
    // requestId 在场 + 字段校验失败：envelope 落盘（invalid_payload 分型）。
    const invalidFile = path.join(
      getSubagentModelSwitchResultsDir(deps.resolveMainSessionId()),
      `${parsed.requestId}.json`,
    );
    writeResultFile(
      invalidFile,
      JSON.stringify(errorEnvelope("invalid_payload", parsed.validationMessage, INVALID_PAYLOAD_RECOVERY)),
    );
    return;
  }
  const { requestId, payload } = parsed;
  const resultsFile = path.join(
    getSubagentModelSwitchResultsDir(deps.resolveMainSessionId()),
    `${requestId}.json`,
  );

  // 执行内核（与 Host Bridge subagent.model_set 延迟方法同一执行体）：一切结果
  //（SetModelReply / 错误 envelope）原样落文件，runtime 适配器写后读。
  const result = await runSubagentModelSwitch(deps, payload);
  writeResultFile(resultsFile, JSON.stringify(result));
}

// 注册面唯一在 workflow/commands.ts（classifySubagentModelPayload 分流 + /workflows
// 同根命令装配）；本文件只留 subagentId 域 handler 单实现，不得再出现 registerCommand
// 第二份定义——pi loader 的 commands.set 是后写覆盖，双注册会让 subagentId 分支静默失效。
