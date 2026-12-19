#!/usr/bin/env node
/**
 * 统计页重构 acceptance T1 真机探针：真实 Electron dev 实例 + 真实入账链路 + CDP 驱动统计页。
 *
 * 装配（verify-taiji lib）：createInstance 起独立实例名（端口按名 hash 派生，不与他人实例撞）、
 * 自建临时数据目录（~/.taiji-dev/verify-* mkdtemp，dispose 按 PID 收尾后删除）、后台启动
 * （TAIJI_DEV_BACKGROUND=1 不抢焦点）。不依赖 LLM：统计页只读账本，不发任何模型请求。
 *
 * 数据 seeding（真实入账链路，不直写账本）：启动前在实例数据目录落合成 pi 会话 JSONL
 * （主会话 agent/sessions/<encodeCwd>/ + 子代理存储树 ext-sessions/<sid>/subagents/sessions/
 * + 一条带 parentRunId 的 records/*.json 使其归 workflow 源）。入账时点 = 统计页首次
 * `usage.getAnalysis` 到达时（runtime 拉取驱动，无 watch / 轮询），页脚「入账 N 个文件」
 * 即本次真实入账计数。夹具 2 provider / 3 模型 / 3 来源（main / subagent / workflow），
 * 默认 14 天区间内多天 + 上一周期两天（环比可算），含思考（th / tc）与工具事件（tn / du）。
 *
 * 驱动：sidebar-settings → settings-nav-usage → 等 usage-page 就绪；全部断言基于 DOM 真实
 * 状态（testid / aria 属性 / 文本数值），不 mock 页面代码。交互后用条件轮询等预期状态出现
 * （每 100ms 重读快照对谓词求值——轮询元素出现是允许的，固定 sleep 等渲染不允许）。唯一的
 * 环境级 stub = 导出验证时替换 URL.createObjectURL / HTMLAnchorElement.prototype.click 截获
 * CSV 文本，避免 Electron 弹原生保存对话框（任务口径允许），验证后即恢复。
 *
 * 退出码：0 = 全部 PASS（末行 stats-page-ok）；1 = 任一 FAIL 或探针异常。
 * 用法：node scripts/probes/statistic-page/real-stats-page.mjs [--keep]
 *   --keep  停实例但保留数据目录（定位失败现场用）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const VERIFY_LIB = path.join(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib')
const KEEP = process.argv.includes('--keep')

const HEATMAP_DAYS = 84
const DEFAULT_RANGE_DAYS = 14
const RECENT_DATES = 3
const ALL_SOURCES = ['main', 'subagent', 'workflow', 'zcode']
const POLL_MS = 100
const CSV_BOM = '\uFEFF'
const CSV_HEADER = '对象,类型,调用次数,总耗时(秒),平均耗时(秒),思考字符,工具调用,输入 Token,输出 Token,缓存 Token,Token 总量'

// ── 断言基建 ─────────────────────────────────────────────────────────────────

let failed = 0
let passed = 0
function pass(name) {
  passed += 1
  console.log(`PASS ${name}`)
}
function fail(name, detail) {
  failed += 1
  console.log(`FAIL ${name}`)
  console.error(`  [${name}] ${detail}`)
}
/** 单条断言：fn 返回 undefined = 通过，返回字符串 = FAIL 明细；抛错同样按 FAIL 计，不影响后续断言。 */
async function check(name, fn) {
  try {
    const detail = await fn()
    if (detail === undefined || detail === '') pass(name)
    else fail(name, detail)
  } catch (e) {
    fail(name, e instanceof Error ? e.message : String(e))
  }
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function expectEq(actual, expected, what) {
  if (same(actual, expected)) return undefined
  return `${what}: 实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`
}
/** 多条问题合并为一条 FAIL 明细；全过返回 undefined。 */
function problems(...items) {
  return items.filter(Boolean).join('；') || undefined
}

// ── 日期工具（与 core stats-compare 同口径：本地时区 ISO 日） ───────────────────

function isoOf(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
function addDaysISO(iso, n) {
  const [y, m, d] = iso.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  date.setDate(date.getDate() + n)
  return isoOf(date)
}
function cnDate(iso) {
  const [, m, d] = iso.split('-').map(Number)
  return `${m}月${d}日`
}
/** 相对今天 offset 天、本地 hour 点的 epoch ms（白天时刻避开时区切日边界）。 */
function dayMs(today, offset, hour) {
  const iso = addDaysISO(today, offset)
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d, hour, 0, 0, 0).getTime()
}

// ── 合成会话夹具（单源：期望值由同一张表 reducer 算出） ───────────────────────

const PA = 'probe-pa'
const PB = 'probe-pb'
const MAIN_HOUR = 10
const SUB_HOUR = 11
const SESSION_START_HOUR = 9

/**
 * 一个 assistant 调用的最小事实：provider / model / durationMs / usage input·output /
 * thinking 段 / 工具调用（含 toolResult 时长 du）。offset = 相对今天的天数。
 */
const turn = (offset, provider, model, durationMs, input, output, extra = {}) => ({
  offset, provider, model, durationMs, input, output, ...extra,
})
const think = (text) => ({ type: 'thinking', thinking: text })
const tool = (name, resultDu) => ({ name, resultDu })

/** 夹具定义：主会话三文件（main 源）+ 子代理存储树两文件（subagent / workflow 源）。 */
function defineFixture(today) {
  const cwd = REPO
  const sidA = randomUUID()
  const sidB = randomUUID()
  const sidC = randomUUID()
  const mainSessions = [
    {
      sid: sidA, name: 'stats-probe-main-a', startedOffset: -20,
      turns: [
        turn(-20, PA, 'alpha', 700, 1000, 100),
        turn(-13, PA, 'alpha', 1500, 1000, 100, { thinking: [think('abcdefghij')], tools: [tool('read', 300), tool('read', 400)] }),
        turn(-13, PA, 'alpha', 1500, 1000, 100, { thinking: [think('klmnopqrst')] }),
        turn(-5, PA, 'alpha', 2000, 1000, 100, { thinking: [think('abcdefghij')], tools: [tool('grep', 120)] }),
        turn(-5, PA, 'alpha', 2000, 1000, 100, { tools: [tool('custom_tool', 900)] }),
        turn(0, PA, 'alpha', 1000, 1000, 100),
        turn(0, PA, 'alpha', 1000, 1000, 100),
      ],
    },
    {
      sid: sidB, name: 'stats-probe-main-b', startedOffset: -14,
      turns: [
        turn(-14, PA, 'beta', 800, 500, 50),
        turn(-2, PA, 'beta', 800, 500, 50, { thinking: [think('abcde')] }),
        turn(-2, PA, 'beta', 800, 500, 50),
        turn(-2, PA, 'beta', 800, 500, 50),
      ],
    },
    {
      sid: sidC, name: 'stats-probe-main-c', startedOffset: -3,
      turns: [
        turn(-3, PB, 'gamma', 2400, 300, 30),
        turn(-1, PB, 'gamma', 2500, 300, 30),
      ],
    },
  ]
  const subagents = [
    // 存储树无 records → 来源 subagent
    { rootSid: sidC, name: 'stats-probe-sub', startedOffset: -1, runId: null, turns: [turn(-1, PA, 'beta', 700, 500, 50, { tools: [tool('bash', 1500)] })] },
    // 存储树带 parentRunId 记录 → 来源 workflow
    { rootSid: sidA, name: 'stats-probe-wf', startedOffset: -10, runId: 'run-stats-probe-1', turns: [turn(-10, PB, 'gamma', 900, 300, 30, { tools: [tool('write', 250)] })] },
  ]
  return { cwd, today, mainSessions, subagents }
}

/** pi session JSONL 写出（header → model_change → session_info → 线性 parent 链消息）。 */
function writeSessionFile(filePath, { sid, cwd, name, turns, startedMs }) {
  const rid = () => randomUUID().slice(0, 8)
  const iso = (ms) => new Date(ms).toISOString()
  const lines = []
  let parentId = null
  const push = (entry) => {
    lines.push(JSON.stringify(entry))
    if (entry.id !== undefined) parentId = entry.id
  }
  const first = turns[0]
  push({ type: 'session', version: 3, id: sid, timestamp: iso(startedMs), cwd })
  push({ type: 'model_change', id: rid(), parentId: null, timestamp: iso(startedMs), provider: first.provider, modelId: first.model })
  push({ type: 'session_info', id: rid(), parentId, timestamp: iso(startedMs), name })
  turns.forEach((t, seq) => {
    const base = t.baseMs
    const content = [
      ...(t.thinking ?? []),
      { type: 'text', text: `reply ${seq}` },
      ...(t.tools ?? []).map((_, i) => ({ type: 'toolCall', id: `call_${seq}_${i}`, name: t.tools[i].name, arguments: {} })),
    ]
    push({ type: 'message', id: rid(), parentId, timestamp: iso(base), message: { role: 'user', content: [{ type: 'text', text: `probe turn ${seq}` }], timestamp: base } })
    const assistantMs = base + 1000
    push({
      type: 'message', id: rid(), parentId, timestamp: iso(assistantMs),
      message: {
        role: 'assistant', api: 'openai-completions', provider: t.provider, model: t.model,
        content, stopReason: (t.tools ?? []).length > 0 ? 'toolUse' : 'stop',
        usage: { input: t.input, output: t.output, cacheRead: 0, cacheWrite: 0, totalTokens: t.input + t.output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: assistantMs, durationMs: t.durationMs,
      },
    })
    ;(t.tools ?? []).forEach((tl, i) => {
      const doneMs = assistantMs + t.durationMs + tl.resultDu
      push({
        type: 'message', id: rid(), parentId, timestamp: iso(doneMs),
        message: { role: 'toolResult', toolCallId: `call_${seq}_${i}`, toolName: tl.name, content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: doneMs, durationMs: tl.resultDu },
      })
    })
  })
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`)
}

/** 落盘全部夹具（实例启动前）：返回写入的会话文件绝对路径清单（入账文件数期望值）。 */
function seedFixture(dataDir, fixture) {
  const { cwd, today, mainSessions, subagents } = fixture
  const groupDirName = `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
  const stamp = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-')
  const files = []
  for (const s of mainSessions) {
    const startedMs = dayMs(today, s.startedOffset, SESSION_START_HOUR)
    for (const t of s.turns) t.baseMs = dayMs(today, t.offset, MAIN_HOUR)
    const file = path.join(dataDir, 'agent', 'sessions', groupDirName, `${stamp(startedMs)}_${s.sid}.jsonl`)
    writeSessionFile(file, { sid: s.sid, cwd, name: s.name, turns: s.turns, startedMs })
    files.push(file)
  }
  for (const s of subagents) {
    const startedMs = dayMs(today, s.startedOffset, SESSION_START_HOUR)
    for (const t of s.turns) t.baseMs = dayMs(today, t.offset, SUB_HOUR)
    const subDir = path.join(dataDir, 'ext-sessions', s.rootSid, 'subagents')
    const file = path.join(subDir, 'sessions', `${stamp(startedMs)}_${randomUUID()}.jsonl`)
    writeSessionFile(file, { sid: randomUUID(), cwd, name: s.name, turns: s.turns, startedMs })
    files.push(file)
    if (s.runId) {
      fs.mkdirSync(path.join(subDir, 'records'), { recursive: true })
      const record = {
        id: `rec-${s.runId}`, agent: 'general-purpose', mode: 'background', taskPrompt: 'stats probe workflow member',
        slug: s.name, parentRunId: s.runId, mainSessionId: s.rootSid, depth: 0,
        startedAt: startedMs, createdAt: startedMs, endedAt: startedMs + 5000, status: 'settled',
      }
      fs.writeFileSync(path.join(subDir, 'records', `${stamp(startedMs)}_${s.runId}.json`), `${JSON.stringify(record, null, 2)}\n`)
    }
  }
  return files
}

// ── 期望值 reducer（与 core 口径一致：tokens = input+output+cacheRead+cacheWrite） ──

function emptyTotals() {
  return { calls: 0, durationMs: 0, thinkingChars: 0, thinkingCount: 0, toolCalls: 0, tools: {}, input: 0, output: 0, tokens: 0 }
}
/** 区间 [startOffset, endOffset]（相对今天，闭区间）内各模型键合计；models 为 null = 全部。 */
function expectedByModel(fixture, startOffset, endOffset, models) {
  const out = new Map()
  for (const s of [...fixture.mainSessions, ...fixture.subagents]) {
    for (const t of s.turns) {
      if (t.offset < startOffset || t.offset > endOffset) continue
      const key = `${t.provider}/${t.model}`
      if (models && !models.has(key)) continue
      const acc = out.get(key) ?? emptyTotals()
      acc.calls += 1
      acc.durationMs += t.durationMs
      for (const th of t.thinking ?? []) {
        acc.thinkingCount += 1
        acc.thinkingChars += th.thinking.length
      }
      for (const tl of t.tools ?? []) {
        acc.toolCalls += 1
        acc.tools[tl.name] = (acc.tools[tl.name] ?? 0) + 1
      }
      acc.input += t.input
      acc.output += t.output
      acc.tokens += t.input + t.output
      out.set(key, acc)
    }
  }
  return out
}
function sumTotals(map) {
  const total = emptyTotals()
  for (const v of map.values()) {
    for (const k of ['calls', 'durationMs', 'thinkingChars', 'thinkingCount', 'toolCalls', 'input', 'output', 'tokens']) total[k] += v[k]
  }
  return total
}
/** 热力：相对今天 offset → 调用次数（全量夹具，不随筛选收窄）。 */
function heatByOffset(fixture) {
  const out = new Map()
  for (const s of [...fixture.mainSessions, ...fixture.subagents]) {
    for (const t of s.turns) out.set(t.offset, (out.get(t.offset) ?? 0) + 1)
  }
  return out
}
const fmtInt = (n) => Math.round(n).toLocaleString('en-US')
function compact(n) {
  const abs = Math.abs(n)
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}`.replace(/\.0$/, '') + 'M'
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}`.replace(/\.0$/, '') + 'K'
  return String(Math.round(n))
}
function fmtDurationCompact(ms) {
  const s = ms / 1000
  if (s < 1) return `${Math.round(ms)}ms`
  if (s < 60) return `${s.toFixed(1)}`.replace(/\.0$/, '') + 's'
  const minutes = Math.floor(s)
  return `${minutes}m${Math.round(s - minutes * 60)}s`
}
const fmtDuration = (ms) => `${(ms / 1000).toFixed(1)}s`

// ── CDP 页面读取与驱动 ────────────────────────────────────────────────────────

const TID = (id) => `[data-testid="${id}"]`

async function clickSel(page, selector) {
  const loc = page.locator(selector)
  await loc.first().waitFor({ state: 'visible', timeout: 15_000 })
  await loc.first().click({ timeout: 15_000 })
}
const click = (page, testid) => clickSel(page, TID(testid))

/** 页面侧条件轮询（每 POLL_MS 重算谓词，命中即返回；超时抛错归入 FAIL）。 */
async function until(page, fn, arg, label, timeoutMs = 15_000) {
  try {
    return await page.waitForFunction(fn, arg, { timeout: timeoutMs, polling: POLL_MS })
  } catch (e) {
    const first = (e instanceof Error ? e.message : String(e)).split('\n')[0]
    throw new Error(`等待「${label}」超时（${timeoutMs}ms）：${first}`)
  }
}

/** 页面状态快照（一次 evaluate 读全部断言面，避免多次往返读到不同时刻）。 */
async function snapshot(page) {
  return page.evaluate(() => {
    const q = (sel) => Array.from(document.querySelectorAll(sel))
    const el = (sel) => document.querySelector(sel)
    const attr = (sel, name) => el(sel)?.getAttribute(name) ?? null
    const text = (sel) => (el(sel)?.textContent ?? '').replace(/\s+/g, ' ').trim() || null
    const visible = (node) => {
      if (!node) return false
      const r = node.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }
    const pairs = (prefix, name) =>
      Object.fromEntries(
        q(`[data-testid^="${prefix}"]`)
          .filter((e) => (e.getAttribute('data-testid') ?? '').length > prefix.length)
          .map((e) => [e.getAttribute('data-testid').slice(prefix.length), e.getAttribute(name)]),
      )
    const METRICS = ['calls', 'duration', 'tokens', 'tools', 'thinking']
    const cells = q('[data-testid="stats-cal-cell"]')
    const datePills = q('[data-testid]').filter((e) => /^stats-date-\d{4}-\d{2}-\d{2}$/.test(e.getAttribute('data-testid') ?? ''))
    const quota = el('[data-testid="setting-quota-refresh-threshold"]')
    const svg = el('[data-testid="stats-chart"] svg[role="img"]')
    return {
      page: {
        usage: !!el('[data-testid="usage-page"]'),
        error: text('[data-testid="usage-error-state"]'),
        empty: !!el('[data-testid="usage-empty-state"]'),
      },
      cards: { overview: !!el('[data-testid="stats-overview-card"]'), compare: !!el('[data-testid="stats-compare-card"]') },
      // 指标卡 = label / value / 环比三段：value 是第二个子块
      metrics: Object.fromEntries(METRICS.map((m) => [m, (el(`[data-testid="stats-overview-${m}"]`)?.children[1]?.textContent ?? '').trim()])),
      deltas: Object.fromEntries(METRICS.map((m) => [m, text(`[data-testid="stats-delta-${m}"]`)])),
      rangeText: text('[data-testid="stats-range-text"]'),
      quick: pairs('stats-quick-', 'aria-pressed'),
      cal: {
        cells: cells.length,
        pressedDates: cells.filter((e) => e.getAttribute('aria-pressed') === 'true').map((e) => e.getAttribute('data-date')),
        todayMarked: cells.filter((e) => e.querySelector('span')).map((e) => e.getAttribute('data-date')),
        first: cells[0]?.getAttribute('data-date') ?? null,
        last: cells.at(-1)?.getAttribute('data-date') ?? null,
        zeroCallLabels: cells.filter((e) => /(^|\D)0\s*(次调用|calls)/.test(e.getAttribute('aria-label') ?? '')).length,
      },
      providerAria: pairs('stats-provider-', 'aria-checked'),
      modelPressed: pairs('stats-model-', 'aria-pressed'),
      selectedModelsText: text('[data-testid="stats-selected-models-count"]'),
      dateFilter: {
        visible: visible(el('[data-testid="stats-date-filter"]')),
        pills: datePills.length,
        pressed: datePills.filter((e) => e.getAttribute('aria-pressed') === 'true').map((e) => e.getAttribute('data-date')),
        selectedText: text('[data-testid="stats-selected-dates-count"]'),
      },
      segments: {
        dim: pairs('stats-dim-', 'aria-checked'),
        charttype: pairs('stats-charttype-', 'aria-checked'),
        metric: pairs('stats-metric-', 'aria-checked'),
      },
      legends: q('[data-testid^="stats-legend-"]').map((e) => ({ key: e.getAttribute('data-series-key'), pressed: e.getAttribute('aria-pressed') })),
      rows: q('[data-testid="stats-row"]').map((e) => ({
        key: e.getAttribute('data-series-key'),
        cells: Array.from(e.querySelectorAll('[role="cell"]')).slice(1).map((c) => (c.textContent ?? '').trim()),
      })),
      sort: Object.fromEntries(
        q('[data-testid="stats-table"] [role="columnheader"][aria-sort]').map((e) => [e.querySelector('[data-sort]')?.getAttribute('data-sort') ?? '', e.getAttribute('aria-sort')]),
      ),
      expanded: q('[data-testid^="stats-expanded-"]').map((e) => ({
        key: e.getAttribute('data-testid').slice('stats-expanded-'.length),
        text: (e.textContent ?? '').replace(/\s+/g, ' ').trim(),
      })),
      compareEmpty: text('[data-testid="stats-compare-empty"]'),
      chart: {
        svg: !!svg,
        ariaLabel: attr('[data-testid="stats-chart"] svg[role="img"]', 'aria-label'),
        bars: q('[data-testid="stats-chart"] svg rect').length,
        polylines: q('[data-testid="stats-chart"] svg polyline').length,
        circles: q('[data-testid="stats-chart"] svg circle').length,
        axisTexts: q('[data-testid="stats-chart"] svg text').map((t) => t.textContent ?? ''),
        empty: !!el('[data-testid="stats-chart-empty"]'),
      },
      footer: {
        visible: !!el('[data-testid="stats-footer"]'),
        asof: text('[data-testid="stats-data-asof"]'),
        ingest: text('[data-testid="stats-ingest"]'),
      },
      quota: quota ? { exists: true, type: quota.getAttribute('type'), value: quota.value, disabled: quota.disabled } : { exists: false },
      exportBtn: !!el('[data-testid="stats-export-csv"]'),
      resetBtn: !!el('[data-testid="stats-reset"]'),
    }
  })
}

/** 等快照满足谓词后返回快照（谓词在 Node 侧对快照求值，每 POLL_MS 重读一次）。 */
async function settled(page, predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let snap = await snapshot(page)
  while (!predicate(snap)) {
    if (Date.now() >= deadline) throw new Error(`等待「${label}」超时（${timeoutMs}ms），末次快照：${JSON.stringify(brief(snap))}`)
    await new Promise((r) => setTimeout(r, POLL_MS))
    snap = await snapshot(page)
  }
  return snap
}
function brief(s) {
  return {
    page: s.page, cards: s.cards, metrics: s.metrics,
    cal: { cells: s.cal.cells, pressed: s.cal.pressedDates.length },
    providerAria: s.providerAria, modelPressed: s.modelPressed, segments: s.segments,
    legends: s.legends.map((l) => `${l.key}=${l.pressed}`), rows: s.rows.map((r) => r.key), sort: s.sort,
    dateFilter: s.dateFilter, chart: { svg: s.chart.svg, bars: s.chart.bars, polylines: s.chart.polylines, empty: s.chart.empty },
    compareEmpty: s.compareEmpty, footer: s.footer,
  }
}
const rowKeys = (s) => s.rows.map((r) => r.key).join(',')
const countPair = (text) => {
  const m = (text ?? '').match(/(\d+)\D+(\d+)/)
  return m ? [m[1], m[2]] : null
}

// ── 主流程 ───────────────────────────────────────────────────────────────────

async function main() {
  const startedAt = Date.now()
  const today = isoOf(new Date())
  const fixture = defineFixture(today)
  const rangeStart = addDaysISO(today, -(DEFAULT_RANGE_DAYS - 1))

  const { createInstance } = await import(pathToFileURL(path.join(VERIFY_LIB, 'instance.mjs')).href)
  const instance = createInstance({
    repo: REPO,
    name: `stats-page-t1-${process.pid}-${Date.now().toString(36)}`,
    background: true,
  })
  // 数据目录在 launch 之前就位（getter 触发 mkdtemp）：夹具必须先于实例首启落盘，
  // 统计页首次 usage.getAnalysis 才把它们当既有会话入账。
  const dataDir = instance.dataDir
  const files = seedFixture(dataDir, fixture)
  console.log(`  [seed] dataDir=${dataDir} files=${files.length} today=${today}`)
  console.log(`  [seed] ${files.map((f) => path.relative(dataDir, f)).join(' | ')}`)

  const pageErrors = []
  const consoleErrors = []
  let protocol = null
  try {
    await instance.launch()
    const ready = await instance.waitReady()
    console.log(`  [ready] ${(ready.elapsedMs / 1000).toFixed(1)}s pid=${ready.pid} extensions=${ready.extensions}`)
    const page = await instance.page()
    page.on('pageerror', (e) => pageErrors.push(e instanceof Error ? e.message : String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    })
    protocol = await instance.protocol()
    await openStatsPage(page)
    await runAssertions({ page, protocol, fixture, today, rangeStart, files, dataDir, pageErrors, consoleErrors })
  } finally {
    if (protocol) await protocol.close().catch(() => {})
    if (KEEP) {
      await instance.stop().catch((e) => console.error('[stop] 失败:', e?.message ?? e))
      console.log(`  [keep] 数据目录保留：${dataDir}`)
    } else {
      await instance.dispose().catch((e) => {
        console.error('[dispose] 失败（数据目录保留定位）:', e?.message ?? e)
        if (instance.pid) console.error(`[dispose] 残留 PID=${instance.pid}（按 PID 核对后处置，勿宽泛 pkill）`)
      })
    }
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(`  [done] passed=${passed} failed=${failed} elapsed=${elapsed}s`)
  if (failed === 0) console.log('stats-page-ok')
  else console.log(`stats-page-fail (${failed})`)
  process.exit(failed === 0 ? 0 : 1)
}

/** 打开设置 → 统计分区，等页面就绪（卡片 / 错误态 / 空态三者之一）；错误态与空态 = 装配异常，直接抛。 */
async function openStatsPage(page) {
  await page.locator(TID('sidebar-settings')).first().waitFor({ state: 'visible', timeout: 60_000 })
  await click(page, 'sidebar-settings')
  await click(page, 'settings-nav-usage')
  await until(
    page,
    () => ['stats-overview-card', 'usage-error-state', 'usage-empty-state'].some((id) => document.querySelector(`[data-testid="${id}"]`) !== null),
    undefined,
    '统计页就绪（卡片 / 错误态 / 空态三者之一）',
    60_000,
  )
  const snap = await snapshot(page)
  if (snap.page.error || snap.page.empty) {
    throw new Error(`统计页未就绪：error=${JSON.stringify(snap.page.error)} empty=${snap.page.empty}（夹具入账链路异常，非 UI 断言失败）`)
  }
}

async function runAssertions({ page, protocol, fixture, today, rangeStart, files, dataDir, pageErrors, consoleErrors }) {
  const alpha = `${PA}/alpha`
  const beta = `${PA}/beta`
  const gamma = `${PB}/gamma`
  const DEFAULT_MODELS = new Set([alpha, beta])
  const defaultByModel = expectedByModel(fixture, -(DEFAULT_RANGE_DAYS - 1), 0, DEFAULT_MODELS)
  const defaultTotals = sumTotals(defaultByModel)
  const prevTotals = sumTotals(expectedByModel(fixture, -(DEFAULT_RANGE_DAYS * 2 - 1), -DEFAULT_RANGE_DAYS, DEFAULT_MODELS))
  const allByModel = expectedByModel(fixture, -(DEFAULT_RANGE_DAYS - 1), 0, null)
  const heat = heatByOffset(fixture)
  const heatDays = heat.size
  const recentDates = Array.from({ length: RECENT_DATES }, (_, i) => addDaysISO(today, -(RECENT_DATES - 1 - i)))

  // ① 两张卡片 + 页头动作
  let snap = await settled(page, (s) => s.cards.overview && s.cards.compare, '两张卡片渲染')
  await check('TWO_CARDS_AND_HEAD_ACTIONS', () =>
    problems(expectEq(snap.cards.overview && snap.cards.compare, true, 'overview + compare 卡片在场'), expectEq(snap.exportBtn && snap.resetBtn, true, '导出 / 重置按钮在场')))

  // ② 5 项大盘指标 = 夹具合计（非全零占位）；区间文案；环比 = 上一周期可算
  await check('OVERVIEW_METRICS_MATCH_FIXTURE', () =>
    problems(
      expectEq(snap.metrics.calls, fmtInt(defaultTotals.calls), '调用次数'),
      expectEq(snap.metrics.duration, fmtDurationCompact(defaultTotals.durationMs), '总耗时'),
      expectEq(snap.metrics.tokens, compact(defaultTotals.tokens), 'Token 用量'),
      expectEq(snap.metrics.tools, fmtInt(defaultTotals.toolCalls), '工具调用'),
      expectEq(snap.metrics.thinking, compact(defaultTotals.thinkingChars), '思考字符'),
    ))
  await check('OVERVIEW_RANGE_TEXT', () => {
    const t = snap.rangeText ?? ''
    return problems(
      t.includes(cnDate(rangeStart)) && t.includes(cnDate(today)) ? undefined : `区间文案不含起止日期：${t}`,
      /\b14\b/.test(t) ? undefined : `区间文案不含 14 天：${t}`,
    )
  })
  await check('OVERVIEW_DELTA_FROM_PREVIOUS_RANGE', () => {
    const pct = Math.round(((defaultTotals.calls - prevTotals.calls) / prevTotals.calls) * 100)
    return expectEq(snap.deltas.calls, `${pct > 0 ? '+' : ''}${pct}%`, '调用次数环比')
  })

  // ③ 日历：84 格、默认区间选中 14 格、今天标记、有调用的日格数 = 夹具天数
  await check('CALENDAR_84_CELLS_DEFAULT_RANGE_SELECTED', () =>
    problems(
      expectEq(snap.cal.cells, HEATMAP_DAYS, '格子总数'),
      expectEq(snap.cal.pressedDates.length, DEFAULT_RANGE_DAYS, '选中格数'),
      expectEq(snap.cal.pressedDates[0], rangeStart, '选中起点'),
      expectEq(snap.cal.pressedDates.at(-1), today, '选中终点'),
      expectEq(snap.cal.first, addDaysISO(today, -(HEATMAP_DAYS - 1)), '窗口首日'),
      expectEq(snap.cal.last, today, '窗口末日'),
      expectEq(snap.cal.todayMarked, [today], '今天标记'),
    ))
  await check('CALENDAR_HEAT_DAYS_MATCH_FIXTURE', () => expectEq(snap.cal.cells - snap.cal.zeroCallLabels, heatDays, '有调用的日格数'))

  // ④ Provider 三态 + 模型胶囊默认态（默认模型 = 区间调用 Top 2 = alpha / beta）
  await check('PROVIDER_TRISTATE_AND_MODEL_PILLS_DEFAULT', () => {
    const cp = countPair(snap.selectedModelsText)
    return problems(
      expectEq(snap.providerAria[PA], 'true', `${PA} 组（两模型全选）aria-checked`),
      expectEq(snap.providerAria[PB], 'false', `${PB} 组（全未选）aria-checked`),
      expectEq(snap.modelPressed[alpha], 'true', 'alpha aria-pressed'),
      expectEq(snap.modelPressed[beta], 'true', 'beta aria-pressed'),
      expectEq(snap.modelPressed[gamma], 'false', 'gamma aria-pressed'),
      expectEq(cp, ['2', '3'], `模型计数文案=${snap.selectedModelsText}`),
    )
  })

  // ⑤ 图例 / 详情行默认 2 条（model 维度、目录顺序），alpha 行六列数值与夹具一致
  await check('LEGEND_AND_ROWS_DEFAULT', () => {
    const a = defaultByModel.get(alpha)
    const expectedAlpha = [fmtInt(a.calls), fmtDuration(a.durationMs), fmtDuration(a.durationMs / a.calls), fmtInt(a.thinkingChars), fmtInt(a.toolCalls), fmtInt(a.tokens)]
    return problems(
      expectEq(snap.legends.map((l) => l.key).join(','), `model:${alpha},model:${beta}`, '图例键'),
      expectEq(rowKeys(snap), `model:${alpha},model:${beta}`, '详情行键'),
      expectEq(snap.rows[0]?.cells, expectedAlpha, 'alpha 行六列'),
    )
  })

  // ⑥ 切换模型：gamma 加入 → 3 行 / pb 组 true；beta 退出 → pa 组 mixed
  await click(page, `stats-model-${gamma}`)
  snap = await settled(page, (s) => s.rows.length === 3 && s.providerAria[PB] === 'true', '加入 gamma 后 3 行')
  await check('MODEL_TOGGLE_ADDS_SERIES', () =>
    problems(
      expectEq(snap.providerAria[PB], 'true', `${PB} 组 aria-checked`),
      expectEq(snap.modelPressed[gamma], 'true', 'gamma aria-pressed'),
      expectEq(snap.legends.length, 3, '图例数'),
      expectEq(rowKeys(snap), `model:${alpha},model:${beta},model:${gamma}`, '行键'),
    ))
  await click(page, `stats-model-${beta}`)
  snap = await settled(page, (s) => s.rows.length === 2 && s.providerAria[PA] === 'mixed', 'beta 退出后 pa 组 mixed')
  await check('MODEL_TOGGLE_REMOVES_SERIES_PROVIDER_MIXED', () =>
    problems(
      expectEq(snap.providerAria[PA], 'mixed', `${PA} 组 aria-checked`),
      expectEq(snap.modelPressed[beta], 'false', 'beta aria-pressed'),
      expectEq(rowKeys(snap), `model:${alpha},model:${gamma}`, '行键'),
    ))

  // ⑦ Provider 组开关：pb 全选 → 点击取消 → false / 行减 1；再点 → 全选本组 → true
  await click(page, `stats-provider-${PB}`)
  snap = await settled(page, (s) => s.providerAria[PB] === 'false' && s.rows.length === 1, 'pb 组取消')
  await check('PROVIDER_TOGGLE_OFF', () =>
    problems(
      expectEq(snap.providerAria[PB], 'false', `${PB} 组 aria-checked`),
      expectEq(snap.modelPressed[gamma], 'false', 'gamma aria-pressed'),
      expectEq(rowKeys(snap), `model:${alpha}`, '行键'),
    ))
  await click(page, `stats-provider-${PB}`)
  snap = await settled(page, (s) => s.providerAria[PB] === 'true' && s.rows.length === 2, 'pb 组恢复')
  await check('PROVIDER_TOGGLE_ON', () => expectEq(snap.providerAria[PB], 'true', `${PB} 组 aria-checked`))

  // ⑧ 全选模型 → 3 行；切「按日期」→ 日期多选（14 胶囊 / 默认最近 3 天 / 3 行）；追加一天 / 清空 / 空态按钮全选
  await click(page, 'stats-select-all-models')
  snap = await settled(page, (s) => s.rows.length === 3 && s.providerAria[PA] === 'true' && s.providerAria[PB] === 'true', '全选模型')
  await check('SELECT_ALL_MODELS', () => expectEq(countPair(snap.selectedModelsText), ['3', '3'], `计数文案=${snap.selectedModelsText}`))
  await click(page, 'stats-dim-date')
  snap = await settled(page, (s) => s.dateFilter.visible && s.segments.dim.date === 'true' && s.rows.length === RECENT_DATES, '按日期维度')
  await check('DIMENSION_DATE_SHOWS_DATE_FILTER', () =>
    problems(
      expectEq(snap.segments.dim.date, 'true', '「按日期」radio aria-checked'),
      expectEq(snap.dateFilter.visible, true, '日期多选区可见'),
      expectEq(snap.dateFilter.pills, DEFAULT_RANGE_DAYS, '区间日期胶囊数'),
      expectEq(snap.dateFilter.pressed, recentDates, '默认选中日期'),
      expectEq(rowKeys(snap), recentDates.map((d) => `date:${d}`).join(','), '行键'),
      expectEq(countPair(snap.dateFilter.selectedText), [String(RECENT_DATES), String(DEFAULT_RANGE_DAYS)], `日期计数文案=${snap.dateFilter.selectedText}`),
    ))
  const extraDate = addDaysISO(today, -3)
  await click(page, `stats-date-${extraDate}`)
  snap = await settled(page, (s) => s.rows.length === RECENT_DATES + 1, '追加日期后 4 行')
  // 图例按序列顺序（日期升序）；明细表按当前排序键（默认 calls desc）排序——两者是同一组序列的两种视图
  await check('DATE_PILL_TOGGLE', () =>
    problems(
      expectEq(snap.legends.map((l) => l.key).join(','), [...recentDates, extraDate].sort().map((d) => `date:${d}`).join(','), '图例键（日期升序）'),
      expectEq([...snap.rows.map((r) => r.key)].sort(), [...recentDates, extraDate].sort().map((d) => `date:${d}`), '行键集合'),
      expectEq(snap.sort.calls, 'descending', '明细表仍按 calls desc'),
    ))
  await click(page, 'stats-clear-dates')
  snap = await settled(page, (s) => s.compareEmpty !== null, '清空日期后空态')
  await check('DATE_CLEAR_SHOWS_EMPTY_STATE', () => expectEq(Boolean(snap.compareEmpty), true, '空态文案'))
  await click(page, 'stats-empty-action')
  snap = await settled(page, (s) => s.dateFilter.pressed.length === DEFAULT_RANGE_DAYS && s.rows.length === DEFAULT_RANGE_DAYS, '全选区间日期')
  await check('DATE_SELECT_ALL_VIA_EMPTY_ACTION', () => expectEq(snap.rows.length, DEFAULT_RANGE_DAYS, '行数'))

  // ⑨ 切「按 Provider」→ 日期多选隐藏，2 行（probe-pa / probe-pb），pa 行调用数 = alpha + beta
  await click(page, 'stats-dim-provider')
  snap = await settled(page, (s) => !s.dateFilter.visible && s.rows.length === 2, '按 Provider 维度')
  await check('DIMENSION_PROVIDER', () => {
    const pa = sumTotals(new Map([[alpha, allByModel.get(alpha)], [beta, allByModel.get(beta)]]))
    return problems(
      expectEq(snap.dateFilter.visible, false, '日期多选区隐藏'),
      expectEq(rowKeys(snap), `provider:${PA},provider:${PB}`, '行键'),
      expectEq(snap.rows[0]?.cells[0], fmtInt(pa.calls), 'probe-pa 行调用次数'),
    )
  })

  // ⑩ 指标 / 图型切换重绘：aria-label 与 y 轴刻度随指标变；折线下 polyline 在场、柱 rect 退场
  await click(page, 'stats-dim-model')
  snap = await settled(page, (s) => s.segments.dim.model === 'true' && s.rows.length === 3, '回到按模型')
  const axisDuration = snap.chart.axisTexts.join('|')
  const ariaDuration = snap.chart.ariaLabel
  await check('CHART_BAR_DEFAULT', () =>
    problems(
      expectEq(snap.chart.svg, true, 'svg 在场'),
      expectEq(snap.segments.charttype.bar, 'true', '柱状 radio'),
      expectEq(snap.chart.polylines, 0, '柱状下无折线'),
      snap.chart.bars > 0 ? undefined : `柱 rect 数=${snap.chart.bars}`,
    ))
  await click(page, 'stats-metric-calls')
  snap = await settled(page, (s) => s.segments.metric.calls === 'true', '指标切调用次数')
  await check('METRIC_SWITCH_REDRAWS', () =>
    problems(
      expectEq(snap.chart.ariaLabel !== ariaDuration, true, '图表 aria-label 随指标变化'),
      expectEq(snap.chart.axisTexts.join('|') !== axisDuration, true, 'y 轴刻度随指标变化'),
    ))
  await click(page, 'stats-charttype-line')
  snap = await settled(page, (s) => s.segments.charttype.line === 'true' && s.chart.polylines > 0 && s.chart.bars === 0, '折线重绘')
  await check('CHART_TYPE_LINE_REDRAWS', () =>
    problems(
      expectEq(snap.chart.polylines > 0, true, 'polyline 在场'),
      expectEq(snap.chart.bars, 0, '柱 rect 退场'),
      expectEq(snap.chart.circles > 0, true, '数据点圆点在场'),
    ))
  await click(page, 'stats-charttype-bar')
  snap = await settled(page, (s) => s.chart.bars > 0 && s.chart.polylines === 0, '柱状重绘')

  // ⑪ 表头排序：默认 calls desc；点总耗时 → desc（夹具下与 calls 序不同）；再点 → asc 反序
  const byDurDesc = [...allByModel.keys()].sort((a, b) => allByModel.get(b).durationMs - allByModel.get(a).durationMs || (a < b ? -1 : 1)).map((k) => `model:${k}`)
  await check('SORT_DEFAULT_CALLS_DESC', () =>
    problems(
      expectEq(rowKeys(snap), `model:${alpha},model:${beta},model:${gamma}`, '默认行序'),
      expectEq(snap.sort.calls, 'descending', 'calls 列 aria-sort'),
      expectEq(byDurDesc.join(',') !== rowKeys(snap), true, '夹具设计：总耗时序 ≠ 调用序（否则排序断言无区分力）'),
    ))
  await click(page, 'stats-sort-durationMs')
  snap = await settled(page, (s) => s.sort.durationMs === 'descending' && rowKeys(s) === byDurDesc.join(','), '按总耗时降序')
  await check('SORT_BY_DURATION_DESC', () =>
    problems(
      expectEq(snap.sort.durationMs, 'descending', 'durationMs 列 aria-sort'),
      expectEq(snap.sort.calls, 'none', 'calls 列回 none'),
      expectEq(rowKeys(snap), byDurDesc.join(','), '行序'),
    ))
  await click(page, 'stats-sort-durationMs')
  snap = await settled(page, (s) => s.sort.durationMs === 'ascending', '按总耗时升序')
  await check('SORT_TOGGLE_ASC', () => expectEq(rowKeys(snap), [...byDurDesc].reverse().join(','), '行序'))

  // ⑫ 行展开：工具分布（中文名 / 未知回退原名 / 次数·百分比）+ 构成与拆分（触发率 / 平均字符 / 日均）
  await click(page, `stats-expand-model:${alpha}`)
  snap = await settled(page, (s) => s.expanded.some((e) => e.key === `model:${alpha}`), 'alpha 展开行')
  await check('ROW_EXPAND_TOOLS_AND_COMPOSITION', () => {
    const text = snap.expanded.find((e) => e.key === `model:${alpha}`)?.text ?? ''
    const a = defaultByModel.get(alpha)
    const activeDays = new Set([...fixture.mainSessions, ...fixture.subagents].flatMap((s) => s.turns.filter((t) => `${t.provider}/${t.model}` === alpha && t.offset >= -(DEFAULT_RANGE_DAYS - 1)).map((t) => t.offset))).size
    const musts = ['读文件', '搜索内容', 'custom_tool', '2 · 50%', `${Math.round((a.thinkingCount / a.calls) * 100)}%`, fmtInt(a.thinkingChars / a.thinkingCount), compact(a.input), fmtInt(a.output), '活跃天数3', `日均调用${(a.calls / activeDays).toFixed(1)}`]
    const missing = musts.filter((m) => !text.includes(m))
    return missing.length ? `展开行缺：${missing.join(' / ')}；文本=${text.slice(0, 300)}` : undefined
  })

  // ⑬ 图例隐藏只影响图表：全部隐藏 → 图表空态；详情行不变
  for (const key of [alpha, beta, gamma]) await click(page, `stats-legend-model:${key}`)
  snap = await settled(page, (s) => s.chart.empty, '全部图例隐藏')
  await check('LEGEND_HIDE_ONLY_AFFECTS_CHART', () =>
    problems(
      expectEq(snap.chart.empty, true, '图表「全部隐藏」空态'),
      expectEq(snap.legends.every((l) => l.pressed === 'false'), true, '三条图例 aria-pressed=false'),
      expectEq(snap.rows.length, 3, '详情行不受影响'),
    ))

  // ⑭ 重置：维度 / 指标 / 图型 / 模型集合 / 排序 / 展开 / 隐藏 / 快捷区间全部回默认
  await click(page, 'stats-reset')
  snap = await settled(page, (s) => s.rows.length === 2 && s.sort.calls === 'descending' && s.chart.svg && s.expanded.length === 0, '重置回默认')
  await check('RESET_RESTORES_DEFAULTS', () =>
    problems(
      expectEq(snap.segments.dim.model, 'true', '维度 model'),
      expectEq(snap.segments.metric.duration, 'true', '指标 duration'),
      expectEq(snap.segments.charttype.bar, 'true', '图型 bar'),
      expectEq(rowKeys(snap), `model:${alpha},model:${beta}`, '默认模型集合'),
      expectEq(snap.sort.calls, 'descending', '排序 calls desc'),
      expectEq(snap.expanded.length, 0, '展开清空'),
      expectEq(snap.legends.every((l) => l.pressed === 'true'), true, '隐藏清空'),
      expectEq(snap.dateFilter.visible, false, '日期多选区隐藏'),
      expectEq(snap.quick['14'], 'true', '近 14 天快捷键激活'),
      expectEq(snap.cal.pressedDates.length, DEFAULT_RANGE_DAYS, '日历选中 14 格'),
    ))

  // ⑮ 区间变化：日历单击一天 → 选中 1 格 + 大盘重算；快捷近 7 天 → 7 格；再回近 14 天
  const singleDay = addDaysISO(today, -3)
  await clickSel(page, `${TID('stats-cal-cell')}[data-date="${singleDay}"]`)
  snap = await settled(page, (s) => s.cal.pressedDates.length === 1, '日历单击单日')
  await check('CALENDAR_CLICK_SINGLE_DAY', () => {
    const single = expectedByModel(fixture, -3, -3, DEFAULT_MODELS)
    return problems(
      expectEq(snap.cal.pressedDates, [singleDay], '选中格'),
      expectEq(snap.metrics.calls, fmtInt(sumTotals(single).calls), '单日调用次数'),
      snap.rangeText?.includes('共 1 天') ? undefined : `区间文案=${snap.rangeText}`,
    )
  })
  await click(page, 'stats-quick-7')
  snap = await settled(page, (s) => s.cal.pressedDates.length === 7, '近 7 天')
  await check('QUICK_RANGE_7_DAYS', () =>
    problems(
      expectEq(snap.cal.pressedDates.length, 7, '选中格数'),
      expectEq(snap.quick['7'], 'true', '近 7 天 aria-pressed'),
      expectEq(snap.quick['14'], 'false', '近 14 天 aria-pressed'),
    ))
  await click(page, 'stats-quick-14')
  snap = await settled(page, (s) => s.cal.pressedDates.length === DEFAULT_RANGE_DAYS, '回到近 14 天')

  // ⑯ 页脚：数据状态文案（截至时刻 + 入账文件数 = 夹具文件数）+ 额度阈值输入在场
  await check('FOOTER_DATA_STATUS', () =>
    problems(
      expectEq(snap.footer.visible, true, '页脚在场'),
      /\d{2}:\d{2}/.test(snap.footer.asof ?? '') ? undefined : `截至时刻文案=${snap.footer.asof}`,
      expectEq(Number((snap.footer.ingest ?? '').match(/(\d+)/)?.[1]), files.length, `入账文件数文案=${snap.footer.ingest}`),
    ))
  await check('QUOTA_THRESHOLD_INPUT_EXISTS', () => {
    const q = snap.quota
    const v = Number(q.value)
    return problems(
      expectEq(q.exists, true, '输入在场'),
      expectEq(q.type, 'number', 'type=number'),
      Number.isInteger(v) && v >= 1 && v <= 10_000 ? undefined : `阈值值=${q.value}（期望 1–10000 整数）`,
    )
  })

  // ⑰ 额度阈值经真实写路径：改值 + 失焦 → RPC 回读新值 → 广播回写后输入仍为新值
  await check('QUOTA_THRESHOLD_WRITE_ROUNDTRIP', async () => {
    const before = await protocol.call('config.getQuotaCallRefresh', {}, { replyType: 'config.quotaCallRefresh', timeoutMs: 15_000 })
    const target = before.config?.threshold === 77 ? 78 : 77
    const input = page.locator(TID('setting-quota-refresh-threshold'))
    await input.fill(String(target), { timeout: 10_000 })
    await input.press('Tab', { timeout: 10_000 })
    await until(
      page,
      (expected) => {
        const el = document.querySelector('[data-testid="setting-quota-refresh-threshold"]')
        return el && el.value === String(expected) && el.disabled === false
      },
      target,
      '阈值输入回写为新值',
    )
    const rpc = await protocol.call('config.getQuotaCallRefresh', {}, { replyType: 'config.quotaCallRefresh', timeoutMs: 15_000 })
    return expectEq(rpc.config?.threshold, target, 'RPC 回读阈值')
  })

  // ⑱ 导出 CSV：stub 下载链截获文本（BOM + 表头 + 夹具行 + 文件名），验证后恢复原函数
  await check('EXPORT_CSV_BOM_AND_ROWS', async () => {
    await page.evaluate(() => {
      const w = window
      w.__statsProbe = { csv: null, filename: null, clicked: 0, orig: { create: URL.createObjectURL, revoke: URL.revokeObjectURL, click: HTMLAnchorElement.prototype.click } }
      URL.createObjectURL = (blob) => {
        // Blob.text() 走 UTF-8 decode 会吞掉开头的 BOM；要验证 BOM 必须用 ignoreBOM（= 不剥 BOM）解码
        blob.arrayBuffer().then((buf) => { w.__statsProbe.csv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf) })
        return 'blob:stats-probe'
      }
      URL.revokeObjectURL = () => {}
      HTMLAnchorElement.prototype.click = function () {
        w.__statsProbe.clicked += 1
        w.__statsProbe.filename = this.download
      }
    })
    try {
      await click(page, 'stats-export-csv')
      await until(page, () => Boolean(window.__statsProbe?.csv), undefined, 'CSV 文本截获', 10_000)
      const got = await page.evaluate(() => ({ csv: window.__statsProbe.csv, filename: window.__statsProbe.filename, clicked: window.__statsProbe.clicked }))
      const csvLine = (label, t) => `${label},模型,${t.calls},${(t.durationMs / 1000).toFixed(1)},${(t.durationMs / t.calls / 1000).toFixed(2)},${t.thinkingChars},${t.toolCalls},${t.input},${t.output},0,${t.tokens}`
      const lines = (got.csv ?? '').split('\r\n')
      return problems(
        expectEq(got.clicked, 1, '下载锚点点击次数'),
        expectEq(lines[0], `${CSV_BOM}${CSV_HEADER}`, '首行 = BOM + 表头'),
        expectEq(lines[1], csvLine('alpha', defaultByModel.get(alpha)), 'alpha 行'),
        expectEq(lines[2], csvLine('beta', defaultByModel.get(beta)), 'beta 行'),
        expectEq(lines.length, 4, '行数 = 表头 + 2 行 + 尾 CRLF（末尾空段）'),
        expectEq(got.filename, `taiji-stats-${rangeStart}_${today}.csv`, '文件名'),
      )
    } finally {
      await page.evaluate(() => {
        const p = window.__statsProbe
        if (!p) return
        URL.createObjectURL = p.orig.create
        URL.revokeObjectURL = p.orig.revoke
        HTMLAnchorElement.prototype.click = p.orig.click
      }).catch(() => {})
    }
  })

  // ⑲ 数据层交叉核对：RPC usage.getAnalysis（rangeDays 0 = 全量）的 statsRows 与全时段夹具一致
  //    （2 provider / 3 模型 / 3 来源 / 多日；默认区间外的上一周期两天也入账）
  await check('DATA_LAYER_STATS_ROWS_MATCH_FIXTURE', async () => {
    const allTimeByModel = expectedByModel(fixture, -365, 0, null)
    const res = await protocol.call(
      'usage.getAnalysis',
      { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: ALL_SOURCES },
      { replyType: 'usage.getAnalysis:result', timeoutMs: 30_000 },
    )
    const rows = res.statsRows ?? []
    const distinct = (f) => [...new Set(rows.map(f))].sort()
    const out = [
      expectEq(distinct((r) => r.provider).join(','), `${PA},${PB}`, 'providers'),
      expectEq(distinct((r) => `${r.provider}/${r.model}`).join(','), [alpha, beta, gamma].join(','), 'models'),
      expectEq(distinct((r) => r.src).join(','), 'main,subagent,workflow', 'sources'),
      expectEq(distinct((r) => r.date).length, heatDays, '有调用的日期数'),
    ]
    for (const [key, exp] of allTimeByModel) {
      const [p, m] = key.split('/')
      const mine = rows.filter((r) => r.provider === p && r.model === m)
      const sum = (f) => mine.reduce((acc, r) => acc + f(r), 0)
      out.push(
        expectEq(sum((r) => r.calls), exp.calls, `${key} calls`),
        expectEq(sum((r) => r.durationMs), exp.durationMs, `${key} durationMs`),
        expectEq(sum((r) => r.thinkingChars), exp.thinkingChars, `${key} thinkingChars`),
        expectEq(sum((r) => r.thinkingCount), exp.thinkingCount, `${key} thinkingCount`),
        expectEq(sum((r) => r.toolCalls), exp.toolCalls, `${key} toolCalls`),
        expectEq(sum((r) => r.input + r.output + r.cacheRead + r.cacheWrite), exp.tokens, `${key} tokens`),
      )
    }
    const alphaTools = rows.filter((r) => r.model === 'alpha').flatMap((r) => r.tools)
    const alphaToolsSum = alphaTools.reduce((acc, t) => ({ ...acc, [t.name]: (acc[t.name] ?? 0) + t.count }), {})
    out.push(expectEq(Object.entries(alphaToolsSum).sort(), [['custom_tool', 1], ['grep', 1], ['read', 2]], 'alpha 工具计数'))
    out.push(expectEq((res.ingest?.files ?? -1) >= 0, true, 'ingest 计数透传'))
    return problems(...out)
  })

  // ⑳ 账本文件确实由真实入账链路写出（探针未直写账本）：m / t / g 三型记录在场
  await check('LEDGER_WRITTEN_BY_INGEST', () => {
    const ledger = path.join(dataDir, 'usage-ledger', 'ledger.jsonl')
    if (!fs.existsSync(ledger)) return `账本文件不存在：${ledger}`
    const kinds = {}
    for (const l of fs.readFileSync(ledger, 'utf8').split('\n')) {
      if (!l) continue
      try {
        const k = JSON.parse(l).t
        kinds[k] = (kinds[k] ?? 0) + 1
      } catch {
        /* 坏行 */
      }
    }
    return kinds.m > 0 && kinds.t > 0 && kinds.g > 0 ? undefined : `账本记录类型计数=${JSON.stringify(kinds)}`
  })

  // ㉑ 页面无未捕获异常（console.error 只记录供诊断，不判）
  await check('NO_PAGE_ERRORS', () => (pageErrors.length === 0 ? undefined : `pageerror=${pageErrors.length}：${pageErrors.slice(0, 3).join(' | ')}`))
  if (consoleErrors.length > 0) console.log(`  [info] console.error 条数=${consoleErrors.length}（不判）：${consoleErrors.slice(0, 3).join(' | ').slice(0, 600)}`)
}

main().catch((e) => {
  console.error('[stats-page] 探针异常退出:', e?.message ?? e)
  if (e?.hint) console.error('hint:', e.hint)
  if (e?.evidence) console.error('evidence:', JSON.stringify(e.evidence).slice(0, 1200))
  process.exit(1)
})
