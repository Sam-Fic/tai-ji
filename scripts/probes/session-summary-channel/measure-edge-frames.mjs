#!/usr/bin/env node
/**
 * measure-edge-frames —— session-summary-channel T16 性能度量探针（E 程序「会话摘要投影 +
 * 增量通道」验收 acceptance T16 行；度量方法沿用 scripts/probes/frontend-incremental-invariants
 * 的真机采集骨架）。
 *
 * 真机驱动三类边沿（mock-http 零 token 通道：subagent 孙进程只有这条可达通道），从
 * 协议客户端 WS 侧统计 session.summary 增量帧的帧数与字节数，对照 acceptance 性能预期：
 *   - 每边沿 O(1)：单边沿触达帧数 ≤ 3（回合终态恰好 1 帧 upsert = T2 契约；派发/挂起类
 *     计数边沿 1-2 帧），20 会话负载下不随 N 增长（对照：整表广播 = O(N) 帧）；
 *   - 单帧 ≤1.2KB：session.summary upsert 帧 JSON 字节数 ≤ 1229（acceptance T16 口径
 *     「整表 18KB → 单帧 ≤1.2KB」）；
 *   - 打开列表页请求数不变：壳侧 CDP 统计「connected → 列表页首读」窗口的 config.sessions
 *     整表帧数（首读快照 ≤2：sendInitialState / reply 快照二选一或并存），以及边沿驱动
 *     窗口内 config.sessions 推送帧数 = 0（legacyBroadcastSessionList 过渡广播已退役，
 *     F11 出站收敛——整表帧只由拉取产生）。
 *
 * 采集面分工：协议客户端（runtime-token 直连）承载帧数/字节统计的权威面；移动壳（CDP
 * webSocketFrameReceived）承载「壳连接视角」的整表帧到达面。两条连接同享 publisher 的
 * 全局 broadcast，帧序列一致。
 *
 * 输出：逐哨兵 PASS/FAIL 行 + 结构化 JSON（--out <path> 落盘；stdout 同步打印摘要）。
 * 退出码：0 = 全部哨兵 PASS；1 = 任一 FAIL；2 = 装配/环境异常（不出哨兵行）。
 *
 * 用法：node scripts/probes/session-summary-channel/measure-edge-frames.mjs [--repo <worktree 根>] [--out <json 路径>]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1] : null
}

const REPO = path.resolve(argValue('--repo') ?? REPO_DEFAULT)
const OUT_PATH = argValue('--out')
const VERIFY_LIB = path.join(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib')

/** T16 判据常量（acceptance 口径）。 */
const FRAME_BUDGET_BYTES = 1229 // 单帧 ≤1.2KB
const FRAMES_PER_EDGE_BUDGET = 3 // 每边沿 O(1)（终态 1 帧 + 计数伴生 ≤2）
const LIST_OPEN_TABLE_FRAMES_BUDGET = 2 // 列表首读整表帧（sendInitialState / reply 快照）
const LOAD_SESSIONS_N = 20 // 20 会话负载（acceptance T16 口径）

let failed = 0
function pass(name, detail = '') {
  console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`)
}
function fail(name, detail = '') {
  failed += 1
  console.log(`FAIL ${name}`)
  if (detail) console.error(`  [${name}] ${detail}`)
}

/** 子演员长文本（tps=8 节流 ≈28s 流式窗口，撑「后台计数」边沿观察期）。 */
function longSubText(marker) {
  return `${marker} ` + 'process the queued subtask step by step and report intermediate findings. '.repeat(14)
}

/** 主演员队列（探针内嵌；步序与 mobile-session-summary-list 同族设计，spare 吸收完成通知轮）。 */
const MAIN_STEPS = [
  // E1：回合终态边沿（text 直接收尾）
  { text: 'T16-E1-ROUND-DONE', stopReason: 'stop' },
  // E2a：派发长跑子代理 → E2b：主回合收尾（后台计数 upsert）
  {
    text: '派发一个后台子代理。',
    toolCalls: [{ name: 'subagent_start', args: { task: `Subtask: ${longSubText('T16-SUB')}`, slug: 't16-sub', model: 'mockllm/mock-sub-a', fork: false } }],
    stopReason: 'toolUse',
  },
  { text: 'T16-E2B-ROUND-DONE', stopReason: 'stop' },
  { text: 'noted-t16-a', stopReason: 'stop' },
  { text: 'noted-t16-b', stopReason: 'stop' },
  // E3：ask_user 挂起（pendingUi 计数 upsert；abort 终结 → 失效摘除）
  {
    text: '先问一个问题再继续。',
    toolCalls: [{
      name: 'ask_user',
      args: { questions: [{ header: 'DB', question: '选哪个数据库？', options: [{ label: 'SQLite', description: '零运维' }, { label: 'Postgres', description: '强一致' }] }] },
    }],
    stopReason: 'toolUse',
  },
  { text: 'T16-SPARE-1', stopReason: 'stop' },
  { text: 'T16-SPARE-2', stopReason: 'stop' },
]

/** 移动壳打开 + CDP WS 帧监听（壳连接视角的整表帧到达面）。 */
async function openShellWithCdpTap(lib, instance) {
  const info = instance.info()
  const token = JSON.parse(fs.readFileSync(path.join(instance.dataDir, 'remote-access.json'), 'utf8')).token
  const shell = await lib.openMobileShell({ repo: REPO, runtimePort: info.runtimePort, token, locale: 'zh-CN' })
  const connected = await lib.waitForShellConnected(shell.page, { timeoutMs: 30_000 })
  if (!connected) throw new Error(`壳未达 connected（console tail:\n${shell.consoleLines.slice(-10).join('\n')}）`)
  const cdp = await shell.context.newCDPSession(shell.page)
  await cdp.send('Network.enable')
  const frames = []
  cdp.on('Network.webSocketFrameReceived', (e) => {
    const payload = e.response?.payloadData ?? ''
    if (!payload.includes('"type"')) return
    const kind = payload.includes('"type":"config.sessions"')
      ? 'config.sessions'
      : payload.includes('"type":"session.summary"')
        ? 'session.summary'
        : null
    if (kind !== null) frames.push({ kind, at: Date.now(), bytes: Buffer.byteLength(payload, 'utf8') })
  })
  return { shell, cdp, frames }
}

/** 条件等待（探针内联小原语，不复用 verify-taiji lib 的 pollFor——保持探针自包含度）。 */
async function pollUntil(fn, { timeoutMs = 30_000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  for (;;) {
    last = await fn()
    if (last) return last
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

/** 窗口切片统计：protocol.events 里 [since, end??now) 的本会话 session.summary 帧。 */
function summaryFramesInWindow(events, since, sid, end = events.length) {
  return events
    .slice(since, end)
    .filter((e) => e.type === 'session.summary' && e.payload?.sessionId === sid)
}

/** 帧字段演化序列（证明每帧是独立投影状态变化而非重复风暴；T2 契约 = 每边沿恰好 1 帧）。 */
function frameEvolution(frames) {
  return frames.map((f) => {
    const s = f.payload?.session ?? {}
    return { status: s.status, sub: s.runningSubagents ?? 0, wf: s.runningWorkflows ?? 0, pending: s.pendingUiRequests ?? 0 }
  })
}

/** 边沿统计归一（帧数/最大字节/字节序列/字段演化序列）。 */
function edgeStat(name, frames) {
  const byteSizes = frames.map((f) => Buffer.byteLength(JSON.stringify(f), 'utf8'))
  return {
    name,
    frames: frames.length,
    maxBytes: byteSizes.length ? Math.max(...byteSizes) : 0,
    bytes: byteSizes,
    evolution: frameEvolution(frames),
  }
}

/** E3 独立队列（独立会话 mock-3 专用；见 createInstance 前编排教训注释）。 */
const E3_STEPS = [
  {
    text: '先问一个问题再继续。',
    toolCalls: [{
      name: 'ask_user',
      args: { questions: [{ header: 'DB', question: '选哪个数据库？', options: [{ label: 'SQLite', description: '零运维' }, { label: 'Postgres', description: '强一致' }] }] },
    }],
    stopReason: 'toolUse',
  },
]

/** T16 探针装配（setup phase）：动态 import + 一次性数据目录 + 实例创建 + remote-access 预置。 */
async function setupProbe() {
  const [{ createInstance }, shellHelper, { createProtocol }] = await Promise.all([
    import(pathToFileURL(path.join(VERIFY_LIB, 'instance.mjs')).href),
    import(pathToFileURL(path.join(VERIFY_LIB, '..', '..', 'scenarios', 'lib', 'mobile-shell-helper.mjs')).href),
    import(pathToFileURL(path.join(VERIFY_LIB, 'protocol.mjs')).href),
  ])
  // 数据目录：~/.taiji-dev/verify-* 树内（--data-dir 值域约束；verify-* 前缀 = 一次性目录，
  // 收尾自删）+ launch 前预置 remote-access.json（壳验身链需要；协议客户端走 runtime-token）
  const dataDir = path.join(os.homedir(), '.taiji-dev', `verify-t16-${process.pid}-${Date.now().toString(36)}`)
  fs.mkdirSync(dataDir, { recursive: true })
  const instance = createInstance({
    repo: REPO,
    name: `t16-edge-frames-${process.pid}-${Date.now().toString(36)}`,
    dataDir,
    background: true,
    llm: { tps: 8, models: ['mock-1', 'mock-3', 'mock-sub-a'], responses: { 'mockllm/mock-1': MAIN_STEPS, 'mockllm/mock-3': E3_STEPS, 'mockllm/mock-sub-a': [{ text: longSubText('T16-SUB-RESULT'), stopReason: 'stop' }] } },
  })
  // remote-access.json 预置（createInstance 不接管 remote-access——那是 run.mjs 的 meta 钩子职责）
  shellHelper.writeRemoteAccessConfig(dataDir, shellHelper.generateRemoteToken())
  return { lib: shellHelper, instance, dataDir, createProtocol }
}

/** 建主会话 + 追加负载会话（load phase）+ 整表基线字节数（acceptance T16 对照面）。 */
async function loadSessionsAndBaseline(proto, report) {
  const sid = (await proto.call('session.create', { cwd: REPO, label: 'T16-EDGE-MAIN' }, { timeoutMs: 120_000 })).session?.id
  if (!sid) throw new Error('session.create 未返回 sessionId')
  await proto.subscribe(sid)
  console.log(`  [load] 建主会话 ${sid}，追加 ${LOAD_SESSIONS_N - 1} 个负载会话…`)
  for (let i = 1; i < LOAD_SESSIONS_N; i++) {
    await proto.call('session.create', { cwd: REPO, label: `T16-LOAD-${String(i).padStart(2, '0')}` }, { timeoutMs: 120_000 })
  }
  const tableReply = await proto.call('config.sessions', {}, { timeoutMs: 30_000 })
  report.tableBaselineBytes = Buffer.byteLength(JSON.stringify(tableReply), 'utf8')
  console.log(`  [baseline] 20 会话整表快照（config.sessions reply）= ${report.tableBaselineBytes}B`)
  return sid
}

/** 壳打开 + 列表页首读统计（measure phase）：reload 重放首读窗口 + 初始化帧排空。 */
async function measureListOpen(lib, instance, report) {
  // ── 壳打开（列表页首读统计：reload 重放首读窗口——CDP 监听挂上后重载才能抓到首读帧）──
  const shellHandle = await openShellWithCdpTap(lib, instance)
  const { shell, frames: shellFrames } = shellHandle
  shellFrames.length = 0
  await shell.page.reload({ waitUntil: 'domcontentloaded' })
  await lib.waitForShellConnected(shell.page, { timeoutMs: 30_000 })
  await pollUntil(async () => {
    const count = await shell.page.locator('[data-testid^="session-row-"]').count()
    return count >= LOAD_SESSIONS_N ? count : null
  }, { timeoutMs: 30_000 })
  const listOpenFrames = shellFrames.filter((f) => f.kind === 'config.sessions')
  report.listOpen = { tableFrames: listOpenFrames.length, bytes: listOpenFrames.map((f) => f.bytes) }
  // 边沿窗口起点 = 连接初始化帧排空（sendInitialState / loadSessions reply 在连接完成后仍有
  // 到达尾延迟；连续 2s 无新帧才进入边沿窗口，防初始化帧被误计为边沿窗口整表推送）
  await pollUntil(async () => {
    const n = shellFrames.length
    await new Promise((r) => setTimeout(r, 2_000))
    return shellFrames.length === n
  }, { timeoutMs: 15_000 })
  shellFrames.length = 0
  if (listOpenFrames.length <= LIST_OPEN_TABLE_FRAMES_BUDGET) {
    pass('LIST_OPEN_TABLE_FRAMES', `列表首读整表帧 = ${listOpenFrames.length}（预算 ≤${LIST_OPEN_TABLE_FRAMES_BUDGET}：sendInitialState/reply 快照）`)
  } else {
    fail('LIST_OPEN_TABLE_FRAMES', `列表首读整表帧 = ${listOpenFrames.length} > 预算 ${LIST_OPEN_TABLE_FRAMES_BUDGET}`)
  }
  return shellHandle
}

/** E1 边沿（measure phase）：回合终态（text 直接收尾 → 恰好 1 帧 upsert，T2 契约）。 */
async function measureTurnTerminalEdge(proto, sid, report) {
  const since = proto.events.length
  await proto.send(sid, 'e1 terminal round')
  const end1 = await proto.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
  if (!end1.ok) throw new Error(`E1 回合未正常收尾: ${end1.type}`)
  const e1 = summaryFramesInWindow(proto.events, since, sid)
  report.edges.push(edgeStat('turn-terminal', e1))
}

/** E2 边沿（measure phase）：子代理派发（后台计数点亮）+ 完成收敛（计数归零 upsert）。 */
async function measureSubagentEdges(proto, sid, report) {
  const since = proto.events.length
  await proto.send(sid, 'e2 dispatch subagent')
  const end2 = await proto.waitTurnEnd(sid, { since, timeoutMs: 120_000 })
  if (!end2.ok) throw new Error(`E2 回合未正常收尾: ${end2.type}`)
  // 窗口 1：主回合收尾 + 后台计数点亮（subagent 流式 28s 窗内）
  const dispatchFrames = summaryFramesInWindow(proto.events, since, sid)
  report.edges.push(edgeStat('subagent-dispatch', dispatchFrames))
  // 窗口 2：子代理完成（后台计数归零 upsert）——窗口天然含复合边沿：计数归零 + status
  // done + 完成通知主轮起/止（完成通知由完成事件同步触发，与归零帧紧邻交错，无物理
  // 切分边界）。判定口径 = 帧数 ≤ 独立投影边沿上界 4 且帧序列逐帧演化（T2 契约：
  // 每边沿恰好 1 帧，零重复风暴）。
  const settleSince = proto.events.length
  const settled = await pollUntil(async () => {
    const reply = await proto.call('config.sessions', {}, { timeoutMs: 15_000 }).catch(() => null)
    const s = (reply?.groups ?? []).flatMap((g) => g.sessions ?? []).find((x) => x.id === sid)
    return s && s.status !== 'active' && (s.runningSubagents ?? 0) === 0 ? s : null
  }, { timeoutMs: 60_000, intervalMs: 150 })
  if (!settled) throw new Error('E2 子代理未在 60s 内收敛（tps 节流窗过期或派发失败）')
  const settleFrames = summaryFramesInWindow(proto.events, settleSince, sid)
  const settledStat = edgeStat('subagent-settled', settleFrames)
  settledStat.compositeEdges = 'settled + status-done + notify-turn-active + notify-turn-done'
  report.edges.push(settledStat)
}

/** E3 边沿（measure phase）：ask_user 挂起（pendingUi upsert）+ abort 终结（失效摘除 upsert）。 */
async function measureFormPendingEdges(proto, report) {
  // [编排教训 2026-12-15] E3（ask_user）用独立会话 + 独立 model 队列（mock-3）：mock-1 队列
  // 的后续步会被 E2 子代理完成通知轮消耗（轮数不可预知），同队列步错位会让 E3 拿不到
  // ask_user 步（mobile-session-summary-list 首跑同族教训）。
  const sidForm = (await proto.call('session.create', { cwd: REPO, label: 'T16-EDGE-FORM', modelOverride: 'mockllm/mock-3' }, { timeoutMs: 120_000 })).session?.id
  if (!sidForm) throw new Error('E3 会话创建失败')
  await proto.subscribe(sidForm)
  const since = proto.events.length
  await proto.send(sidForm, '先问一个问题再继续')
  const pendingS = await pollUntil(async () => {
    const reply = await proto.call('config.sessions', {}, { timeoutMs: 15_000 }).catch(() => null)
    const s = (reply?.groups ?? []).flatMap((g) => g.sessions ?? []).find((x) => x.id === sidForm)
    return s && (s.pendingUiRequests ?? 0) > 0 ? s : null
  }, { timeoutMs: 45_000 })
  if (!pendingS) throw new Error('E3 ask_user 未在 45s 内点亮挂起计数（G4 摘要投影断言前置失败）')
  const pendingFrames = summaryFramesInWindow(proto.events, since, sidForm)
  report.edges.push(edgeStat('form-pending', pendingFrames))
  const abortSince = proto.events.length
  await proto.call('message.abort', { sessionId: sidForm }, { timeoutMs: 30_000 }).catch(() => null)
  await pollUntil(async () => {
    const reply = await proto.call('config.sessions', {}, { timeoutMs: 15_000 }).catch(() => null)
    const s = (reply?.groups ?? []).flatMap((g) => g.sessions ?? []).find((x) => x.id === sidForm)
    return s && (s.pendingUiRequests ?? 0) === 0 ? s : null
  }, { timeoutMs: 30_000 })
  const abortFrames = summaryFramesInWindow(proto.events, abortSince, sidForm)
  report.edges.push(edgeStat('form-abort-terminal', abortFrames))
}

/** 壳连接视角判定（judge phase）：边沿驱动窗口内整表推送帧数（F11：过渡广播退役 → 应为 0）。 */
function judgeShellDuringEdges(shellFrames, report) {
  const shellConfigDuringEdges = shellFrames.filter((f) => f.kind === 'config.sessions').length
  const shellSummaryDuringEdges = shellFrames.filter((f) => f.kind === 'session.summary').length
  report.shellDuringEdges = { configSessionsPushes: shellConfigDuringEdges, sessionSummaryFrames: shellSummaryDuringEdges }
  if (shellConfigDuringEdges === 0) {
    pass('NO_TABLE_PUSH_DURING_EDGES', '边沿驱动窗口壳连接零 config.sessions 推送（整表帧只由拉取产生）')
  } else {
    fail('NO_TABLE_PUSH_DURING_EDGES', `边沿窗口壳连接收到 ${shellConfigDuringEdges} 帧 config.sessions 推送（过渡广播未退役或其它整表广播点残留）`)
  }
}

/** 单边沿判定（judge phase）：帧数/字节预算 + 演化独立性。 */
function judgeOneEdge(edge) {
  const FRAME_BUDGET_BY_EDGE = { 'subagent-settled': 4 }
  const frameBudget = FRAME_BUDGET_BY_EDGE[edge.name] ?? FRAMES_PER_EDGE_BUDGET
  const evolutionJson = edge.evolution.map((f) => JSON.stringify(f))
  const adjacentDistinct = evolutionJson.every((v, i) => i === 0 || v !== evolutionJson[i - 1])
  const okFrames = edge.frames <= frameBudget
  const okBytes = edge.maxBytes <= FRAME_BUDGET_BYTES
  if (okFrames && okBytes && adjacentDistinct) {
    pass(`EDGE_O1_${edge.name}`, `帧数=${edge.frames}（≤${frameBudget}${edge.compositeEdges ? '，复合窗口：' + edge.compositeEdges : ''}）maxBytes=${edge.maxBytes}（≤${FRAME_BUDGET_BYTES}）相邻帧全不同=${adjacentDistinct}`)
  } else {
    fail(`EDGE_O1_${edge.name}`, `帧数=${edge.frames}（预算 ≤${frameBudget}）maxBytes=${edge.maxBytes}（预算 ≤${FRAME_BUDGET_BYTES}）相邻帧全不同=${adjacentDistinct}${edge.compositeEdges ? '（复合窗口：' + edge.compositeEdges + '）' : ''}`)
  }
}

/** 判定汇总（settled 复合窗口独立边沿上界 4，其余 ≤3；字节预算统一 ≤1.2KB；
 * 演化独立性 = 相邻帧字段不同——publisher diff 契约「无变化不发帧」的准确语义；
 * 非相邻帧同态合法：投影可经中间态回到同值，如 done→active→done）。 */
function judgeEdges(report) {
  for (const edge of report.edges) judgeOneEdge(edge)
}

/** 整表 vs 单帧收敛比对照（acceptance「整表 18KB → 单帧 ≤1.2KB」）。 */
function judgeTableVsEdge(report) {
  if (report.tableBaselineBytes > 0) {
    const maxEdgeBytes = Math.max(...report.edges.map((e) => e.maxBytes), 0)
    const ratio = maxEdgeBytes > 0 ? (report.tableBaselineBytes / maxEdgeBytes).toFixed(1) : 'n/a'
    pass('TABLE_VS_EDGE_RATIO', `整表 ${report.tableBaselineBytes}B vs 单帧 max ${maxEdgeBytes}B（≈${ratio}× 收敛；对照 acceptance「整表 18KB → 单帧 ≤1.2KB」）`)
  }
}

/** 协议帧类型分布（finally 落盘报告的附赠观测面）。 */
function frameTypeDistribution(events) {
  const dist = {}
  for (const e of events) dist[e.type] = (dist[e.type] ?? 0) + 1
  return dist
}

/** 收尾（report phase）：失败现场保全（报告先落盘）→ 拆壳/协议/实例 → 一次性数据目录自删。 */
async function finalizeProbe({ lib, instance, dataDir, proto, shellHandle, report, assemblyError }) {
  // 失败现场保全：全量报告 + 协议帧类型分布先落盘再拆实例
  try {
    if (proto) report.frameTypeDistribution = frameTypeDistribution(proto.events)
    const out = OUT_PATH ?? path.join(dataDir, 't16-report.json')
    fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
    console.log(`  [report] ${out}`)
  } catch (e) {
    console.error(`[report] 写出失败: ${e?.message ?? e}`)
  }
  if (shellHandle) await lib.closeMobileShell(shellHandle.shell).catch(() => {})
  if (proto) await proto.close().catch(() => {})
  await instance.dispose().catch((e) => {
    console.error('[dispose] 失败（数据目录保留定位）:', e?.message ?? e)
    if (instance.pid) console.error(`[dispose] 残留 PID=${instance.pid}（按 PID 核对后处置，勿宽泛 pkill）`)
  })
  // 一次性数据目录收尾自删（launch 成功过才删——launch 失败时保留现场）
  if (assemblyError === null) {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

/** 编排主流程：装配 → 负载 → 列表首读 → 三类边沿驱动 → 判定汇总 → 收尾。 */
async function main() {
  const probe = await setupProbe()
  let proto = null
  let shellHandle = null
  let assemblyError = null
  const report = { edges: [], tableBaselineBytes: 0, listOpen: {}, shellDuringEdges: {}, budget: { frameBytes: FRAME_BUDGET_BYTES, framesPerEdge: FRAMES_PER_EDGE_BUDGET, listOpenTableFrames: LIST_OPEN_TABLE_FRAMES_BUDGET } }
  try {
    await probe.instance.launch()
    await probe.instance.waitReady()
    proto = await probe.createProtocol({ dataDir: probe.instance.dataDir, runtimePort: probe.instance.info().runtimePort })
    const sid = await loadSessionsAndBaseline(proto, report)
    shellHandle = await measureListOpen(probe.lib, probe.instance, report)
    await measureTurnTerminalEdge(proto, sid, report)
    await measureSubagentEdges(proto, sid, report)
    await measureFormPendingEdges(proto, report)
    judgeShellDuringEdges(shellHandle.frames, report)
    judgeEdges(report)
    judgeTableVsEdge(report)
  } catch (e) {
    assemblyError = e
    console.error(`[assembly/probe] ${e?.stack ?? e}`)
    if (proto !== null && report.edges.length > 0) {
      fs.writeFileSync(path.join(probe.dataDir, 't16-partial-report.json'), JSON.stringify(report, null, 2))
    }
  } finally {
    await finalizeProbe({ lib: probe.lib, instance: probe.instance, dataDir: probe.dataDir, proto, shellHandle, report, assemblyError })
  }

  if (assemblyError !== null) {
    console.log('T16 result: ASSEMBLY-ERROR（装配异常未出哨兵行，exit 2；报告已落盘）')
    process.exit(2)
  }
  console.log(failed === 0 ? 'T16 result: PASS' : `T16 result: FAIL (${failed} check(s) failed)`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(`[fatal] ${e?.stack ?? e}`)
  process.exit(2)
})
