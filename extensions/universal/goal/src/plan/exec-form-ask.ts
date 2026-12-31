/**
 * 执行方式单选提问（C3 切流抽取自 plan/tool.ts resolveCompleteChoice 的 gui 分支）：
 * taiji GUI 宿主走 ui.form bridge 方法 / 旧 uiFormInteract 调用前选路；独立 pi 与
 * TUI 宿主保持 tool.ts 原生分支。本文件只承载传输选路与应答折叠，不含宿主判定。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isFormAnswers,
  uiFormInteract,
  type ChoiceQuestion,
} from "@zhushanwen/extension-protocol";
import { ChannelRpcError, callHostBridgeOrFallback } from "@zhushanwen/extension-protocol/host-bridge";

export type ChoiceAskResult =
  | { kind: "answered"; label: string | undefined }
  | { kind: "channel-failure"; reason: string; message?: string };

export async function askExecChoiceViaBridgeOrLegacy(
  ctx: ExtensionContext,
  questionHeader: string,
  question: ChoiceQuestion,
  pendingSignal: AbortSignal,
): Promise<ChoiceAskResult> {
  // 通道选路（仅调用前）：Host Bridge READY 且声明 ui-dialog → 直发 ui.form bridge
  // 方法（params = {questions, allowCancel}，runtime 摊平 formQuestions 进帧）；
  // 否则旧 uiFormInteract。已发帧后失败不回退（禁止双发）；signal 透传两链。
  // fallback 闭包保持旧链逐字（channel-error/non-json 的 reason 经 channel-failure
  // 保留——构造点⑤折叠依赖它，不可折取消）。两链值按形状分流：string = bridge
  // FormAnswers JSON（同一 renderer 应答值，解析与 uiFormInteract 同一契约；echo
  // 检测不适用 bridge——帧 payload 是结构化对象，无降级回显形态）；null = bridge
  // 终结取消回填；对象 = fallback 已折叠的 ChoiceAskResult。signal abort（turn 级联 /
  // AI 赢 race）→ bridge 本地取消帧 reject ChannelRpcError(cancelled)：旧链同场景
  // uiFormInteract 折叠 reason cancelled，此处同折（不折叠会 throw 出 gui 分支，
  // 绕过 askInteractively 解散分支且泄漏挂起注册表条目）；非 cancelled 原样抛。
  let asked: string | null | ChoiceAskResult;
  try {
    asked = await callHostBridgeOrFallback(
      "ui-dialog",
      "ui.form",
      { questions: [question], allowCancel: true },
      async (): Promise<ChoiceAskResult> => {
        const form = await uiFormInteract(
          { mode: ctx.mode, hasUI: ctx.hasUI, ui: { select: ctx.ui.select.bind(ctx.ui) } },
          [question],
          { signal: pendingSignal },
        );
        if (!form.ok) {
          // 构造点③（cancel）与④（timeout）：库层以 signal.aborted 判 cancelled，GUI 用户取消
          // resolve undefined 与超时不可区分——两构造点分开声明、同折 reason 'cancelled'
          const reason = form.reason === "cancelled" || form.reason === "timeout" ? "cancelled" : form.reason;
          return { kind: "channel-failure", reason, message: form.message };
        }
        return { kind: "answered", label: form.answers[questionHeader] };
      },
      { signal: pendingSignal },
    ) as string | null | ChoiceAskResult;
  } catch (error) {
    if (error instanceof ChannelRpcError && error.code === "cancelled") {
      return { kind: "channel-failure", reason: "cancelled" };
    }
    throw error;
  }
  if (asked === null) {
    return { kind: "channel-failure", reason: "cancelled" };
  }
  if (typeof asked === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(asked);
    } catch {
      return { kind: "channel-failure", reason: "non-json" };
    }
    if (!isFormAnswers(parsed)) {
      return { kind: "channel-failure", reason: "non-json" };
    }
    return { kind: "answered", label: parsed[questionHeader] };
  }
  return asked;
}
