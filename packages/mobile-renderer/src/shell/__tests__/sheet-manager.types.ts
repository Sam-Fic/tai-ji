// sheet-manager 判别联合契约的类型层断言（mobile-v3 P0 枝 1 sheet-manager-typed）。
//
// 非 vitest 用例：类型断言即测试，`npx vue-tsc --noEmit` 消费（tsconfig include 覆盖
// src/**/*.ts）。负向断言用 @ts-expect-error 形态——若契约被放宽（词表加回死项 /
// 载荷变可选 / 形状放开），对应行不再报错，vue-tsc "Unused '@ts-expect-error' directive"
// 即红。本文件无运行时消费方（无人 import，顶层语句不执行），纯类型面锚。
//
// 探针锚（scripts/acceptance/mobile-p0-static.mjs sheet-manager-named-tests 按名钉住）：
// openSheet('subagentDetail') 在类型层编译错（词表封闭——subagentDetail 死项已删）。
import {
  activeSheet,
  openSheet,
  sheetFocusAnchor,
  sheetPayloadOf,
  sheetState,
  type DiffReviewSheetPayload,
  type SheetName,
  type ToolDetailSheetPayload,
} from '../sheet-manager'

// ── 词表封闭（负向锚：死项删净，任何回潮即编译错）─────────────────────────

// @ts-expect-error subagentDetail 已删（SubagentSheet 两级推进在组件内，不占槽）：openSheet 不接受该名
export const rejectDeletedName = openSheet('subagentDetail') // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）

// @ts-expect-error 'subagentDetail' 不在 SheetName 联合
export const rejectDeletedInVocabulary: SheetName[] = ['subagentDetail'] // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）

// ── openSheet 重载签名（载荷必传 / 无载荷槽零参 / 载荷形状门禁）─────────────────

// @ts-expect-error 带载荷槽必传 payload
export const rejectMissingPayload = openSheet('toolDetail') // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）

// @ts-expect-error 无载荷槽不接受 payload
export const rejectPayloadOnPlainSlot = openSheet('form', { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  sessionId: 's',
  toolCallId: 't',
  toolCallSiblingIds: ['t'],
})

// @ts-expect-error toolDetail payload 形状门禁（缺 toolCallSiblingIds）
export const rejectPartialToolPayload = openSheet('toolDetail', { sessionId: 's', toolCallId: 't' }) // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）

// @ts-expect-error runSettings 载荷引用形态门禁（W4：快照三件套已退役，窗口值成员即编译错）
export const rejectSnapshotRunPayload = openSheet('runSettings', { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  sessionId: 's',
  observedRound: 1,
  completedSteps: 0,
  totalSteps: 0,
})

export function rejectMutateSiblingIds(): boolean { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  openSheet('toolDetail', { sessionId: 's', toolCallId: 't', toolCallSiblingIds: ['t'] })
  const p = sheetPayloadOf('toolDetail')
  if (p === undefined) return false
  // @ts-expect-error toolCallSiblingIds readonly（步进序打开后不可变）
  return p.toolCallSiblingIds.push('x') > 0
}

// @ts-expect-error diffReview payload 不接受 toolDetail 形状成员（判别载荷互斥）
export const rejectCrossPayload = openSheet('diffReview', { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  sessionId: 's',
  toolCallId: 't',
  toolCallSiblingIds: ['t'],
})

// @ts-expect-error diffReview 载荷不预留 messageId（无消费方不预留——载荷只留 sessionId + filePath?）
export const rejectDiffMessageId = openSheet('diffReview', { sessionId: 's', messageId: 'm' }) // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）

// @ts-expect-error queue 载荷必传（P3-14 §12.3 queue 进带载荷槽——零参调用即编译错）
export const rejectMissingQueuePayload = openSheet('queue') // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）

// ── 只读视图（M2-1 负向锚：activeSheet 退化为可写 Ref → 消费方直接赋值绕过单源，
//    锚行不再报错 → vue-tsc "Unused '@ts-expect-error' directive" 红）──────────

export function rejectWriteActiveSheet(): void { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  // @ts-expect-error activeSheet 是只读视图（写入口只有 openSheet/closeSheet 单源）
  activeSheet.value = 'form'
}

export function rejectWriteFocusAnchor(el: HTMLElement): void { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  // @ts-expect-error sheetFocusAnchor 是只读视图（起点记录只发生在 open 边沿内部）
  sheetFocusAnchor.value = el
}

// ── 正向：无载荷槽 payload 恒 undefined（M2-1：判别联合不开放 Record 化）──────

export const plainSlotPayloadUndefined: boolean = (() => { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  openSheet('form')
  const s = sheetState.value
  if (s === null || s.name !== 'form') return false
  const p: undefined = s.payload // 判别收窄：无载荷槽 payload 类型恒 undefined
  return p === undefined
})()

// ── 正向：词表八员 + 判别收窄 ────────────────────────────────────────────────

export const allNames: SheetName[] = [ // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  'newTask',
  'sessionActions',
  'form',
  'permission',
  'model',
  'subagentList',
  'toolDetail',
  'diffReview',
]

export const payloadNarrowedOk: boolean = (() => { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  openSheet('toolDetail', { sessionId: 's', toolCallId: 't', toolCallSiblingIds: ['t'] })
  const p = sheetPayloadOf('toolDetail')
  if (p === undefined) return false
  const tool: ToolDetailSheetPayload = p // 收窄断言：sheetPayloadOf('toolDetail') → ToolDetailSheetPayload
  return tool.toolCallId === 't'
})()

export const stateNarrowedOk: boolean = (() => { // oe-exempt:20261205:test:类型断言锚（@ts-expect-error 负向锚 + 收窄断言，vue-tsc 消费——运行时零引用是形态本身）
  openSheet('diffReview', { sessionId: 's', filePath: 'src/app.ts' })
  const s = sheetState.value
  if (s === null || s.name !== 'diffReview') return false
  const diff: DiffReviewSheetPayload = s.payload // 判别收窄断言：name 判 member 后 payload 成员可直取
  return diff.filePath === 'src/app.ts'
})()
