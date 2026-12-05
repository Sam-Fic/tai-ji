#!/usr/bin/env node
/**
 * B1 真机忙碌拒绝与解除探针（edit-resend acceptance B1）：turn 进行中经 WS 直达
 * session.editAndResend → busy 且零副作用（不回退、不投递）；turn 结束后重试 → 受理并完成。
 *
 * 装配 = verify-taiji mock-http 通道（真实 Electron + runtime + pi + 扩展装载；请求记录在
 * instance.mockLlm.requests）。慢放 = llm.tps 节流（mock LLM 逐字符 SSE，~400 字 × tps=2
 * ≈ 45s busy 窗口）。幂等可重跑：每次自建实例与数据目录（dispose 删除），后台启动，
 * 按 PID 收尾清理。
 *
 * 等待语义（ADR-0190）：turn 结束走 waitTurnEnd 事件 + session.occupancy idle 帧双门，
 * 零墙钟兜底；唯一的时间形态是条件轮询的判定窗口（验收基建白名单形态）。
 *
 * 断言哨兵（docs/edit-resend/acceptance.md 断言清单 B1 行）：
 *   BUSY_REFUSED_NO_NAV     忙时 reply edited:false,error:'busy'；活跃链仍含目标；
 *                           无新增 mock 请求；文件无 taiji:edited 锚（零副作用四合一）
 *   RETRY_AFTER_IDLE_ACCEPTED  空闲后重试 reply edited:true；新一轮请求不含旧哨兵、含编辑稿
 * 退出码：0 = 全部哨兵 PASS；1 = 任一 FAIL。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const VERIFY_LIB = path.join(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib')

const OLD_SENTINEL = 'OLD-MSG-7c1e'
const EDITED_SENTINEL = 'EDITED-MSG-9d2f'
const ANSWER_1 = 'busy-t1-answer-short'
const TURN2_FILLER = '慢放窗口填充内容，逐字符流式拉长 turn。'
const ANSWER_3 = 'busy-t3-answer-after-retry'
const EDIT_LABEL = 'taiji:edited'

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

/** pi session JSONL 文件定位（<dataDir>/agent/sessions 递归找文件名含 sid）。 */
function findSessionFile(dataDir, sid) {
  const root = path.join(dataDir, 'agent', 'sessions')
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(full)
      else if (e.name.includes(sid)) return full
    }
  }
  return null
}

/** 文件尾回放（leaf = 文件尾，沿 parentId 到根）：全量 entries、活跃链（根→叶序）。 */
function replaySessionFile(sessionFile) {
  const text = fs.readFileSync(sessionFile, 'utf8')
  const entries = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t === '') continue
    try {
      entries.push(JSON.parse(t))
    } catch {
      /* 坏行跳过（append-only JSONL 不应有；防御） */
    }
  }
  const byId = new Map()
  for (const e of entries) {
    if (e && typeof e.id === 'string') byId.set(e.id, e)
  }
  const last = entries[entries.length - 1] ?? null
  const chain = []
  const seen = new Set()
  let cur = last && typeof last.id === 'string' ? last.id : null
  while (cur !== null && cur !== undefined) {
    if (seen.has(cur)) break
    seen.add(cur)
    const e = byId.get(cur)
    if (!e) break
    chain.push(e)
    cur = typeof e.parentId === 'string' ? e.parentId : null
  }
  return { entries, byId, chain }
}

function findEntry(entries, role, needle) {
  return entries.find(
    (e) => e?.type === 'message' && e.message?.role === role && JSON.stringify(e.message?.content ?? '').includes(needle),
  )
}

/**
 * 条件等待事件日志中该 session 的 text_delta 达到基线增量（turn 进行中的确定性证据；
 * 条件轮询判定重算，非盲等）。
 */
async function waitForTextDeltaCount(protocol, sid, baseline, minCount, { timeoutMs = 30_000 } = {}) {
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

async function main() {
  const { createInstance } = await import(pathToFileURL(path.join(VERIFY_LIB, 'instance.mjs')).href)
  const instance = createInstance({
    repo: REPO,
    name: `edit-resend-b1-${process.pid}-${Date.now().toString(36)}`,
    background: true,
    llm: {
      // tps=2 → 每字符 ~125ms：长回复 ~350 字 ≈ 44s busy 窗口；短回复各 ~2.5s
      tps: 2,
      responses: [
        { text: ANSWER_1, stopReason: 'stop' },
        { text: TURN2_FILLER.repeat(20), stopReason: 'stop' },
        { text: ANSWER_3, stopReason: 'stop' },
      ],
    },
  })

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-resend-b1-cwd-'))
  try {
    await runProbe(instance, cwd)
  } finally {
    await instance.dispose().catch((e) => {
      console.error('[dispose] 失败（数据目录保留定位）:', e?.message ?? e)
      if (instance.pid) console.error(`[dispose] 残留 PID=${instance.pid}（按 PID 核对后处置，勿宽泛 pkill）`)
    })
    fs.rmSync(cwd, { recursive: true, force: true })
  }

  console.log(failed === 0 ? 'B1 result: PASS' : `B1 result: FAIL (${failed} sentinel(s) failed)`)
  process.exit(failed === 0 ? 0 : 1)
}

/** 探针主体（cyc 拆分：阶段体见 runXxx / locateTargetEntry / assertXxx——时序逐字保持）。 */
async function runProbe(instance, cwd) {
  await instance.launch()
  await instance.waitReady()
  const page = await instance.page()
  const protocol = await instance.protocol()

  const sid = await openSession(protocol, page, cwd)
  const { requests, targetId, sessionFile, oldUserEntry } = await setupBusyTarget(instance, protocol, sid)

  const since2 = await startBusyWindow(protocol, sid)
  const requestsAtBusyCall = requests.length
  await callDuringBusy(protocol, sid, targetId, sessionFile, oldUserEntry, requests, requestsAtBusyCall)
  await waitIdle(protocol, sid, since2)

  await retryAfterIdle(protocol, sid, targetId, requests, requestsAtBusyCall)
}

/** 建会话 + 激活（协议建会话不改变 renderer 激活态，须点侧栏行）。 */
async function openSession(protocol, page, cwd) {
  const created = await protocol.call('session.create', { cwd, label: 'edit-resend-b1' }, { timeoutMs: 120_000 })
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

/** 第一轮（被编辑目标）+ RF-3 前置断言 + 目标定位（history u-<uuid> 与文件 entry 双源）。 */
async function setupBusyTarget(instance, protocol, sid) {
  const since1 = protocol.events.length
  await protocol.send(sid, `这是将被编辑的旧消息 ${OLD_SENTINEL}`)
  const end1 = await protocol.waitTurnEnd(sid, { since: since1, timeoutMs: 180_000 })
  if (!end1.ok) throw new Error(`第一轮未正常收尾: ${end1.type} stop=${end1.payload?.stopReason ?? ''}`)

  // RF-3 缓解前置断言：主会话确实走 mock-http 通道（前置失败 = 装配异常，异常退出）
  const requests = instance.mockLlm.requests
  console.log('  [precondition] first-turn mock requests =', requests.length)
  if (requests.length < 1) {
    throw new Error('RF-3 命中：第一轮后 mock 请求记录为空（实例装配异常 / 模板残留 provider 抢占）')
  }

  // 目标定位：history 活跃链上的旧 user 消息（live 态 u-<uuid>，locateTarget 通道 a）
  const targetId = await locateHistoryTarget(protocol, sid)

  // 目标在文件活跃链上的前置事实（供 busy 后「仍含目标」对拍）
  const sessionFile = findSessionFile(instance.dataDir, sid)
  if (!sessionFile) throw new Error('第一轮后未定位到 pi session JSONL 文件')
  const before = replaySessionFile(sessionFile)
  const oldUserEntry = findEntry(before.entries, 'user', OLD_SENTINEL)
  if (!oldUserEntry?.id) throw new Error('session 文件未找到旧 user entry（哨兵缺失）')
  const beforeChainIds = new Set(before.chain.map((e) => e.id))
  if (!beforeChainIds.has(oldUserEntry.id)) throw new Error('前置异常：第一轮后目标不在活跃链')

  return { requests, targetId, sessionFile, oldUserEntry }
}

/** history 活跃链上的旧 user 消息定位（live 态 u-<uuid>，locateTarget 通道 a）。 */
async function locateHistoryTarget(protocol, sid) {
  const hist = await protocol.history(sid, { limitTurns: 10 })
  const oldUserMsg = (hist.messages ?? []).find(
    (m) => m.role === 'user' && JSON.stringify(m.content ?? '').includes(OLD_SENTINEL),
  )
  if (!oldUserMsg?.id) throw new Error('history 未定位到被编辑 user 消息 id')
  return oldUserMsg.id
}

/** 第二轮：慢放长回复（busy 窗口）。返回 since2 事件锚（waitIdle 双门输入）。 */
async function startBusyWindow(protocol, sid) {
  const since2 = protocol.events.length
  const deltaBaseline = protocol.events.filter((e) => e.type === 'message.text_delta').length
  await protocol.send(sid, `第二轮长回复请求（填充 ${TURN2_FILLER.slice(0, 8)}）`)
  await waitForTextDeltaCount(protocol, sid, deltaBaseline, 3, { timeoutMs: 60_000 })
  console.log('  [busy-window] 慢放 turn 流式中（3+ text_delta)')
  return since2
}

/** BUSY 期调用 + 零副作用四合一哨兵（BUSY_REFUSED_NO_NAV）。 */
async function callDuringBusy(protocol, sid, targetId, sessionFile, oldUserEntry, requests, requestsAtBusyCall) {
  // 零投递基线语义：text_delta 只能来自 turn 2 自身请求的响应，该请求此刻必然已入账；
  // 此后新增请求 = 编辑尝试引发投递的证据。
  const busyReply = await protocol.call(
    'session.editAndResend',
    { sessionId: sid, targetId, content: `编辑后的消息 ${EDITED_SENTINEL}`, clientUuid: `u-${randomUUID()}` },
    { timeoutMs: 60_000 },
  )
  const busyRefused =
    busyReply?.sessionId === sid && busyReply?.edited === false && busyReply?.error === 'busy'

  // 零副作用四合一：无新增请求 / 目标仍在活跃链 / 无 taiji:edited 锚 / 无投递产物
  const afterBusy = replaySessionFile(sessionFile)
  const afterBusyChainIds = new Set(afterBusy.chain.map((e) => e.id))
  const hasEditedLabel = afterBusy.entries.some((e) => e?.type === 'label' && e.label === EDIT_LABEL)
  assert(
    'BUSY_REFUSED_NO_NAV',
    busyRefused &&
      requests.length === requestsAtBusyCall &&
      afterBusyChainIds.has(oldUserEntry.id) &&
      !hasEditedLabel,
    `reply=${JSON.stringify(busyReply ?? null).slice(0, 200)} 新增请求=${requests.length - requestsAtBusyCall} 目标在链=${afterBusyChainIds.has(oldUserEntry.id)} edited锚=${hasEditedLabel}`,
  )
}

/** 空闲双门：waitTurnEnd + occupancy idle 帧（事件驱动，重试前的确定性空闲证据）。 */
async function waitIdle(protocol, sid, since2) {
  const end2 = await protocol.waitTurnEnd(sid, { since: since2, timeoutMs: 180_000 })
  if (!end2.ok) throw new Error(`慢放轮未正常收尾: ${end2.type} stop=${end2.payload?.stopReason ?? ''}`)
  await protocol.waitFor(
    (e) =>
      e.type === 'session.occupancy' &&
      e.payload?.turn === 'idle' &&
      e.payload?.compacting === false &&
      e.payload?.bash === false &&
      e.payload?.handingOff === false,
    { since: since2, sessionId: sid, timeoutMs: 60_000 },
  )
}

/** RETRY：同一请求重试（同 targetId / content，新 clientUuid）+ 受理哨兵。 */
async function retryAfterIdle(protocol, sid, targetId, requests, requestsAtBusyCall) {
  const since3 = protocol.events.length
  const retryReply = await protocol.call(
    'session.editAndResend',
    { sessionId: sid, targetId, content: `编辑后的消息 ${EDITED_SENTINEL}`, clientUuid: `u-${randomUUID()}` },
    { timeoutMs: 120_000 },
  )
  const retryAccepted = retryReply?.edited === true && typeof retryReply?.submit?.clientUuid === 'string'
  const end3 = await protocol.waitTurnEnd(sid, { since: since3, timeoutMs: 180_000 })
  if (!end3.ok) throw new Error(`编辑重试轮未正常收尾: ${end3.type} stop=${end3.payload?.stopReason ?? ''}`)

  // 新一轮（重试触发的编辑稿）请求不含旧哨兵、含编辑哨兵
  if (requests.length < requestsAtBusyCall + 1) {
    fail(
      'RETRY_AFTER_IDLE_ACCEPTED',
      `mock 请求数=${requests.length}（期望 ≥${requestsAtBusyCall + 1}：重试轮的新请求）`,
    )
    return
  }
  const retryRequest = JSON.stringify(requests[requests.length - 1].messages ?? [])
  assert(
    'RETRY_AFTER_IDLE_ACCEPTED',
    retryAccepted && !retryRequest.includes(OLD_SENTINEL) && retryRequest.includes(EDITED_SENTINEL),
    `reply=${JSON.stringify(retryReply ?? null).slice(0, 200)} 末请求含旧=${retryRequest.includes(OLD_SENTINEL)} 含编辑=${retryRequest.includes(EDITED_SENTINEL)}`,
  )
}

main().catch((e) => {
  console.error('[B1] 探针异常退出:', e?.message ?? e)
  if (e?.hint) console.error('hint:', e.hint)
  process.exit(1)
})
