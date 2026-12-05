#!/usr/bin/env node
/**
 * T2 真机持久性探针（edit-resend acceptance T2）：编辑重发后切走再切回 session，再重启
 * 实例重开 session，判定 history、UI 与文件重放（label 锚使重启后回退不复活）。
 *
 * 装配 = verify-taiji mock-http 通道（真实 Electron + runtime + pi；编辑动作经 WS
 * session.editAndResend 直达 runtime 编排——T2 判定对象是持久性不是 UI 链路，UI 编辑链
 * 由 T1 承载）。幂等可重跑：每次自建实例与数据目录（dispose 删除），后台启动，按 PID
 * 收尾清理。RF-4 缓解：重启前不发新消息、不读重启后的 requests（mock server 重建）。
 *
 * 断言哨兵：REOPEN_EXCLUDES_OLD / RESTART_EXCLUDES_OLD / HISTORY_EXCLUDES_OLD /
 * REWIND_SURVIVES_RESTART。退出码：0 = 全 PASS；1 = 任一 FAIL。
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
const OLD_ANSWER = 'OLD-ANSWER-A1'
const EDITED_ANSWER = 'EDITED-ANSWER-B2'
const EDIT_LABEL = 'taiji:edited'
const SESSION_A_LABEL = 'edit-resend-t2-a'
const SESSION_B_LABEL = 'edit-resend-t2-b'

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

/** 文件尾回放（leaf = 文件尾，沿 parentId 到根）。 */
function replaySessionFile(sessionFile) {
  const text = fs.readFileSync(sessionFile, 'utf8')
  const entries = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t === '') continue
    try {
      entries.push(JSON.parse(t))
    } catch {
      /* 坏行跳过 */
    }
  }
  const byId = new Map()
  for (const e of entries) {
    if (e && typeof e.id === 'string') byId.set(e.id, e)
  }
  const last = entries[entries.length - 1] ?? null
  const chain = []
  const seen = new Set()
  let complete = true
  let cur = last && typeof last.id === 'string' ? last.id : null
  while (cur !== null && cur !== undefined) {
    if (seen.has(cur)) {
      complete = false
      break
    }
    seen.add(cur)
    const e = byId.get(cur)
    if (!e) {
      complete = false
      break
    }
    chain.push(e)
    cur = typeof e.parentId === 'string' ? e.parentId : null
  }
  return { entries, byId, chain, complete }
}

function findEntry(entries, role, needle) {
  return entries.find(
    (e) => e?.type === 'message' && e.message?.role === role && JSON.stringify(e.message?.content ?? '').includes(needle),
  )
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

/** 展开默认项目分组（新实例缺省折叠——未展开时 .session-item 不在 DOM，e2e-map 探针首跑实测）。 */
async function ensureSidebarExpanded(page) {
  // 先等 head 出现（session 落入默认区后才有头行——过早探测会漏点，探针首跑实测竞态）；
  // 开合点击锚 = default-project-anchor（head 整行是拖拽落点，点行体不触发开合——DefaultProjectHead 模板）
  const head = page.locator('[data-testid="default-project-head"]')
  await head.waitFor({ state: 'visible', timeout: 30_000 })
  const collapsed = page.locator('[data-testid="default-project-head"][data-expanded="false"]')
  if ((await collapsed.count()) > 0) {
    await collapsed.locator('[data-testid="default-project-anchor"]').click()
  }
  await page.locator('.session-item').first().waitFor({ state: 'visible', timeout: 15_000 })
}

/**
 * 点侧栏会话行（展开前置见 ensureSidebarExpanded）：按候选文本依次匹配——内存态行显示
 * label，重启后磁盘重放行显示 pi 会话 title（= cwd 目录名，label 不入盘显示名）——探针
 * 实测两种形态，故重开路径传 cwd 目录名备选。
 */
async function activateSession(page, ...textCandidates) {
  await ensureSidebarExpanded(page)
  for (const text of textCandidates) {
    const row = page.locator(`.session-item:has-text("${text}")`).first()
    try {
      await row.waitFor({ state: 'visible', timeout: 8_000 })
      await row.click()
      return
    } catch {
      /* 换下一候选 */
    }
  }
  // 诊断留痕：行文本与候选失配时 dump 全部行文本（title 形态 / 列表加载时序归因用）
  const texts = await page.$$eval('.session-item', (nodes) => nodes.map((n) => n.textContent?.trim().slice(0, 60)))
  throw new Error(`侧栏行未命中任一候选=${JSON.stringify(textCandidates)}；现有行文本=${JSON.stringify(texts)}`)
}

async function main() {
  const { createInstance } = await import(pathToFileURL(path.join(VERIFY_LIB, 'instance.mjs')).href)
  const instance = createInstance({
    repo: REPO,
    name: `edit-resend-t2-${process.pid}-${Date.now().toString(36)}`,
    background: true,
    llm: {
      responses: [
        { text: OLD_ANSWER, stopReason: 'stop' },
        { text: EDITED_ANSWER, stopReason: 'stop' },
      ],
    },
  })

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-resend-t2-cwd-'))
  try {
    await runProbe(instance, cwd)
  } finally {
    await instance.dispose().catch((e) => {
      console.error('[dispose] 失败（数据目录保留定位）:', e?.message ?? e)
      if (instance.pid) console.error(`[dispose] 残留 PID=${instance.pid}（按 PID 核对后处置，勿宽泛 pkill）`)
    })
    fs.rmSync(cwd, { recursive: true, force: true })
  }

  console.log(failed === 0 ? 'T2 result: PASS' : `T2 result: FAIL (${failed} sentinel(s) failed)`)
  process.exit(failed === 0 ? 0 : 1)
}

/** 探针主体（cyc 拆分：阶段体见 runSessionAWithEdit / reopenSentinel / restartSentinels——时序逐字保持）。 */
async function runProbe(instance, cwd) {
  await instance.launch()
  await instance.waitReady()
  let page = await instance.page()
  let protocol = await instance.protocol()

  const { sid, sessionFile } = await runSessionAWithEdit(instance, protocol, page, cwd)

  // ── REOPEN_EXCLUDES_OLD：切到 session B 再切回 A，UI 与 history 均不含旧哨兵 ──
  await reopenSentinel(protocol, page, cwd, sid)

  // ── 重启实例（RF-4：重启前保存证据引用，重启后不读 requests、不发新消息）──
  await instance.stop()
  await instance.launch()
  await instance.waitReady()
  page = await instance.page()
  protocol = await instance.protocol()

  await restartSentinels(instance, protocol, page, cwd, sid, sessionFile)
}

/** session A：旧消息一轮 + WS 编辑重发 + 双轮收尾与轮数前置断言。 */
async function runSessionAWithEdit(instance, protocol, page, cwd) {
  // ── session A：旧消息一轮 + WS 编辑重发 ──
  const created = await protocol.call('session.create', { cwd, label: SESSION_A_LABEL }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error(`session.create(A) 未返回 sessionId: ${JSON.stringify(created).slice(0, 300)}`)
  await protocol.subscribe(sid)
  await activateSession(page, SESSION_A_LABEL)

  const since1 = protocol.events.length
  await protocol.send(sid, `这是将被编辑的旧消息 ${OLD_SENTINEL}`)
  const end1 = await protocol.waitTurnEnd(sid, { since: since1, timeoutMs: 180_000 })
  if (!end1.ok) throw new Error(`第一轮未正常收尾: ${end1.type}`)
  // 编辑轮游标在第一轮收尾后捕获（waitTurnEnd 的 since 是游标复用——沿用 since1 会重吃第一轮 complete）
  const since2 = protocol.events.length

  const hist = await protocol.history(sid, { limitTurns: 10 })
  const oldUserMsg = (hist.messages ?? []).find(
    (m) => m.role === 'user' && JSON.stringify(m.content ?? '').includes(OLD_SENTINEL),
  )
  if (!oldUserMsg?.id) throw new Error('history 未定位到被编辑 user 消息 id')
  const sessionFile = findSessionFile(instance.dataDir, sid)
  if (!sessionFile) throw new Error('第一轮后未定位到 pi session JSONL')

  // WS 直达编辑重发（runtime 编排：定位 → __taiji_nav__ taiji:edited → 复核 → 内核投递）
  const reply = await protocol.call(
    'session.editAndResend',
    { sessionId: sid, targetId: oldUserMsg.id, content: `编辑后的消息 ${EDITED_SENTINEL}`, clientUuid: `u-${randomUUID()}` },
    { timeoutMs: 120_000 },
  )
  if (!reply.edited) throw new Error(`session.editAndResend 未受理: ${JSON.stringify(reply).slice(0, 300)}`)
  // 受理后内核投递 → pi 新 turn
  const end2 = await protocol.waitTurnEnd(sid, { since: since2, timeoutMs: 180_000 })
  if (!end2.ok) throw new Error(`编辑重发轮未正常收尾: ${end2.type}`)
  const turns = protocol.events.filter((e) => e.type === 'message.complete')
  if (turns.length < 2) throw new Error(`complete 轮数=${turns.length}（期望 2：旧轮 + 编辑重发轮）`)

  return { sid, sessionFile }
}

/** REOPEN_EXCLUDES_OLD：建 session B 切走再切回 A，UI 与 history 均不含旧哨兵。 */
async function reopenSentinel(protocol, page, cwd, sid) {
  const createdB = await protocol.call('session.create', { cwd, label: SESSION_B_LABEL }, { timeoutMs: 120_000 })
  const sidB = createdB.session?.id
  if (!sidB) throw new Error('session.create(B) 未返回 sessionId')
  await protocol.subscribe(sidB)
  await activateSession(page, SESSION_B_LABEL)
  await activateSession(page, SESSION_A_LABEL)
  // 等切回 A 的内容渲染完成（切走瞬间 B 视图即满足「不含旧」，早退会误判——等编辑哨兵回显）
  const reopenHtml = await pollUiHtml(page, (html) => !html.includes(OLD_SENTINEL) && html.includes(EDITED_SENTINEL))
  const histA = await protocol.history(sid, { limitTurns: 10 })
  const reopenHistClean = !JSON.stringify(histA.messages ?? []).includes(OLD_SENTINEL)
  assert(
    'REOPEN_EXCLUDES_OLD',
    !reopenHtml.includes(OLD_SENTINEL) && reopenHtml.includes(EDITED_SENTINEL) && reopenHistClean,
    `UI 含旧=${reopenHtml.includes(OLD_SENTINEL)} UI 含编辑=${reopenHtml.includes(EDITED_SENTINEL)} history 含旧=${!reopenHistClean}`,
  )
}

/** 重启后三哨兵：RESTART_EXCLUDES_OLD + HISTORY_EXCLUDES_OLD + REWIND_SURVIVES_RESTART。 */
async function restartSentinels(instance, protocol, page, cwd, sid, sessionFile) {
  // 重启后重开 session A（磁盘重放行 title = cwd 目录名——label 不入盘显示名，传备选）
  await activateSession(page, SESSION_A_LABEL, path.basename(cwd))
  // 等重开后 A 的对话流渲染完成（重开瞬间落地页/空视图同样「不含旧」，早退会误判——等编辑哨兵回显）
  const restartHtml = await pollUiHtml(page, (html) => !html.includes(OLD_SENTINEL) && html.includes(EDITED_SENTINEL), { timeoutMs: 45_000 })
  assert(
    'RESTART_EXCLUDES_OLD',
    !restartHtml.includes(OLD_SENTINEL) && restartHtml.includes(EDITED_SENTINEL),
    `UI 含旧=${restartHtml.includes(OLD_SENTINEL)} UI 含编辑=${restartHtml.includes(EDITED_SENTINEL)}`,
  )

  const histAfterRestart = await protocol.history(sid, { limitTurns: 10 })
  assert(
    'HISTORY_EXCLUDES_OLD',
    !JSON.stringify(histAfterRestart.messages ?? []).includes(OLD_SENTINEL) &&
      JSON.stringify(histAfterRestart.messages ?? []).includes(EDITED_SENTINEL),
    `history 含旧=${JSON.stringify(histAfterRestart.messages ?? []).includes(OLD_SENTINEL)}`,
  )
  assertRewindSurvivesRestart(sessionFile)
}

/** REWIND_SURVIVES_RESTART：重启后文件尾回放链仍不含旧 user entry（label 锚在链上）。 */
function assertRewindSurvivesRestart(sessionFile) {
  const after = replaySessionFile(sessionFile)
  const oldUserEntry = findEntry(after.entries, 'user', OLD_SENTINEL)
  const oldAssistantEntry = findEntry(after.entries, 'assistant', OLD_ANSWER)
  const chainIds = new Set(after.chain.map((e) => e.id))
  const labelOnChain = after.chain.find((e) => e?.type === 'label' && e.label === EDIT_LABEL)
  assert(
    'REWIND_SURVIVES_RESTART',
    Boolean(oldUserEntry?.id) &&
      Boolean(oldAssistantEntry?.id) &&
      !chainIds.has(oldUserEntry.id) &&
      !chainIds.has(oldAssistantEntry.id) &&
      Boolean(labelOnChain),
    `oldUser=${oldUserEntry?.id ?? 'missing'} offChain=${!chainIds.has(oldUserEntry?.id ?? '')} labelOnChain=${labelOnChain?.id ?? 'none'} chainSize=${chainIds.size} complete=${after.complete}`,
  )
}

main().catch((e) => {
  console.error('[T2] 探针异常退出:', e?.message ?? e)
  if (e?.hint) console.error('hint:', e.hint)
  process.exit(1)
})
