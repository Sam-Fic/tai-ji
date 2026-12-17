#!/usr/bin/env node
/**
 * T1 真机探针（thinking-time-fix trunk）：在飞切回计时连续 + 定稿后切回时长保留。
 *
 * 场景（acceptance.md T1）：dev 实例会话 A 跑一回合（思考约 5 秒、bash sleep 12 秒）。
 * 在飞段：工具执行中（思考已闭合）读活动 chip 计时（agg-activity-duration。活动 chip
 * since = 当前活动的 startTime：思考流式中 = 思考块 startTime，工具运行中 = 工具
 * tool_call_start 帧戳〔91bca8669 起点修准后的事实现状〕）与 turn 计时得 v1，经 CDP
 * 点侧栏切到会话 B 再切回 A，读得 v2——v2 不小于 v1 且不是 0 秒。定稿段：回合定稿后展开回合读思考行时长
 * 得 v3（大于 0），再切到 B 切回 A 读得 v4——v4 等于 v3（同进程定稿后切回不消失、不归零）；
 * turn 元信息切回前后不跳变。另核 session.history reply 带 pathVersion（生产 filelog
 * 模式的构造性证据）。
 *
 * UI 形态事实（本探针实测锚定）：思考流式期过程 tape 尚未挂载；思考闭合 + 工具运行中时
 * 闭合思考行显示 progress chip（duration 只在定稿后被 progress 清除后显示），live 计时
 * 载体 = 活动 chip + turn meta；回合落成即折叠，定稿段读数前须展开（点 turn-meta 行）。
 * 装配复用 harness.mjs（boot@320 / wsRoundTrip@166）；切换经 CDP 点侧栏（session.switch
 * RPC 只广播激活信号）；切回用稳定锚 `.session-item[data-session-id]`——首轮后 faux 改写
 * 会话标题，标签文本不可依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import { boot, sleep, historyWindow, wsRoundTrip } from './harness.mjs'

// 与 harness SAMPLE_PROJECT 同源（boot 内部不回传 cwd，B 会话用同一 cwd 保持同项目组）
const SAMPLE_PROJECT = path.join(process.cwd(), 'e2e', 'fixtures', 'sample-project')

// ~16 行 × ~25 字符 ≈ 400 字符 ≈ 100 token ÷ 20tps ≈ 5 秒思考；工具 sleep 12 秒留足切回窗口
const THINKING_LINES = Array.from({ length: 16 }, (_, i) => `第 ${i + 1} 步：先核对目录结构，再决定读取哪些文件。`)
const steps = [
  {
    thinking: THINKING_LINES.join('\n'),
    toolCalls: [{ name: 'bash', args: { command: 'sleep 12 && echo tp-switch-done' } }],
    stopReason: 'toolUse',
  },
  { text: '跑完了。', stopReason: 'stop' },
]

const inst = await boot({ steps, label: `tp-switch-a-${Date.now()}`, tps: '20' })
const { ws, sessionId, page, cleanup } = inst
const problems = []
const check = (name, ok, extra) => {
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? `（${extra}）` : ''}`)
  if (!ok) problems.push(name)
}

/** DOM 读数采集体（page.evaluate 注入）：过程块三计时位 + 工具行形态。 */
const DOM_READER = () => {
  const rows = document.querySelectorAll('[data-testid="agg-thinking-row"]')
  const row = rows[rows.length - 1]
  const toolRows = document.querySelectorAll('[data-testid="agg-tool-row"]')
  const lastTool = toolRows[toolRows.length - 1]
  const toolDuration = (lastTool?.querySelector('[data-testid="agg-tool-duration"]')?.textContent ?? '').trim()
  const chips = document.querySelectorAll('[data-testid="agg-activity-duration"]')
  const metas = Array.from(document.querySelectorAll('[data-testid^="turn-meta-"]'))
    .filter((el) => /^turn-meta-\d+$/.test(el.getAttribute('data-testid') ?? ''))
  const metaText = (metas[metas.length - 1]?.textContent ?? '').replace(/\s+/g, ' ').trim()
  // 工作态前缀「工作中」、完成态「已工作」（TurnMeta.vue §3.3.4），两态都取时长值
  const em = /(?:已工作|工作中)\s*(.+?)(?:\s*·|$)/.exec(metaText)
  return {
    thinkDuration: (row?.querySelector('[data-testid="agg-thinking-duration"]')?.textContent ?? '').trim(),
    thinkHasToggle: !!row?.querySelector('[data-testid="agg-thinking-toggle"]'),
    thinkRowCount: rows.length,
    toolRunning: !!lastTool && !toolDuration,
    toolDuration,
    hasToolRow: !!lastTool,
    activityDuration: (chips[chips.length - 1]?.textContent ?? '').trim(),
    metaText,
    metaElapsed: em ? em[1].trim() : '',
  }
}

const readDurations = (page) => page.evaluate(DOM_READER)

/** 页内用 chip 计时解析（与主进程 parseSeconds 同口径的子集：ms/s/min 三单位）。 */
const CHIP_SEC_SOURCE = `((text) => {
  const m = /^([\\d.]+)(ms|s|min)$/.exec(text ?? '')
  if (!m) return null
  const v = parseFloat(m[1])
  return m[2] === 'ms' ? v / 1000 : m[2] === 'min' ? v * 60 : v
})`

/**
 * 在飞窗口等待（页内采样）：一轮 evaluate 内部每 150ms 检一次「思考已闭合 + 工具运行中 +
 * 活动 chip 计时在场」，命中即返回 v1 读数；超时返回全量采样序列供归因。绕开跨进程
 * evaluate 往返在工作态的不可预测延迟（round-trip 卡顿会让 150ms 轮询变成秒级）。
 * 命中须 chip 计时 ≥1s：工具起点修准（91bca8669 帧戳化）后工具 chip 从 tool_call_start
 * 真实起步，150ms 轮询命中恒落在 '0s' 起步帧——采样窗口语义 = 工具执行中段（真实已
 * 计时），不是开跑瞬间；v1 断言（chip 可解析且 > 0）原样保留。
 */
const waitForInflightWindow = (page, timeoutMs) =>
  page.evaluate(async ({ readerSource, chipSecSource, budget }) => {
    const reader = new Function(`return (${readerSource})`)()
    const chipSec = new Function(`return (${chipSecSource})`)()
    const pause = (ms) => new Promise((r) => setTimeout(r, ms))
    const deadline = Date.now() + budget
    const series = []
    const t0 = Date.now()
    let hit = null
    while (Date.now() < deadline) {
      const s = reader()
      series.push(`t+${Math.round((Date.now() - t0) / 1000)}s rows=${s.thinkRowCount} toggle=${s.thinkHasToggle} tool=${s.hasToolRow ? (s.toolRunning ? 'run' : 'done') : 'none'} chip=${s.activityDuration || '-'} meta=${s.metaElapsed || '-'}`)
      if (s.thinkHasToggle && s.hasToolRow && s.toolRunning && s.activityDuration !== '') {
        const chip = chipSec(s.activityDuration)
        if (chip !== null && chip >= 1) { hit = s; break }
      }
      await pause(150)
    }
    return { hit, series }
  }, { readerSource: DOM_READER.toString(), chipSecSource: CHIP_SEC_SOURCE, budget: timeoutMs })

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

/** 定稿段读数入口：两层展开——① 点 turn-meta 展开回合（渲染聚合块摘要行）；
 * ② 点卡头（agg-summary-row，本身即 Button）打开 tape 窗口（完整聚合行才挂载）。
 * 切回后 turn key 换代（pending 层 live key → 持久层别名 id），展开态需重建：
 * 状态感知重试（读 disabled / aria-expanded 再决定是否点击，避免盲双击切回折叠态）。 */
async function expandAndRead() {
  const thinkRow = page.locator('[data-testid="agg-thinking-row"]').last()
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
    if (await thinkRow.isVisible().catch(() => false)) break
    const expanded = await page.evaluate(() => document.querySelector('[data-testid="agg-summary-row"]')?.getAttribute('aria-expanded'))
    if (expanded === 'false') {
      const r = await domClick('[data-testid="agg-summary-row"]')
      if (r !== 'clicked') throw new Error(`聚合卡头不可点（${r}）`)
      await sleep(2_000)
      continue
    }
    await sleep(1_500)
  }
  const problem = (await thinkRow.isVisible().catch(() => false))
    ? ''
    : '卡头展开后聚合行仍未出现（aria-expanded=' + (await page.evaluate(() => document.querySelector('[data-testid="agg-summary-row"]')?.getAttribute('aria-expanded'))) + ')'
  if (problem) throw new Error(problem)
  await thinkRow.waitFor({ state: 'visible', timeout: 20_000 })
  return readDurations(page)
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

/** 单帧处理：类型计数 / 回合终态 / 持久化确认；返回是否已收齐终态。 */
function handleStreamFrame(m, ctx) {
  if (m?.type) ctx.frameCounts[m.type] = (ctx.frameCounts[m.type] ?? 0) + 1
  if (ctx.state.ended === null && m.type === 'message.complete' && m.payload?.sessionId === ctx.sessionId) {
    ctx.state.ended = m
  }
  if (ctx.state.assistantConfirmed === null && isConfirmedAssistantFrame(m, ctx.sessionId)) {
    ctx.state.assistantConfirmed = m
  }
  return ctx.state.ended !== null && ctx.state.assistantConfirmed !== null
}

try {
  // ── 会话 B（第二会话，切走目标）──────────────────────────────────────────
  const bId = `bsw-${Date.now()}`
  const bReply = await wsRoundTrip(ws, { type: 'session.create', id: bId, payload: { cwd: SAMPLE_PROJECT, label: `tp-switch-b-${Date.now()}` } }, bId)
  const sessionB = bReply.payload?.session?.id
  if (!sessionB) throw new Error(`session.create(B) 回执无 session.id：${JSON.stringify(bReply).slice(0, 300)}`)
  await page.locator(`.session-item[data-session-id="${sessionB}"]`).waitFor({ state: 'visible', timeout: 20_000 })

  // ── 回合终态 / 持久化确认帧监听（发送前挂载；带类型计数供归因）───────────
  const streamState = { ended: null, assistantConfirmed: null }
  const frameCounts = {}
  const streamCtx = { sessionId, frameCounts, state: streamState }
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

  await ws.send(JSON.stringify({ type: 'message.send', id: 'tp-switch-send', payload: { sessionId, content: '帮我看看目录。' } }))

  // vite 冷启动可能在首载后触发一次整页刷新（依赖预优化），打掉 evaluate 上下文：
  // 发送前先预热一次 evaluate 确认页面稳定；在飞窗口等待遇导航销毁时重试一次。
  await sleep(1_500)
  await readDurations(page)

  // ── 在飞段：思考已闭合 + 工具运行中，活动 chip / turn 计时在场 ──────────
  let v1 = null
  let series = []
  for (let attempt = 0; attempt < 2 && v1 === null; attempt += 1) {
    try {
      const r = await waitForInflightWindow(page, 40_000)
      v1 = r.hit
      series = r.series
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (attempt === 0 && msg.includes('context was destroyed')) {
        console.log('[probe] 页面导航销毁 evaluate 上下文（vite 冷启动整页刷新），重试一次')
        await sleep(3_000)
        continue
      }
      throw e
    }
  }
  check('在飞段：采到「思考已闭合 + 工具运行中」读数 v1', !!v1, v1 ? `chip=${v1.activityDuration} meta=${v1.metaElapsed}` : '40s 内未出现')
  if (!v1) {
    console.error(`[probe] 页内采样序列：\n${series.join('\n')}`)
    throw new Error('在飞段读数未采到（回合过快或过程块未渲染）')
  }
  const v1ChipSec = parseSeconds(v1.activityDuration)
  check('在飞段：活动 chip 计时可解析且大于 0', v1ChipSec !== null && v1ChipSec > 0, `chip=${v1.activityDuration}`)

  // ── 切到 B 再切回 A ────────────────────────────────────────────────────
  await switchSession(sessionB)
  await switchSession(sessionId)
  await page.locator('[data-testid="agg-thinking-row"]').last().waitFor({ state: 'visible', timeout: 20_000 })
  const v2 = await readDurations(page)
  const v2ChipSec = parseSeconds(v2.activityDuration)
  check('在飞切回：活动 chip 计时仍显示且不是 0 秒（活动起点事实随快照搬运）', v2.activityDuration !== '' && v2ChipSec !== null && v2ChipSec > 0, `v2.chip=${v2.activityDuration}`)
  check('在飞切回：活动 chip 计时不小于 v1（计时连续，不归零）', v2ChipSec !== null && v1ChipSec !== null && v2ChipSec >= v1ChipSec, `v1=${v1.activityDuration} → v2=${v2.activityDuration}`)
  check('在飞切回：思考行保持闭合形态（toggle 行）', v2.thinkHasToggle, '')
  await sleep(1_200)
  const v2b = await readDurations(page)
  const v2bChipSec = parseSeconds(v2b.activityDuration)
  check('在飞切回：活动 chip 计时不回落', v2bChipSec !== null && v2ChipSec !== null && v2bChipSec >= v2ChipSec, `v2=${v2.activityDuration} → v2b=${v2b.activityDuration}`)
  check('在飞切回：工具行仍在（运行中或已带完成时长）', v2.hasToolRow && (v2.toolRunning || v2.toolDuration !== ''), `running=${v2.toolRunning} dur=${v2.toolDuration}`)
  // F5 在飞断言：已工作计时不回落（数值比较，非文本比较——秒数在飞期持续递增属正确行为）；
  // 时刻区间只比对起点（区间终点在飞期显示「（进行中）」、定稿后变具体时刻，均为产品正确形态）
  const v1ElapsedSec = parseSeconds(v1.metaElapsed)
  const v2ElapsedSec = parseSeconds(v2.metaElapsed)
  const startTimeOf = (t) => /(\d{2}:\d{2}:\d{2})/.exec(t)?.[1] ?? ''
  const v1Start = startTimeOf(v1.metaText)
  const v2Start = startTimeOf(v2.metaText)
  check('在飞切回：turn 元信息在场（F5）', v2.metaText !== '', v2.metaText.slice(0, 60))
  check('在飞切回：turn 元信息已工作计时不小于 v1（不归零）', v2ElapsedSec !== null && (v1ElapsedSec === null || v2ElapsedSec >= v1ElapsedSec), `v1=${v1.metaElapsed} → v2=${v2.metaElapsed}`)
  check('在飞切回：turn 元信息时刻区间起点不变', v1Start !== '' && v1Start === v2Start, `v1="${v1Start}" → v2="${v2Start}"`)

  // ── 定稿段：等回合终态 + 持久化确认（entry_appended assistant），展开后读数 ──
  const confirmed = await Promise.race([
    donePromise,
    sleep(60_000).then(() => null),
  ])
  if (!confirmed) {
    console.error(`[probe] 帧计数：${JSON.stringify(frameCounts)}`)
    throw new Error('回合未在限时内落成或确认帧未到')
  }
  console.log(`[probe] 帧计数：${JSON.stringify(frameCounts)}`)
  await sleep(500)
  const v3 = await expandAndRead()
  const v3ThinkSec = parseSeconds(v3.thinkDuration)
  check('定稿后：思考行显示定稿时长且大于 0（定稿即丢已修）', v3.thinkDuration !== '' && v3ThinkSec !== null && v3ThinkSec > 0, `v3.think=${v3.thinkDuration}`)
  check('定稿后：turn 元信息（已工作 + 时刻区间）在场', v3.metaText !== '', v3.metaText.slice(0, 80))

  // ── 定稿后切走再切回（展开态随 turn key 持久；若折叠则再点展开）─────────
  await switchSession(sessionB)
  await switchSession(sessionId)
  const v4 = await expandAndRead()
  check('定稿后切回：思考时长等于 v3（不消失、不归零）', v4.thinkDuration !== '' && v4.thinkDuration === v3.thinkDuration, `v3=${v3.thinkDuration} → v4=${v4.thinkDuration}`)
  check('定稿后切回：turn 元信息不跳变', v4.metaText === v3.metaText, `v3="${v3.metaText.slice(0, 60)}" → v4="${v4.metaText.slice(0, 60)}"`)

  // ── 生产 filelog 模式构造性证据：探针自持 WS 的 history reply 带 pathVersion ──
  const hist = await historyWindow(ws, sessionId)
  check('session.history reply 带 pathVersion（filelog 模式）', !!hist?.pathVersion, JSON.stringify(hist?.pathVersion ?? null))

  if (problems.length > 0) throw new Error(problems.join('；'))
  console.log('INFLIGHT-TIME-SWITCH PASS 在飞切回计时连续 / 定稿后切回时长保留 / turn 元信息不跳变')
} catch (err) {
  console.error(`[probe] 失败：${err instanceof Error ? err.message : String(err)}`)
  try {
    console.error(`[probe] 末次读数：${JSON.stringify(await readDurations(page))}`)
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
