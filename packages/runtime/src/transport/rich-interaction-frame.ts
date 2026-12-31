/**
 * 富交互对话框帧构造单源（MF-10）：bridge 侧（HOST_DIALOG_METHOD_FRAME 消费点）与
 * legacy translator（event-adapter marker 分支）共用同一组 payload 形状规则，防两通道
 * 帧形状漂移。
 *
 * 规则（与 event-adapter 各 marker 分支逐条对齐）：
 * - isFormQuestion 逐项过滤（合法项才进 formQuestions；全不合法 fail-visible invalid_params
 *   —— bridge 无「降级普通 select」通道，发空表单帧 = renderer 空 overlay 坏体验）；
 * - allowCancel 归一（动态 JSON 非 boolean 形态穿透 → 缺省 true）；
 * - expectTurn 透传：仅显式 false 落键（undefined/true 省键，帧上永不出现 undefined 值键）；
 * - plan.review 不透传 docs（帧带 planReview:true；文档清单由 session.planState 派生视图链
 *   唯一承载）；selfReview 仅 string 落键（旧扩展「自审行不渲染」降级形态不落键）。
 *
 * 纯函数：输入 params（pi 调用点的 bridge params / legacy options[0] JSON 语义等价形态），
 * 输出帧 payload（业务字段在前，dialogKind / 变体键在后写覆盖——帧判别字段不被业务字段
 * 同名值覆盖）。sessionId / requestId 由消费点补写（身份字段不进本函数）。
 */
import { isFormQuestion } from '@zhushanwen/extension-protocol'

function isParamsRecord(params: unknown): params is Record<string, unknown> {
  return typeof params === 'object' && params !== null && !Array.isArray(params)
}

export function buildRichInteractionFrame(
  dialogKind: string,
  variantKeys: Readonly<Record<string, unknown>> | undefined,
  params: unknown,
): Record<string, unknown> {
  const record: Record<string, unknown> = isParamsRecord(params) ? { ...params } : {}
  // plan.review：docs 永不入帧（派生视图链承载）；selfReview 仅 string 落键（legacy
  // tryTranslatePlanReviewSelect 同款条件落键）。
  if (variantKeys?.planReview === true) {
    delete record.docs
    if (typeof record.selfReview !== 'string') delete record.selfReview
  }
  // 统一提问表单：questions → isFormQuestion 逐项过滤 → formQuestions；allowCancel 归一；
  // expectTurn 仅显式 false 落键（legacy tryTranslateFormSelect 同款规则）。
  if (Array.isArray(record.questions)) {
    const valid = record.questions.filter(isFormQuestion)
    if (valid.length === 0) {
      throw Object.assign(new Error('ui.form: no valid form questions after isFormQuestion filter'), {
        code: 'invalid_params',
      })
    }
    record.formQuestions = valid
    delete record.questions
    record.allowCancel = typeof record.allowCancel === 'boolean' ? record.allowCancel : true
    if (record.expectTurn !== false) delete record.expectTurn
  }
  return {
    ...record,
    dialogKind,
    ...(variantKeys ?? {}),
  }
}
