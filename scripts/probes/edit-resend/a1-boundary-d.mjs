#!/usr/bin/env node
/**
 * 攻击探针 A1（card-01 探针 1「写循环中段关闭」/ card-03 探针 4「并发 edit 同一存储终态一致性」）
 *
 * 目标：E-06 边界 D（beginRevokeHold 时已越过 waitDeliverable、卡在 ensureActive/inject 的条目
 * cancel 后仍出站）。设计登记的形态 = 「仍出站」（隐含落在回退后的新 leaf）。A-01-01 wave-1
 * 修复（信令前二次空闲复查）后本探针验证修复语义：
 *   D-before  卡住条目在信令前恢复并出站 → turn 置 dispatching（session 已忙）→ 信令前二次
 *              空闲复查命中 → busy 拒绝，零信令零树操作零投递（修复前形态 = nav 照发、M2 被
 *              树回退带离活跃链且静默消失）。
 *   D-after   卡住条目在 nav 之后、编辑稿之前出站（登记形态）→ 落在新 leaf 活跃链上，但内核
 *              条目态 = cancelled → 界面回滚气泡、模型看到文本（live ≠ reload，wave-2 文档
 *              登记面，非本探针裁决域）。
 *
 * 运行（cwd 任意）：
 *   cd <repo>/packages/runtime && pnpm exec tsx ../../scripts/probes/edit-resend/a1-boundary-d.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHarness, deferred, waitFor, ticks, activeChainOf, mkResults } from './a-lib.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'a1-attack-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir

const { check, info, finish } = mkResults()
const TARGET_UUID = 'u-22222222-2222-4222-8222-222222222222'
const EDIT_UUID = 'u-33333333-3333-4333-8333-333333333333'
const M2_UUID = 'u-dddddddd-0000-4000-8000-000000000004'
const EDITED_TEXT = 'EDITED-MSG-9d2f 编辑后的文本'
const CONCURRENT_TEXT = 'CONCURRENT-MSG 并发消息'

const outbound = (h) => h.promptCalls.filter((t) => typeof t === 'string' && !t.startsWith('/__taiji_nav__'))
const hasText = (calls, needle) => calls.some((t) => String(t).startsWith(needle))
const entryByText = (h, needle) => h.tree.entries.find((e) => e.type === 'message' && String(e.message?.content ?? '').startsWith(needle))

/** ③a 先放卡住条目：它在信令前落旧 leaf，turn 置 dispatching → 二次空闲复查应拒绝。 */
async function releaseStuckFirst(g1, g2, h) {
  g1.resolve()
  await waitFor(() => outbound(h).length === 1)
  const m2Entry = entryByText(h, CONCURRENT_TEXT)
  check('D-before: 卡住条目在信令前落在旧 leaf（parentId = 旧 assistant e3，nav 未发）',
    m2Entry && m2Entry.parentId === 'e3' && !h.stepLog.includes('nav-signal'),
    { parentId: m2Entry?.parentId, log: h.stepLog })
  g2.resolve()
}

/** ③b 先放编排：nav 先回退，再放卡住条目（登记形态）。 */
async function releaseOrchestratorFirst(g2, g1, h) {
  g2.resolve()
  await waitFor(() => h.stepLog.includes('nav-signal') && h.stepLog.includes('submit'))
  g1.resolve()
}

/** D-before 断言臂：信令前二次空闲复查 busy 拒绝的零副作用面（A-01-01 wave-1 修复语义）。 */
function assertBeforeCase(h, reply, m2Entry, chain, navIdx, editIdx, navOccupancy) {
  check('D-before: 信令前二次空闲复查 → busy 拒绝（不再「编排剩余动作照常执行」）',
    reply?.ok === false && reply?.error === 'busy' && reply?.reason === 'session turned busy before nav signal', reply)
  check('D-before: 零信令零投递（nav/edit 稿均未出站）', navIdx === -1 && editIdx === -1, { navIdx, editIdx })
  check('D-before: 零树操作（无 label 锚，树未回退）', h.tree.entries.every((e) => e.type !== 'label'), h.tree.entries.map((e) => e.type))
  check('D-before: M2 文本仍在活跃链（树未回退，无「消息静默消失」）', !!m2Entry && chain.includes(m2Entry.id), { m2: m2Entry?.id, chain })
  check('D-before: 零 message.error（拒绝路径零副作用）',
    h.published.filter((m) => m?.type === 'message.error').length === 0, { published: h.published.map((m) => m?.type) })
  check('D-before: nav 从未发出（occupancyAtPrompt 无 nav 记录）', navOccupancy === undefined, navOccupancy)
}

/** D-after 断言臂：登记形态（cancel 后出站仍发生）的顺序与终态面。 */
function assertAfterCase(h, reply, m2Entry, editEntry, chain, navIdx, m2Idx, editIdx) {
  check('D-after: 编辑重发 reply ok（登记形态不受修复影响）', reply?.ok === true, JSON.stringify(reply))
  check('D-after: prompt 序（nav → M2 → 编辑稿）', navIdx < m2Idx && m2Idx < editIdx, { m2Idx, navIdx, editIdx })
  check('D-after: M2 内核最终态 cancelled（cancel 步作废而其出站仍会发生——登记的既有暴露面）',
    h.stateOf(M2_UUID) === 'final:cancelled', h.stateOf(M2_UUID))
  check('D-after: M2 在活跃链上且先于编辑稿（登记形态：顺序被破）', !!m2Entry && chain.includes(m2Entry.id) && chain.indexOf(m2Entry.id) < chain.indexOf(editEntry?.id),
    { chain })
  check('D-after: 编辑稿落在活跃链上', !!editEntry && chain.includes(editEntry.id), { parentId: editEntry?.parentId, chain })
  check('D-after: M2 文本在活跃链（模型可见）而内核态 cancelled（界面回滚）→ live ≠ reload', h.stateOf(M2_UUID) === 'final:cancelled' && chain.includes(m2Entry?.id))
}

async function runScenario(order) {
  const g1 = deferred() // 内核 ensureActive 首次（卡住条目 M2 的交接）
  const g2 = deferred() // 编排 ensureActive（cancel 步之后、定位之前）
  const h = buildHarness({ targetUuid: TARGET_UUID, registryEnsureActiveGate: g1, orchestratorEnsureActiveGate: g2 })

  // ① 并发消息受理：越过 waitDeliverable，卡在 ensureActive（boundary D 前置形态）
  h.submit(CONCURRENT_TEXT, M2_UUID)
  await ticks(4)
  const stuckBefore = outbound(h).length === 0

  // ② 编辑重发：置位 hold → 空闲检查（此刻 idle）→ cancel 步把 M2 作废 → 卡在编排 ensureActive
  const editP = h.orchestrator.editAndResend(h.SID, TARGET_UUID, EDITED_TEXT, EDIT_UUID)
  await waitFor(() => h.stepLog.includes('orch-ensure'))
  const m2StateAfterCancel = h.stateOf(M2_UUID)

  if (order === 'before') {
    await releaseStuckFirst(g1, g2, h)
  } else {
    await releaseOrchestratorFirst(g2, g1, h)
  }

  const reply = await editP
  await ticks()
  const chain = activeChainOf(h.tree)
  const m2Entry = entryByText(h, CONCURRENT_TEXT)
  const editEntry = entryByText(h, EDITED_TEXT)
  const navIdx = h.promptCalls.findIndex((t) => String(t).startsWith('/__taiji_nav__'))
  const m2Idx = h.promptCalls.findIndex((t) => String(t).startsWith(CONCURRENT_TEXT))
  const editIdx = h.promptCalls.findIndex((t) => String(t).startsWith(EDITED_TEXT))
  const navOccupancy = h.occupancyAtPrompt.find((p) => p.kind === 'nav')

  info(`${order}-prompt-order`, h.promptCalls.map((t) => String(t).split('\n')[0]))
  info(`${order}-chain`, chain.join(' > '))
  info(`${order}-reply`, reply)
  check(`${order}: 前置 — 受理后卡住期零出站`, stuckBefore)

  if (order === 'before') {
    assertBeforeCase(h, reply, m2Entry, chain, navIdx, editIdx, navOccupancy)
  } else {
    assertAfterCase(h, reply, m2Entry, editEntry, chain, navIdx, m2Idx, editIdx)
  }
  h.registry.dispose(h.SID)
}

await runScenario('before')
await runScenario('after')
rmSync(dataDir, { recursive: true, force: true })
process.exit(finish('a1-boundary-d'))
