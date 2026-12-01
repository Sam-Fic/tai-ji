#!/usr/bin/env node
/**
 * R1-01 wave-3 翻转探针（复审探针 r1-01-b16-hook-window 的修复语义版）：受理后 occupancy
 * 复查（镜像 B16 形态）使「信令前最后一道」口径恢复——hook 等待期内的转忙被捕获，不再
 * 漂移为 nav-failed，handingOff 窗口的树回退被拒。
 *
 * 场景：
 *   C（对照）转忙发生在 workflow 检查等待期（受理之前）→ busy，零信令（A-01-01 语义保持）
 *   A        转忙（turn=generating）发生在 hook 等待期 → 受理后复查拒绝：busy、零信令、
 *            已受理条目由 finally 撤销（final:cancelled）、零编辑稿出站
 *   B        handingOff 维在 hook 等待期置位 → 受理后复查拒绝：busy、零信令、零树操作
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

const navRecord = (h) => h.occupancyAtPrompt.find((p) => p.kind === 'nav')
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

// ── A：转忙发生在 hook 等待期（受理之后、信令之前）────────────────────────────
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
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => { warns.push(a.map(String).join(' ')) }
  const reply = await h.orchestrator.editAndResend(h.SID, TARGET_UUID, EDITED_TEXT, EDIT_UUID)
  console.warn = origWarn
  await ticks()
  const nav = navRecord(h)
  info('A-reply', reply)
  info('A-log', h.stepLog)
  check('A: 受理后 occupancy 复查触发（warn 短句在场）',
    warns.some((w) => w.includes('occupancy turned busy after accept')), warns.filter((w) => w.includes('busy')))
  check('A: 回执 busy（不漂移为 nav-failed，R1-01 翻转点）', reply?.ok === false && reply?.error === 'busy', reply)
  check('A: 零信令（nav 未在忙态发往 pi，「信令前最后一道」恢复成立）', !navSent(h) && nav === undefined, { nav, log: h.stepLog })
  check('A: 零编辑稿出站 + 受理条目已撤销（final:cancelled）',
    !h.promptCalls.some((t) => String(t).startsWith(EDITED_TEXT)) && h.stateOf(EDIT_UUID) === 'final:cancelled',
    { state: h.stateOf(EDIT_UUID) })
  h.registry.dispose(h.SID)
}

// ── B：handingOff 维在 hook 等待期置位（pi 不拦该维——编排侧必须拦）──────────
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
  check('B: handingOff 置位发生在 hook 等待期 → 受理后复查拒绝（busy、零信令）',
    reply?.ok === false && reply?.error === 'busy' && !navSent(h), { reply, log: h.stepLog })
  check('B: 树未被回退（交接在途窗口内的树回退被拦，R1-01 翻转点）',
    h.tree.entries.every((e) => e.type !== 'label'), h.tree.entries.map((e) => e.type))
  h.registry.dispose(h.SID)
}

rmSync(dataDir, { recursive: true, force: true })
process.exit(finish('r1-01-accept-recheck'))
