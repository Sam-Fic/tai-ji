#!/usr/bin/env node
/**
 * B5 真机探针（thinking-time-fix tool-duration-ms 枝）：reload 工具行耗时 = pi 权威 durationMs。
 *
 * 场景（acceptance.md B5）：dev 实例会话 A 跑一回合（思考约 6 秒、bash sleep 2 秒）。回合
 * 定稿后经 CDP 切到会话 B 再切回 A（走文件重放 = reload 链），读工具行耗时——介于 1 秒与
 * 3.5 秒之间（pi 的 durationMs 口径），不接近 8 秒（旧口径从消息开始时刻起算：思考约 6s
 * + 工具 2s ≈ 8s，与权威值差一个思考时长，区间上限即可排除）。另断言探针自持 WS
 * （session.subscribe 后的帧流）中 toolResult 消息体含数值型 durationMs（runtime 透传链
 * 的构造性证据），且展示耗时与 durationMs 同值族。
 *
 * UI 形态事实（同 inflight-time-switch.mjs 实测锚定）：回合落成即折叠，定稿读数前须两层
 * 展开（点 turn-meta 行 → 点卡头 agg-summary-row 打开 tape 窗口）；工具行耗时载体 =
 * agg-tool-duration（formatDuration：≥1s 取整秒「2s」形态）。切换经 CDP 点侧栏
 * （session.switch RPC 只广播激活信号）；切回用稳定锚 .session-item[data-session-id]——
 * 首轮后 faux 改写会话标题，标签文本不可依赖。
 * 装配复用 harness.mjs（boot@320 / wsRoundTrip@166 / historyWindow@210）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { boot, sleep, historyWindow, wsRoundTrip } from '../harness.mjs'

// 与 harness SAMPLE_PROJECT 同源（boot 内部不回传 cwd，B 会话用同一 cwd 保持同项目组）
const SAMPLE_PROJECT = path.join(process.cwd(), 'e2e', 'fixtures', 'sample-project')

// ~20 行 × ~25 字符 ≈ 500 字符 ≈ 125 token ÷ 20tps ≈ 6 秒思考；旧口径 ≈ 6s + 2s ≈ 8s
const THINKING_LINES = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 步：先核对目录结构，再决定读取哪些文件。`)
const steps = [
  {
    thinking: THINKING_LINES.join('\n'),
    toolCalls: [{ name: 'bash', args: { command: 'sleep 2 && echo tdl-done' } }],
    stopReason: 'toolUse',
  },
  { text: '跑完了。', stopReason: 'stop' },
]

const inst = await boot({ steps, label: `tp-duration-a-${Date.now()}`, tps: '20' })
const { ws, sessionId, page, cleanup } = inst
const problems = []
const check = (name, ok, extra) => {
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? `（${extra}）` : ''}`)
  if (!ok) problems.push(name)
}

/** DOM 读数采集体（page.evaluate 注入）：最后一个工具行耗时文本。 */
const DOM_READER = () => {
  const toolRows = document.querySelectorAll('[data-testid="agg-tool-row"]')
  const lastTool = toolRows[toolRows.length - 1]
  return {
    hasToolRow: !!lastTool,
    toolDuration: (lastTool?.querySelector('[data-testid="agg-tool-duration"]')?.textContent ?? '').trim(),
  }
}
const readToolRow = (page) => page.evaluate(DOM_READER)

/** "890ms" / "6s" / "1.2min" / "1m 05s" → 秒；不可解析返回 null。 */
const parseSeconds = (text) => {
  const mm = /^(\d+)m\s+(\d+)s$/.exec(text ?? '')
  if (mm) return parseInt(mm[1], 10) * 60 + parseInt(mm[2], 10)
  const m = /^([\d.]+)(ms|s|min)$/.exec(text ?? '')
  if (!m) return null
  const v = parseFloat(m[1])
  return m[2] === 'ms' ? v / 1000 : m[2] === 'min' ? v * 60 : v
}

/** CDP 点侧栏切会话（稳定锚 = data-session-id，与标题文本无关），等新会话视图就绪。 */
async function switchSession(targetSid) {
  await page.locator(`.session-item[data-session-id="${targetSid}"]`).click({ timeout: 15_000 })
  await page.getByTestId('composer-box').waitFor({ state: 'visible', timeout: 30_000 })
  await sleep(600) // 切回重拉快照（reconcileHistory）应用窗口
}

/** 定稿段读数入口：两层展开（turn-meta 行 → 卡头 agg-summary-row）后读工具行耗时。
 * 状态感知重试（读 disabled / aria-expanded 再决定是否点击，避免盲双击切回折叠态）。 */
async function expandAndRead() {
  const toolRow = page.locator('[data-testid="agg-tool-row"]').last()
  const domClick = (selector) => page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return 'missing'
    if (el.disabled === true) return 'disabled'
    el.click()
    return 'clicked'
  }, selector)
  const metaTestId = await page.evaluate(() => {
    const metas = Array.from(document.querySelectorAll('[data-testid^="turn-meta-"]'))
      .filter((el) => /^turn-meta-\d+$/.test(el.getAttribute('data-testid') ?? ''))
    return metas[metas.length - 1]?.getAttribute('data-testid') ?? ''
  })
  if (!metaTestId) throw new Error('未找到 turn-meta 行（回合元信息未渲染）')

  // ① turn 展开层：summary-row 出现即展开成功；按钮 disabled 时等待快照应用后重读
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await page.locator('[data-testid="agg-summary-row"]').first().isVisible().catch(() => false)) break
    const r = await domClick(`[data-testid="${metaTestId}"] button`)
    if (r === 'missing') throw new Error(`meta 按钮不存在：${metaTestId}`)
    if (r === 'disabled') {
      await sleep(1_500)
      continue
    }
    await sleep(2_000)
  }
  if (!(await page.locator('[data-testid="agg-summary-row"]').first().isVisible().catch(() => false))) {
    throw new Error(`turn 展开后聚合摘要行未出现（meta=${metaTestId}）`)
  }

  // ② 卡头层：aria-expanded=false 才点；true 而 tape 行未出现时等渲染
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await toolRow.isVisible().catch(() => false)) break
    const expanded = await page.evaluate(() => document.querySelector('[data-testid="agg-summary-row"]')?.getAttribute('aria-expanded'))
    if (expanded === 'false') {
      const r = await domClick('[data-testid="agg-summary-row"]')
      if (r !== 'clicked') throw new Error(`聚合卡头不可点（${r}）`)
      await sleep(2_000)
      continue
    }
    await sleep(1_500)
  }
  const problem = (await toolRow.isVisible().catch(() => false))
    ? ''
    : '卡头展开后聚合工具行仍未出现（aria-expanded=' + (await page.evaluate(() => document.querySelector('[data-testid="agg-summary-row"]')?.getAttribute('aria-expanded'))) + ')'
  if (problem) throw new Error(problem)
  await toolRow.waitFor({ state: 'visible', timeout: 20_000 })
  return readToolRow(page)
}

const PARSE_FAILED = Symbol('parse-failed')

/** 解析 WS 帧（JSON）；解析失败返回 PARSE_FAILED（与既有 catch-return 同口径）。 */
function parseFrame(data) {
  try {
    return JSON.parse(data.toString())
  } catch {
    return PARSE_FAILED
  }
}

/** 助手持久化确认两形态：entry_appended（无配对直传）与配对后的 message_end+ordinal
 *（尾读器把 live message_end 与文件行配对后回填 ordinal/entryId/entry）。 */
function isConfirmedAssistantFrame(m, sessionId) {
  const isEntryAppended = m.type === 'message.entry_appended'
  const isPairedEnd = m.type === 'message.message_end' && typeof m.payload?.ordinal === 'number'
  if (!isEntryAppended && !isPairedEnd) return false
  return m.payload?.sessionId === sessionId && m.payload?.entry?.message?.role === 'assistant'
}

/**
 * toolResult 消息体（tool_call_end 实时帧与 message_end/entry_appended 均为 entry 形态）：
 * 断言 runtime 透传链在 live 帧上携带数值型 durationMs（pi 权威耗时）。
 * tool_call_end 的候选即 payload.entry.message，两种形态归结为同一判定。
 */
function toolResultBodyOf(m) {
  const body = m.payload?.entry?.message
  return body?.role === 'toolResult' ? body : undefined
}

/** 单帧处理：类型计数 / 回合终态 / 持久化确认 / toolResult 体收集；返回是否已收齐终态。 */
function handleStreamFrame(m, ctx) {
  if (m?.type) ctx.frameCounts[m.type] = (ctx.frameCounts[m.type] ?? 0) + 1
  if (ctx.state.ended === null && m.type === 'message.complete' && m.payload?.sessionId === ctx.sessionId) {
    ctx.state.ended = m
  }
  if (ctx.state.assistantConfirmed === null && isConfirmedAssistantFrame(m, ctx.sessionId)) {
    ctx.state.assistantConfirmed = m
  }
  const toolBody = toolResultBodyOf(m)
  if (toolBody !== undefined) {
    ctx.toolResultBodies.push(toolBody)
  }
  return ctx.state.ended !== null && ctx.state.assistantConfirmed !== null
}

try {
  // ── 会话 B（第二会话，切走目标）──────────────────────────────────────────
  const bId = `bdl-${Date.now()}`
  const bReply = await wsRoundTrip(ws, { type: 'session.create', id: bId, payload: { cwd: SAMPLE_PROJECT, label: `tp-duration-b-${Date.now()}` } }, bId)
  const sessionB = bReply.payload?.session?.id
  if (!sessionB) throw new Error(`session.create(B) 回执无 session.id：${JSON.stringify(bReply).slice(0, 300)}`)
  await page.locator(`.session-item[data-session-id="${sessionB}"]`).waitFor({ state: 'visible', timeout: 20_000 })

  // ── 回合终态 / 持久化确认 / toolResult 帧监听（发送前挂载；带类型计数供归因）──
  const streamState = { ended: null, assistantConfirmed: null }
  const toolResultBodies = []
  const frameCounts = {}
  const streamCtx = { sessionId, frameCounts, toolResultBodies, state: streamState }
  const donePromise = new Promise((resolve) => {
    const onMessage = (data) => {
      const m = parseFrame(data)
      if (m === PARSE_FAILED) return
      if (!handleStreamFrame(m, streamCtx)) return
      ws.off('message', onMessage)
      resolve({ ended: streamState.ended, assistantConfirmed: streamState.assistantConfirmed })
    }
    ws.on('message', onMessage)
  })

  await ws.send(JSON.stringify({ type: 'message.send', id: 'tp-duration-send', payload: { sessionId, content: '帮我看看目录。' } }))

  // vite 冷启动可能在首载后触发一次整页刷新（依赖预优化），打掉 evaluate 上下文：
  // 发送前先预热一次 evaluate 确认页面稳定
  await sleep(1_500)
  await readToolRow(page)

  // ── 等回合终态 + 持久化确认（entry_appended assistant）───────────────────
  const confirmed = await Promise.race([
    donePromise,
    sleep(90_000).then(() => null),
  ])
  if (!confirmed) {
    console.error(`[probe] 帧计数：${JSON.stringify(frameCounts)}`)
    throw new Error('回合未在限时内落成或确认帧未到')
  }
  console.log(`[probe] 帧计数：${JSON.stringify(frameCounts)}`)
  check('探针自持 WS：toolResult 消息体含数值型 durationMs（runtime 透传链）',
    toolResultBodies.length > 0 && toolResultBodies.every((b) => typeof b.durationMs === 'number' && Number.isFinite(b.durationMs)),
    ` bodies=${toolResultBodies.length} durationMs=${toolResultBodies.map((b) => String(b.durationMs)).join(',') || 'none'}`)
  const liveDurationMs = toolResultBodies.map((b) => b.durationMs).find((v) => typeof v === 'number')

  await sleep(500)

  // ── 定稿后切到 B 再切回 A（文件重放 = reload 链）────────────────────────
  await switchSession(sessionB)
  await switchSession(sessionId)
  const v1 = await expandAndRead()
  const v1Sec = parseSeconds(v1.toolDuration)
  check('切回后：工具行显示耗时文本', v1.hasToolRow && v1.toolDuration !== '', `toolDuration=${v1.toolDuration || '-'}`)
  check('切回后：工具行耗时介于 1s 与 3.5s（pi durationMs 口径，bash sleep 2s）',
    v1Sec !== null && v1Sec >= 1 && v1Sec <= 3.5,
    `toolDuration=${v1.toolDuration} → ${String(v1Sec)}s`)
  check('切回后：耗时不接近旧口径（消息开始时刻起算 ≈ 思考 6s + 工具 2s ≈ 8s）',
    v1Sec !== null && v1Sec < 6, `v1=${String(v1Sec)}s`)
  if (typeof liveDurationMs === 'number' && v1Sec !== null) {
    check('切回后：展示耗时与 live 帧的 durationMs 同值族（±1.5s，覆盖取整/并行回推偏移）',
      Math.abs(v1Sec * 1000 - liveDurationMs) <= 1500,
      `display=${v1.toolDuration} durationMs=${String(liveDurationMs)}`)
  }

  // ── 生产 filelog 模式构造性证据：探针自持 WS 的 history reply 带 pathVersion ──
  const hist = await historyWindow(ws, sessionId)
  check('session.history reply 带 pathVersion（filelog 模式）', !!hist?.pathVersion, JSON.stringify(hist?.pathVersion ?? null))

  if (problems.length > 0) throw new Error(problems.join('；'))
  console.log('TOOL-DURATION-LIVE PASS reload 工具行耗时 = pi durationMs（1-3.5s 区间）/ live toolResult 帧含数值型 durationMs / pathVersion 在场')
} catch (err) {
  console.error(`[probe] 失败：${err instanceof Error ? err.message : String(err)}`)
  try {
    console.error(`[probe] 末次读数：${JSON.stringify(await readToolRow(page))}`)
  } catch {
    // 页面已断开
  }
  console.error(`[probe] 数据目录保留：${inst.dataDir}`)
  process.exitCode = 1
} finally {
  try {
    ws.close()
  } catch {
    // 连接已断开属正常收尾
  }
  await cleanup()
  if (process.exitCode !== 1) fs.rmSync(inst.dataDir, { recursive: true, force: true })
  process.exit(process.exitCode ?? 0)
}
