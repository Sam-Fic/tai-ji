#!/usr/bin/env node
/**
 * T1 真机端到端探针（edit-resend acceptance T1）：UI 编辑最后一条 user 消息并重发，
 * 判定模型请求体、会话树活跃链、UI、session 文件四面。
 *
 * 装配 = verify-taiji mock-http 通道（createInstance + llm.responses，真实 Electron +
 * runtime + pi + 扩展装载；请求记录在 instance.mockLlm.requests——「模型上下文不含旧消息」
 * 的唯一可观测面）。幂等可重跑：每次自建实例与数据目录（~/.taiji-dev/verify-* mkdtemp，
 * dispose 删除），后台启动（TAIJI_DEV_BACKGROUND=1），按 PID 收尾清理。
 *
 * 断言哨兵（docs/edit-resend/acceptance.md 断言清单）：
 *   CONTEXT_EXCLUDES_OLD / EDITED_PROMPT_ON_REWOUND_CHAIN / OLD_OFF_ACTIVE_CHAIN /
 *   UI_EXCLUDES_OLD / NO_NEW_SESSION_FILE / FILE_APPEND_ONLY
 * 退出码：0 = 全部哨兵 PASS；1 = 任一 FAIL。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const VERIFY_LIB = path.join(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib')

const OLD_SENTINEL = 'OLD-MSG-7c1e'
const EDITED_SENTINEL = 'EDITED-MSG-9d2f'
const OLD_ANSWER = 'OLD-ANSWER-A1'
const EDITED_ANSWER = 'EDITED-ANSWER-B2'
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

/** <dataDir>/agent/sessions 下 session JSONL 文件总数（NO_NEW_SESSION_FILE 判据）。 */
function countSessionFiles(dataDir) {
  const root = path.join(dataDir, 'agent', 'sessions')
  let count = 0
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
      else if (e.name.endsWith('.jsonl')) count += 1
    }
  }
  return count
}

/**
 * 文件尾回放（leaf = 文件尾，沿 parentId 到根）：返回全量 entries、byId、活跃链（根→叶序）
 * 与 complete 标记。探针只读打开（设计保护范围：session 文件可被探针写入的只有被驱动链）。
 */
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

function entryText(entry) {
  if (!entry || entry.type !== 'message') return ''
  const c = entry.message?.content
  return typeof c === 'string' ? c : JSON.stringify(c ?? '')
}

function findEntry(entries, role, needle) {
  return entries.find(
    (e) => e?.type === 'message' && e.message?.role === role && JSON.stringify(e.message?.content ?? '').includes(needle),
  )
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

/** 条件轮询 UI HTML 直到谓词成立（complete 帧 ≠ 渲染完成，等 UI 侧信号）。 */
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

async function main() {
  const { createInstance } = await import(pathToFileURL(path.join(VERIFY_LIB, 'instance.mjs')).href)
  const instance = createInstance({
    repo: REPO,
    name: `edit-resend-t1-${process.pid}-${Date.now().toString(36)}`,
    background: true,
    llm: {
      responses: [
        { text: OLD_ANSWER, stopReason: 'stop' },
        { text: EDITED_ANSWER, stopReason: 'stop' },
      ],
    },
  })

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-resend-t1-cwd-'))
  try {
    await runProbe(instance, cwd)
  } finally {
    await instance.dispose().catch((e) => {
      console.error('[dispose] 失败（数据目录保留定位）:', e?.message ?? e)
      if (instance.pid) console.error(`[dispose] 残留 PID=${instance.pid}（按 PID 核对后处置，勿宽泛 pkill）`)
    })
    fs.rmSync(cwd, { recursive: true, force: true })
  }

  console.log(failed === 0 ? 'T1 result: PASS' : `T1 result: FAIL (${failed} sentinel(s) failed)`)
  process.exit(failed === 0 ? 0 : 1)
}

/** 探针主体（cyc 拆分：阶段体见各 runXxx / captureXxx / assertXxx 函数——时序逐字保持）。 */
async function runProbe(instance, cwd) {
  await instance.launch()
  await instance.waitReady()
  const page = await instance.page()
  const protocol = await instance.protocol()

  const sid = await openSession(protocol, page, cwd)
  const requests = await runFirstTurn(instance, protocol, sid)
  const baseline = captureBaseline(instance, sid)

  const since2 = await performUiEdit(page, protocol)
  await runSecondTurn(protocol, sid, since2)

  assertContextSentinel(requests)
  assertEditedOnChain(baseline)
  assertOldOffChain(baseline)
  await assertUiSentinel(page)
  assertFileSentinels(instance, baseline)
}

/** 建会话 + 激活（协议建会话不改变 renderer 激活态，A 通道断言前必须点侧栏行）。 */
async function openSession(protocol, page, cwd) {
  const created = await protocol.call('session.create', { cwd, label: 'edit-resend-t1' }, { timeoutMs: 120_000 })
  const sid = created.session?.id
  if (!sid) throw new Error(`session.create 未返回 sessionId: ${JSON.stringify(created).slice(0, 300)}`)
  await protocol.subscribe(sid)
  await ensureSidebarExpanded(page)
  await page.locator('.session-item').first().click({ timeout: 30_000 })
  return sid
}

/** 第一轮：旧消息（哨兵 OLD-MSG-7c1e）+ RF-3 装配前置断言。返回 mock 请求记录供哨兵 ① 消费。 */
async function runFirstTurn(instance, protocol, sid) {
  const since1 = protocol.events.length
  await protocol.send(sid, `这是将被编辑的旧消息 ${OLD_SENTINEL}`)
  const end1 = await protocol.waitTurnEnd(sid, { since: since1, timeoutMs: 180_000 })
  if (!end1.ok) throw new Error(`第一轮未正常收尾: ${end1.type} stop=${end1.payload?.stopReason ?? ''}`)

  // RF-3 缓解前置断言：主会话确实走 mock-http 通道（requests 非空 = 请求真打到 mock）。
  // 前置断言失败 = 装配异常非功能失败，按探针异常退出（exit 1，不出哨兵行）。
  const requests = instance.mockLlm.requests
  console.log('  [precondition] first-turn mock requests =', requests.length)
  if (requests.length < 1) {
    throw new Error('RF-3 命中：第一轮后 mock 请求记录为空（实例装配异常 / 模板残留 provider 抢占）')
  }
  if (!JSON.stringify(requests[0].messages ?? []).includes(OLD_SENTINEL)) {
    throw new Error('第一轮请求不含旧哨兵（记录错位，装配异常）')
  }
  return requests
}

/** 编辑前基线：session 文件字节 + 文件数 + 旧 user/assistant entry 定位。 */
function captureBaseline(instance, sid) {
  const sessionFile = findSessionFile(instance.dataDir, sid)
  if (!sessionFile) throw new Error('第一轮后未定位到 pi session JSONL 文件')
  const bytesBefore = fs.readFileSync(sessionFile)
  const fileCountBefore = countSessionFiles(instance.dataDir)
  const preEntries = replaySessionFile(sessionFile)
  const oldUserEntry = findEntry(preEntries.entries, 'user', OLD_SENTINEL)
  const oldAssistantEntry = findEntry(preEntries.entries, 'assistant', OLD_ANSWER)
  if (!oldUserEntry?.id) throw new Error('文件中未找到旧 user entry（哨兵缺失）')
  return { sessionFile, bytesBefore, fileCountBefore, oldUserEntry, oldAssistantEntry }
}

/** UI 编辑：hover 气泡 → 点编辑按钮 → 全选重输 → 提交。返回提交时刻事件数（第二轮轮末锚）。 */
async function performUiEdit(page, protocol) {
  const editButton = page.locator('[data-testid="msg-edit-button"]')
  await editButton.waitFor({ state: 'visible', timeout: 30_000 })
  const buttonCount = await editButton.count()
  if (buttonCount !== 1) throw new Error(`编辑按钮数=${buttonCount}（期望 1：仅最后 user turn 可编辑）`)
  // 操作行 group-hover 激活（opacity-0 + pointer-events-none 直至悬停 group/user 行——
  // 直接 hover 按钮会被祖先拦截指针事件，探针首跑实测）：先悬停气泡行再点按钮。
  await page.locator('div.group\\/user').first().hover()
  await editButton.click()
  const composer = page.locator('[data-testid="user-bubble-edit-composer"]')
  await composer.waitFor({ state: 'visible', timeout: 15_000 })
  const input = composer.locator('[contenteditable]')
  await input.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(EDITED_SENTINEL)
  const since2 = protocol.events.length
  await page.locator('[data-testid="user-bubble-edit-submit"]').click()
  return since2
}

/** 第二轮：编辑重发（树回退 + 投递 + 新回复）。 */
async function runSecondTurn(protocol, sid, since2) {
  const end2 = await protocol.waitTurnEnd(sid, { since: since2, timeoutMs: 180_000 })
  if (!end2.ok) throw new Error(`编辑重发轮未正常收尾: ${end2.type} stop=${end2.payload?.stopReason ?? ''}`)
}

/** ① CONTEXT_EXCLUDES_OLD：编辑重发后的模型请求不含旧消息、含编辑后文本。 */
function assertContextSentinel(requests) {
  if (requests.length < 2) {
    fail('CONTEXT_EXCLUDES_OLD', `编辑重发后 mock 请求数=${requests.length}（期望 ≥2）`)
    return
  }
  const second = JSON.stringify(requests[1].messages ?? [])
  assert(
    'CONTEXT_EXCLUDES_OLD',
    !second.includes(OLD_SENTINEL) && second.includes(EDITED_SENTINEL),
    `第二请求含旧哨兵=${second.includes(OLD_SENTINEL)} 含编辑哨兵=${second.includes(EDITED_SENTINEL)}`,
  )
}

/** ② EDITED_PROMPT_ON_REWOUND_CHAIN：编辑 entry 在活跃链上、父节点 = taiji:edited label 锚。 */
function assertEditedOnChain({ sessionFile, oldUserEntry }) {
  const after = replaySessionFile(sessionFile)
  const editedEntry = findEntry(after.entries, 'user', EDITED_SENTINEL)
  const chainIds = new Set(after.chain.map((e) => e.id))
  const labelOnChain = after.chain.find((e) => e?.type === 'label' && e.label === EDIT_LABEL)
  assert(
    'EDITED_PROMPT_ON_REWOUND_CHAIN',
    Boolean(editedEntry?.id) &&
      chainIds.has(editedEntry.id) &&
      typeof editedEntry.parentId === 'string' &&
      after.byId.get(editedEntry.parentId)?.type === 'label' &&
      after.byId.get(editedEntry.parentId)?.label === EDIT_LABEL &&
      after.byId.get(editedEntry.parentId)?.parentId === oldUserEntry.parentId,
    `edited=${editedEntry?.id ?? 'missing'} parentId=${JSON.stringify(editedEntry?.parentId)} labelOnChain=${labelOnChain?.id ?? 'none'} oldParent=${JSON.stringify(oldUserEntry.parentId)} complete=${after.complete}`,
  )
}

/** ③ OLD_OFF_ACTIVE_CHAIN：旧 user 与旧 assistant 都离开活跃链。 */
function assertOldOffChain({ sessionFile, oldUserEntry, oldAssistantEntry }) {
  const after = replaySessionFile(sessionFile)
  const chainIds = new Set(after.chain.map((e) => e.id))
  assert(
    'OLD_OFF_ACTIVE_CHAIN',
    Boolean(oldAssistantEntry?.id) && !chainIds.has(oldUserEntry.id) && !chainIds.has(oldAssistantEntry.id),
    `oldUser=${oldUserEntry.id} oldAssistant=${oldAssistantEntry?.id ?? 'missing'} chainSize=${chainIds.size}`,
  )
}

/** ④ UI_EXCLUDES_OLD：编辑提交并等 turn 结束后，页面不含旧哨兵、含编辑哨兵。 */
async function assertUiSentinel(page) {
  const uiHtml = await pollUiHtml(
    page,
    (html) => !html.includes(OLD_SENTINEL) && html.includes(EDITED_SENTINEL),
  )
  assert(
    'UI_EXCLUDES_OLD',
    !uiHtml.includes(OLD_SENTINEL) && uiHtml.includes(EDITED_SENTINEL) && uiHtml.includes(EDITED_ANSWER),
    `含旧哨兵=${uiHtml.includes(OLD_SENTINEL)} 含编辑哨兵=${uiHtml.includes(EDITED_SENTINEL)} 含新回复=${uiHtml.includes(EDITED_ANSWER)}`,
  )
}

/** ⑤⑥ 文件面哨兵：NO_NEW_SESSION_FILE（不 fork 新文件）+ FILE_APPEND_ONLY（前缀不变）。 */
function assertFileSentinels(instance, { sessionFile, bytesBefore, fileCountBefore }) {
  const fileCountAfter = countSessionFiles(instance.dataDir)
  assert('NO_NEW_SESSION_FILE', fileCountAfter === fileCountBefore, `before=${fileCountBefore} after=${fileCountAfter}`)

  const bytesAfter = fs.readFileSync(sessionFile)
  const prefixPreserved =
    bytesAfter.length >= bytesBefore.length &&
    bytesBefore.equals(bytesAfter.subarray(0, bytesBefore.length))
  assert('FILE_APPEND_ONLY', prefixPreserved, `before=${bytesBefore.length}B after=${bytesAfter.length}B prefix=${prefixPreserved}`)
}

main().catch((e) => {
  console.error('[T1] 探针异常退出:', e?.message ?? e)
  if (e?.hint) console.error('hint:', e.hint)
  process.exit(1)
})
