#!/usr/bin/env node
/**
 * B2 真机入口约束与二次编辑探针（edit-resend acceptance B2）：两轮对话中只有最后一条
 * user 气泡有编辑按钮；生成中无编辑按钮；编辑后的消息可再次编辑并生效。
 *
 * 装配 = verify-taiji mock-http 通道（真实 Electron + runtime + pi；编辑动作走 UI 链路——
 * hover 气泡 → 点编辑 → composer 重输 → 提交，T1 同款）。慢放 = llm.tps 节流（首次编辑
 * 触发的 turn 用长回复制造生成中窗口）。幂等可重跑：每次自建实例与数据目录（dispose
 * 删除），后台启动，按 PID 收尾清理。
 *
 * 等待语义（ADR-0190）：turn 结束走 waitTurnEnd 事件；「生成中」证据 = text_delta 事件
 * 计数（条件判定，非盲等）。
 *
 * 断言哨兵（docs/edit-resend/acceptance.md 断言清单 B2 行）：
 *   ONLY_LAST_TURN_EDITABLE       两轮后编辑按钮总数=1 且位于最后一个 turn（含前 turn 为 0）
 *   NO_EDIT_ENTRY_WHILE_GENERATING 慢放 turn 流式中编辑按钮数=0（多次采样保持 0）
 *   SECOND_EDIT_ACCEPTED          二次编辑受理；末次请求含新稿、不含被替换的上一次编辑稿
 * 退出码：0 = 全部哨兵 PASS；1 = 任一 FAIL。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const VERIFY_LIB = path.join(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib')

const MSG_A = 'ENTRY-TURN-A-3f1a'
const MSG_B = 'ENTRY-TURN-B-5c2b'
const EDIT_1 = 'ENTRY-EDIT-1-7d3c'
const EDIT_2 = 'ENTRY-EDIT-2-9e4d'
const ANSWER_A = 'b2-answer-turn-one'
const ANSWER_B = 'b2-answer-turn-two'
const FILLER = '慢放窗口填充内容，逐字符流式拉长 turn。'
const ANSWER_EDIT_2 = 'b2-answer-second-edit'

let failed = 0
function pass(name) {
  console.log(`PASS ${name}`)
}
function fail(name, detail) {
  failed += 1
  console.log(`FAIL ${name}`)
  console.error(`  [${name}] ${detail}`)
}
function assert(name, cond, detail = '') {
  if (cond) pass(name)
  else fail(name, detail)
}

const EDIT_BUTTON = '[data-testid="msg-edit-button"]'
const USER_GROUP = 'div.group\\/user'

/** 条件轮询编辑按钮总数直到等于期望值（DOM 反应滞后容忍；判定重算非盲等）。 */
async function pollEditCount(page, expected, { timeoutMs = 15_000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs
  let n = -1
  while (Date.now() < deadline) {
    n = await page.locator(EDIT_BUTTON).count()
    if (n === expected) return n
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return n
}

async function pollUiHtml(page, predicate, { timeoutMs = 30_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let html = ''
  while (Date.now() < deadline) {
    html = await page.evaluate(() => document.body.innerHTML)
    if (predicate(html)) return html
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return html
}

/** 条件等待事件日志中该 session 的 text_delta 达到基线增量（turn 进行中的确定性证据）。 */
async function waitForTextDeltaCount(protocol, sid, baseline, minCount, { timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const n = protocol.events.filter(
      (e) => e.type === 'message.text_delta' && (e.payload?.sessionId === undefined || e.payload?.sessionId === sid),
    ).length
    if (n - baseline >= minCount) return n
    if (Date.now() >= deadline) {
      throw new Error(`text_delta 等待超时（baseline=${baseline} now=${n} 需要≥${baseline + minCount}；turn 可能未起步）`)
    }
    await new Promise((r) => setTimeout(r, 200))
  }
}

/** UI 编辑：hover 指定 user 气泡 → 点其编辑按钮 → composer 全选重输 → 提交（T1 同款）。 */
async function editViaUi(page, groupText, newText) {
  const group = page.locator(USER_GROUP).filter({ hasText: groupText }).first()
  await group.hover()
  await group.locator(EDIT_BUTTON).click()
  const composer = page.locator('[data-testid="user-bubble-edit-composer"]')
  await composer.waitFor({ state: 'visible', timeout: 15_000 })
  const input = composer.locator('[contenteditable]')
  await input.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(newText)
  await page.locator('[data-testid="user-bubble-edit-submit"]').click()
}

async function main() {
  const { createInstance } = await import(pathToFileURL(path.join(VERIFY_LIB, 'instance.mjs')).href)
  const instance = createInstance({
    repo: REPO,
    name: `edit-resend-b2-${process.pid}-${Date.now().toString(36)}`,
    background: true,
    llm: {
      // tps=2 → 每字符 ~125ms：首次编辑触发的慢放轮 ~350 字 ≈ 44s「生成中」窗口
      tps: 2,
      responses: [
        { text: ANSWER_A, stopReason: 'stop' },
        { text: ANSWER_B, stopReason: 'stop' },
        { text: FILLER.repeat(20), stopReason: 'stop' },
        { text: ANSWER_EDIT_2, stopReason: 'stop' },
      ],
    },
  })

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-resend-b2-cwd-'))
  try {
    await runProbe(instance, cwd)
  } finally {
    await instance.dispose().catch((e) => {
      console.error('[dispose] 失败（数据目录保留定位）:', e?.message ?? e)
      if (instance.pid) console.error(`[dispose] 残留 PID=${instance.pid}（按 PID 核对后处置，勿宽泛 pkill）`)
    })
    fs.rmSync(cwd, { recursive: true, force: true })
  }

  console.log(failed === 0 ? 'B2 result: PASS' : `B2 result: FAIL (${failed} sentinel(s) failed)`)
  process.exit(failed === 0 ? 0 : 1)
}

/** 探针主体（cyc 拆分：阶段体见 openSession / runTwoTurns / firstEditWhileGenerating / secondEditSentinel——时序逐字保持）。 */
async function runProbe(instance, cwd) {
  await instance.launch()
  await instance.waitReady()
  const page = await instance.page()
  const protocol = await instance.protocol()

  const sid = await openSession(protocol, page, cwd)
  await runTwoTurns(protocol, sid)
  await assertOnlyLastTurnEditable(page)

  const { deltaBaseline, since3 } = await firstEditWhileGenerating(protocol, page, sid)
  await assertNoEditEntryWhileGenerating(protocol, sid, page, deltaBaseline)

  const since4 = await waitForFirstEditTurnEnd(protocol, sid, page, since3)
  await secondEditSentinel(instance, protocol, page, sid, since4)
}

/** 建会话 + 激活（展开默认分组 + 点首行）。 */
async function openSession(protocol, page, cwd) {
  const created = await protocol.call('session.create', { cwd, label: 'edit-resend-b2' }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error(`session.create 未返回 sessionId: ${JSON.stringify(created).slice(0, 300)}`)
  await protocol.subscribe(sid)
  const head = page.locator('[data-testid="default-project-head"]')
  await head.waitFor({ state: 'visible', timeout: 30_000 })
  const collapsed = page.locator('[data-testid="default-project-head"][data-expanded="false"]')
  if ((await collapsed.count()) > 0) {
    await collapsed.locator('[data-testid="default-project-anchor"]').click()
  }
  await page.locator('.session-item').first().waitFor({ state: 'visible', timeout: 15_000 })
  await page.locator('.session-item').first().click({ timeout: 30_000 })
  return sid
}

/** 两轮对话（A/B 消息），快速收尾。 */
async function runTwoTurns(protocol, sid) {
  const since1 = protocol.events.length
  await protocol.send(sid, `第一轮消息 ${MSG_A}`)
  const end1 = await protocol.waitTurnEnd(sid, { since: since1, timeoutMs: 180_000 })
  if (!end1.ok) throw new Error(`第一轮未正常收尾: ${end1.type}`)
  const since2 = protocol.events.length
  await protocol.send(sid, `第二轮消息 ${MSG_B}`)
  const end2 = await protocol.waitTurnEnd(sid, { since: since2, timeoutMs: 180_000 })
  if (!end2.ok) throw new Error(`第二轮未正常收尾: ${end2.type}`)
}

/** ONLY_LAST_TURN_EDITABLE：按钮总数=1 且在最后 turn（B 气泡内），A 气泡内为 0。 */
async function assertOnlyLastTurnEditable(page) {
  const total = await pollEditCount(page, 1)
  const groupCount = await page.locator(USER_GROUP).count()
  const inLast = await page.locator(USER_GROUP).filter({ hasText: MSG_B }).locator(EDIT_BUTTON).count()
  const inFirst = await page.locator(USER_GROUP).filter({ hasText: MSG_A }).locator(EDIT_BUTTON).count()
  assert(
    'ONLY_LAST_TURN_EDITABLE',
    total === 1 && groupCount === 2 && inLast === 1 && inFirst === 0,
    `总数=${total} 气泡组=${groupCount} 末turn内=${inLast} 首turn内=${inFirst}`,
  )
}

/** 首次编辑 MSG_B → EDIT_1（触发慢放轮）。返回 text_delta 基线与 since3 锚。 */
async function firstEditWhileGenerating(protocol, page, sid) {
  await editViaUi(page, MSG_B, `第一次编辑后的消息 ${EDIT_1}`)
  const since3 = protocol.events.length
  const deltaBaseline = protocol.events.filter((e) => e.type === 'message.text_delta').length
  await waitForTextDeltaCount(protocol, sid, deltaBaseline, 3)
  console.log('  [generating] 慢放 turn 流式中（3+ text_delta）')
  return { deltaBaseline, since3 }
}

/** NO_EDIT_ENTRY_WHILE_GENERATING：生成中按钮数=0，并在持续流式中保持 0。 */
async function assertNoEditEntryWhileGenerating(protocol, sid, page, deltaBaseline) {
  const midCount = await pollEditCount(page, 0, { timeoutMs: 10_000 })
  await waitForTextDeltaCount(protocol, sid, deltaBaseline, 6)
  const stillCount = await page.locator(EDIT_BUTTON).count()
  assert(
    'NO_EDIT_ENTRY_WHILE_GENERATING',
    midCount === 0 && stillCount === 0,
    `流式初期=${midCount} 持续流式中=${stillCount}（期望均 0）`,
  )
}

/** 等首次编辑轮收尾；编辑入口应重新出现在最后 turn（二次编辑前置）。返回 since4 锚。 */
async function waitForFirstEditTurnEnd(protocol, sid, page, since3) {
  const end3 = await protocol.waitTurnEnd(sid, { since: since3, timeoutMs: 180_000 })
  if (!end3.ok) throw new Error(`首次编辑轮未正常收尾: ${end3.type}`)
  const afterTurn3 = await pollEditCount(page, 1)
  if (afterTurn3 !== 1) throw new Error(`首次编辑收尾后编辑按钮数=${afterTurn3}（期望 1，二次编辑前置不成立）`)
  return protocol.events.length
}

/** 二次编辑 EDIT_1 → EDIT_2 + SECOND_EDIT_ACCEPTED 哨兵。 */
async function secondEditSentinel(instance, protocol, page, sid, since4) {
  await editViaUi(page, EDIT_1, `第二次编辑后的消息 ${EDIT_2}`)
  const end4 = await protocol.waitTurnEnd(sid, { since: since4, timeoutMs: 180_000 })
  if (!end4.ok) throw new Error(`二次编辑轮未正常收尾: ${end4.type}`)

  // SECOND_EDIT_ACCEPTED：末次请求含 EDIT_2、不含 EDIT_1（被替换稿），UI 显示新稿
  const requests = instance.mockLlm.requests
  const uiHtml = await pollUiHtml(page, (html) => html.includes(EDIT_2))
  if (requests.length < 4) {
    fail('SECOND_EDIT_ACCEPTED', `mock 请求数=${requests.length}（期望 ≥4：两轮 + 两次编辑）`)
    return
  }
  const lastRequest = JSON.stringify(requests[requests.length - 1].messages ?? [])
  assert(
    'SECOND_EDIT_ACCEPTED',
    !lastRequest.includes(EDIT_1) && lastRequest.includes(EDIT_2) && uiHtml.includes(EDIT_2),
    `末请求含上稿=${lastRequest.includes(EDIT_1)} 含新稿=${lastRequest.includes(EDIT_2)} UI 含新稿=${uiHtml.includes(EDIT_2)}`,
  )
}

main().catch((e) => {
  console.error('[B2] 探针异常退出:', e?.message ?? e)
  if (e?.hint) console.error('hint:', e.hint)
  process.exit(1)
})
