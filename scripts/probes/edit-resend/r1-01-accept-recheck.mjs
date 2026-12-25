#!/usr/bin/env node
/**
 * R1-01 翻转探针（受理后置契约版）：受理是编排最后一步（树回退确认与派生态失效之后），
 * 不再有「受理后 occupancy 复查」——转忙发生在受理阶段（hook 等待窗）时仍受理成功，
 * lane 由内核判定（turn generating → steer；handingOff → queued），编辑稿不丢。
 *
 * 场景：
 *   C（对照）转忙发生在 workflow 检查等待期（受理之前）→ busy，零信令（A-01-01 语义保持）
 *   A        转忙（turn=generating）发生在受理阶段 → 仍受理（lane=steer），编辑稿在 outbox
 *   B        handingOff 维在受理阶段置位 → 仍受理（lane=queued），树已回退
 *
 * 运行（cwd = packages/runtime）：
 *   pnpm exec tsx ../../scripts/probes/edit-resend/r1-01-accept-recheck.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildHarness, deferred, waitFor, ticks, mkResults } from './a-lib.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'r1-01-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir
const { check, info, finish } = mkResults()

const TARGET_UUID = 'u-22222222-2222-4222-8222-222222222222'
const EDIT_UUID = 'u-33333333-3333-4333-8333-333333333333'
const EDITED_TEXT = 'EDITED-R1-01 编辑后的文本'

const navSent = (h) => h.stepLog.includes('nav-signal')

// ── C 对照：转忙发生在受理之前（workflow 检查等待期）──────────────────────────
{
  const gate = deferred()
  const h = buildHarness({ targetUuid: TARGET_UUID, workflowGate: gate, rewindOnNav: false })
  const p = h.orchestrator.editAndResend(h.SID, TARGET_UUID, EDITED_TEXT, EDIT_UUID)
  await waitFor(() => h.stepLog.includes('hold-begin:true') && h.stepLog.includes('workflow-gated#1'))
  h.view.occupancy.turn = 'generating'
  gate.resolve()
  const reply = await p
  await ticks()
  check('C 对照：受理之前转忙 → busy、零信令（A-01-01 修复语义保持）',
    reply?.ok === false && reply?.error === 'busy' && !navSent(h), { reply, log: h.stepLog })
  h.registry.dispose(h.SID)
}

// ── A：转忙发生在受理阶段（hook 等待窗；受理后置无复查面）─────────────────────
{
  const h = buildHarness({
    targetUuid: TARGET_UUID,
    sendMessageImpl: async (sid, content, images, clientUuid, { dispatcher }) => {
      // 模拟边界 D 条目在 hook 等待期恢复出站：markDispatchingIfIdle → turn 置位 → pi 开跑
      h.view.occupancy.turn = 'generating'
      return dispatcher.sendMessage(sid, content, images, clientUuid)
    },
    promptImpl: async (text, kind) => {
      if (kind === 'nav' && h.view.occupancy.turn !== 'idle') {
        throw new Error('navigateTree rejected: session is streaming') // 真 pi isStreaming 抛错形态（E-01）
      }
      return false
    },
  })
  const reply = await h.orchestrator.editAndResend(h.SID, TARGET_UUID, EDITED_TEXT, EDIT_UUID)
  await ticks()
  info('A-reply', reply)
  info('A-log', h.stepLog)
  check('A: 受理阶段转 busy → 仍受理成功（受理后置无复查面，kernel 判定 lane=steer）',
    reply?.ok === true && reply?.receipt?.messageId === EDIT_UUID.slice(2) && reply?.receipt?.lane === 'steer', reply)
  check('A: 树回退已确认（信令已发一次）+ 编辑稿零丢（outbox 条目在场）',
    navSent(h) && h.promptCalls.some((t) => String(t).startsWith(EDITED_TEXT)) && h.stateOf(EDIT_UUID) !== 'final:absent',
    { state: h.stateOf(EDIT_UUID), prompts: h.promptCalls.length })
  h.registry.dispose(h.SID)
}

// ── B：handingOff 维在受理阶段置位（kernel lane 判定 queued）───────────────
{
  const h = buildHarness({
    targetUuid: TARGET_UUID,
    sendMessageImpl: async (sid, content, images, clientUuid, { dispatcher }) => {
      h.view.occupancy.handingOff = true
      return dispatcher.sendMessage(sid, content, images, clientUuid)
    },
  })
  const reply = await h.orchestrator.editAndResend(h.SID, TARGET_UUID, EDITED_TEXT, EDIT_UUID)
  await ticks()
  info('B-reply', reply)
  check('B: handingOff 置位发生在受理阶段 → 仍受理（kernel 判定 lane=queued），不丢稿',
    reply?.ok === true && reply?.receipt?.lane === 'queued' && h.stateOf(EDIT_UUID) !== 'final:absent', { reply, state: h.stateOf(EDIT_UUID) })
  check('B: 树回退已确认（label 锚在树内，交接态不拦已开始的回退）',
    h.tree.entries.some((e) => e.type === 'label'), h.tree.entries.map((e) => e.type))
  h.registry.dispose(h.SID)
}

rmSync(dataDir, { recursive: true, force: true })
process.exit(finish('r1-01-accept-recheck'))
