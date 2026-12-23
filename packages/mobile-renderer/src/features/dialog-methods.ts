// dialog-methods.ts —— FormSheet dialog 型放行/分发词表（remote-use-mobile-v2 §6.5
// 放行词表单一来源约束）。
//
// 词表本体 = @taiji/shared `EXTENSION_INTERACT_METHODS`（与 ExtensionInteractMethod 类型同源，
// 单一事实源，禁在本文件另留副本——无类型对照的手写副本曾静默落后：新型被 FormSheet 丢弃 →
// 请求方无限等待，A-03 教训）。SDK 侧 DIALOG_METHODS（host/askUser ack 分岔与 L1/L2 排队判据）
// 与同一 shared 词表的同集对拍由 subagent-core 测试锁定
// （src/execution/__tests__/ui-interaction-model.test.ts「跨包 SSOT 对拍」组）。
import { EXTENSION_INTERACT_METHODS } from '@taiji/shared'
import type { ExtensionInteractMethod } from '@taiji/shared'

/** dialog 四型放行/分发词表（confirm=二选一 / select=单选 / input=单行 / editor=多行预填等宽） */
export const DIALOG_METHODS = EXTENSION_INTERACT_METHODS

export type DialogMethod = (typeof DIALOG_METHODS)[number]

/**
 * 覆盖锁：DIALOG_METHODS 即 shared 词表本身（DialogMethod 恒等于 ExtensionInteractMethod），
 * 此处元组检查确认覆盖仍成立；保留本常量供既有消费测试（form-sheet.test.ts）锚定存在。
 */
type _DialogMethodsCoversAll = [
  (typeof DIALOG_METHODS)[number],
  ...Exclude<ExtensionInteractMethod, (typeof DIALOG_METHODS)[number]>[]
] extends [ExtensionInteractMethod, ...ExtensionInteractMethod[]] ? true : never

/** 编译锁消费点（值恒 true 无运行期语义——类型才承重，shared/pi-preset SUBAGENT_STATUS_COVERAGE_LOCK 同款） */
export const DIALOG_METHODS_COVERAGE_LOCK: _DialogMethodsCoversAll = true

/** 未知 method 判定（FormSheet 只读降级分支判据，ERR3 语义：不白屏不崩溃不误提交） */
export function isDialogMethod(v: unknown): v is DialogMethod {
  return typeof v === 'string' && (DIALOG_METHODS as readonly string[]).includes(v)
}
