/**
 * canvas 工具的 marker 通道层（设计 §3.1(2) 通道）。
 *
 * 每个工具 execute 把调用转译为 CANVAS_MARKER 的 {action, params} 嵌套载荷，
 * 经 ctx.ui.select 挂起 → runtime event-adapter 显式分支翻译 → CanvasHandler →
 * 应答经 extension_ui_response 解挂（session-manager 同款；契约 SSOT 在
 * @zhushanwen/extension-protocol 的 src/extensions/canvas/ 契约模块）。
 *
 * 错误闭环（extension-conventions「禁止错误成功模式」）：
 * - 通道失败（cancelled / channel-error / non-json）→ throw（pi agent-loop 置
 *   isError:true，agent 能区分成功与失败以决定重试/放弃）；
 * - runtime 结构化错误回包（{error, hint}）→ throw formatChannelErrorText；
 * - mutate 领域拒绝（CanvasMutateReply ok:false，错误码 + 恢复动作）→ throw——
 *   不变量拦截是确定性失败，文本进 isError 消息，agent 按恢复动作修正后重试。
 *
 * 全 action 不传 timeout（设计：run 的 select 挂起无墙钟超时，对齐超时默认原则
 * ——任务级正常路径不设时限；session-manager watch 先例；ADR-0122 无包内挂死兜底）。
 */
import {
  CANVAS_MARKER,
  callMarkerRpc,
  formatChannelErrorText,
  isChannelErrorResult,
  isNoAskActive,
  NO_ASK_INTERCEPT_GUIDANCE,
  NO_ASK_INTERCEPT_TEXT,
  type CanvasError,
  type CanvasMarkerAction,
  type CanvasMarkerParams,
  type GuiContext,
  type MarkerRpcResult,
} from "@zhushanwen/extension-protocol";
import { ChannelRpcError, callHostBridgeOrFallback } from "@zhushanwen/extension-protocol/host-bridge";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

const logger = getLogger("pi-canvas");

/** 从 ExtensionContext 构造 callMarkerRpc 所需的 GuiContext 最小子集
 * （session-manager 同款：ExtensionContext.ui.custom 泛型签名与 GuiContext
 * 静态不兼容；callMarkerRpc 只读 ui.select）。 */
function toGuiCtx(ctx: {
  mode: GuiContext["mode"];
  hasUI: boolean;
  ui: { select: unknown };
}): GuiContext {
  return {
    mode: ctx.mode,
    hasUI: ctx.hasUI,
    ui: {
      select: ctx.ui.select as NonNullable<GuiContext["ui"]>["select"],
    },
  };
}

/**
 * 发一次 canvas marker 请求并解包应答。
 *
 * @typeParam A marker 词表动作——action 与 params 的对应关系经泛型关联
 *              （params 必须 = CanvasMarkerParams[A]，错配编译期红）。
 * @param action marker 词表动作（CANVAS_MARKER_ACTIONS 成员）
 * @param params 该动作的契约 params（形状由各工具 execute 按契约组装）
 * @returns 成功应答的已解析 JSON（runtime 侧 CanvasMutateReply / CanvasState /
 *          CanvasListReply 形状，由调用方消费）
 * @throws 通道失败 / 结构化错误回包 / mutate 领域拒绝（ok:false）三类，均为
 *         Error 且消息含恢复动作。
 */
export async function callCanvas<A extends CanvasMarkerAction>(
  ctx: { mode: GuiContext["mode"]; hasUI: boolean; ui: { select: unknown } },
  action: A,
  params: CanvasMarkerParams[A],
): Promise<unknown> {
  // no-ask 全托管拦截（E21/F18）：六工具单咽喉入口一处分支。无人值守下画布生长没有
  // 裁决主体（用户缺席无法收敛），放行只会空耗轮次直到硬阈值——置位时直接正常返回
  // 固定中文文案（C5 裁决：S1 原句 + 中文行动指引），不发 marker RPC（零等待帧）、
  // 不 throw（软拦截不进工具报错审计，P2a 形状约束）、不改 canvas 契约（E22 错误码
  // 已删）。返回值经 summary 短路为拦截摘要呈现给模型（对抗审计 g3-card-07-P7 后语义）。
  if (isNoAskActive()) {
    return {
      ok: true,
      noAskIntercepted: true,
      message: `${NO_ASK_INTERCEPT_TEXT}\n${NO_ASK_INTERCEPT_GUIDANCE}`,
    };
  }
  const parsed = await callCanvasOverTransport(ctx, action, params)
  if (isChannelErrorResult(parsed)) {
    throw new Error(formatChannelErrorText(parsed));
  }
  if (isMutateRejection(parsed)) {
    throw new Error(formatCanvasError(parsed.error, action));
  }
  return parsed;
}

/**
 * 通道选路（仅调用前）：Host Bridge READY 且声明 canvas 特性 → 直发 `canvas.call`
 * （params = {action, params}，返回与 marker 通道同一份应答对象）；否则旧 marker 通道。
 * 已发帧后的失败原样抛出，不回退（禁止双发）。
 */
async function callCanvasOverTransport(
  ctx: { mode: GuiContext["mode"]; hasUI: boolean; ui: { select: unknown } },
  action: CanvasMarkerAction,
  params: unknown,
): Promise<unknown> {
  try {
    return await callHostBridgeOrFallback("canvas", "canvas.call", { action, params }, () =>
      callCanvasViaMarker(ctx, action, params),
    );
  } catch (error) {
    if (error instanceof ChannelRpcError) {
      // cancelled 保留原有可读文案（用户取消 / 无应答的统一说法）；其余通道拒绝按
      // 领域错误同形折叠（code + message + 恢复动作），与 artifact / session-manager 一致。
      if (error.code === "cancelled") {
        throw new Error(`canvas ${action}: cancelled or channel error.`);
      }
      throw new Error(
        `canvas ${action} 被拒绝 [${error.code}] ${error.message}` +
          (error.hint !== undefined && error.hint !== "" ? ` 恢复动作：${error.hint}` : ""),
      );
    }
    throw error;
  }
}

/** 旧 marker 通道传输：返回已解析 JSON 值（后续统一判定走公共尾段）。 */
async function callCanvasViaMarker(
  ctx: { mode: GuiContext["mode"]; hasUI: boolean; ui: { select: unknown } },
  action: CanvasMarkerAction,
  params: unknown,
): Promise<unknown> {
  const payload = JSON.stringify({ action, params });
  const result: MarkerRpcResult = await callMarkerRpc(toGuiCtx(ctx), CANVAS_MARKER, payload, {
    log: (msg, detail) => logger.error(`[canvas] ${msg}`, { ...detail, action }),
  });
  if (!result.ok) {
    const reasonText =
      result.reason === "non-json"
        ? `canvas ${action}: non-JSON response from runtime (protocol mismatch — redeploy same-version runtime + extension; see extension logs).`
        : `canvas ${action}: cancelled or channel error.`;
    throw new Error(reasonText);
  }
  try {
    return JSON.parse(result.value);
  } catch (error) {
    throw new Error(
      `canvas ${action}: 应答不是合法 JSON（runtime 契约漂移）— ${toErrorMessage(error)}。` +
        `恢复动作：核对 runtime 与 @zhushanwen/pi-canvas 版本一致后重试；详见扩展日志。`,
    );
  }
}

/** mutate 领域拒绝腿守卫：{ok:false, error:{code,message,recover}}。 */
function isMutateRejection(v: unknown): v is { ok: false; error: CanvasError } {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const rec = v as Record<string, unknown>;
  if (rec.ok !== false) return false;
  const err = rec.error;
  return (
    typeof err === "object" &&
    err !== null &&
    typeof (err as Record<string, unknown>).code === "string" &&
    typeof (err as Record<string, unknown>).message === "string"
  );
}

/** CanvasError → agent 可读错误文本（错误 → 含义 → 恢复动作闭环）。 */
function formatCanvasError(error: CanvasError, action: CanvasMarkerAction): string {
  return `canvas ${action} 被拒绝 [${error.code}] ${error.message} 恢复动作：${error.recover}`;
}
