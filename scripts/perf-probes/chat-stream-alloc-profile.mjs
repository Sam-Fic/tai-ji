#!/usr/bin/env node
/**
 * T11 真机探针：CDP 分配速率与热点对拍（frontend-incremental-impl 验收 T11，
 * docs/PERFORMANCE.md §6 口径；覆盖 G2/G4/G5）。
 *
 * 场景：≥600 消息会话流式窗内三断言：
 *   ① 热点退出：self-time 排名前 N 不含 truncateToolOutput / rebuildFileLogProjection
 *      （分层增量投影后两者退出热点）→ HOTSPOT_EXITED；
 *   ② 每帧堆分配速率 ≤ 阈值（performance.memory usedJSHeapSize 差分 / delta_batch 帧数）
 *      → ALLOC_RATE_OK；
 *   ③ 历史 <Turn> 渲染 0 次（DOM mutation 计数，同 T7 口径）→ HISTORICAL_TURN_RERENDER_0。
 *   三者全绿 → ALLOC_DROP_PASS。
 *
 * 采集口径：CPU profile = CDP Profiler（窗 = 提交时刻起的显式 windowMs，harness 同款
 * 双有效性门：采样量 ≥ window×0.5 + nonIdle ≥ 2%）；堆分配 = performance.memory 差分
 * （Chromium 专属，缺 API 即测量无效 exit 3；HeapProfiler.startSampling 留作逐帧归因的
 * 下一档口径，本探针只做阈值判定不落采样树）。
 *
 * 前置（调用方管理实例生命周期）：faux 装配实例 + ≥600 消息会话（无达标会话 exit 3）。
 *
 * 预期 stdout 标记（逐字）：ALLOC_DROP_PASS；exit 0/1/3（3 = 拒绝弃测，--timeout 到期
 * 只弃测不杀任何进程）。
 */
import path from 'node:path'
import {
  connectRuntime,
  connectRendererCdp,
  ensureGuiOnSession,
  ensureGuiOnSessionViaLabel,
  evaluatePage,
  parseFlags,
  resolveDevInstance,
  selfTimeByLabel,
  startAckPump,
  startProfiler,
  stopProfiler,
  waitForSessionComplete,
  windowStats,
 refreshSessionListViaBump } from './lib/harness.mjs'

function usage () {
  console.log(`用法：node scripts/perf-probes/chat-stream-alloc-profile.mjs --repo <worktree根> [选项]

必选：
  --repo <dir>            worktree 根
选项：
  --messages <n>          目标会话最小消息数（缺省 600）
  --window-ms <ms>        流式采样窗长（缺省 20000；窗 = 提交时刻起）
  --top <n>               self-time 排名检查深度（缺省 15）
  --max-kb-per-frame <n>  每帧堆分配阈值 KB（缺省 128）
  --sid <id>              目标 session（缺省自动选取消息数达标会话）
  --data-dir / --cdp-port 显式覆盖实例参数
  --timeout <ms>          总等待预算（缺省 240000 = acceptance T11 超时；到期只弃测 exit 3）
  --help                  本说明

预期标记：ALLOC_DROP_PASS；exit 0=PASS 1=FAIL 3=拒绝弃测`)
}

function reject (reason) {
  console.error(`[probe] 拒绝采集（exit 3）：${reason}`)
  process.exit(3)
}

// 历史 Turn mutation 计数（T7 同款注入源，口径注释见彼处；同款三轮修复：只认轮根、
// style 定位噪声过滤、按 still-connected 根排除卸载拆树噪声）
const INSTALL_COUNTER = `(() => {
  const isTurnRoot = (el) => /^turn-\\d+$/.test(String(el.getAttribute('data-testid') || ''))
  const turns = [...document.querySelectorAll('[data-testid]')].filter(isTurnRoot)
  const idxOf = (el) => Number(String(el.getAttribute('data-testid') || '').slice(5))
  let maxIdx = -1
  for (const t of turns) maxIdx = Math.max(maxIdx, idxOf(t))
  const historical = turns.filter((t) => idxOf(t) < maxIdx)
  const w = (window.__probeRenderCount = { records: [], startEls: [] })
  const owningTurn = (node) => {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement
    const t = el && el.closest ? el.closest('[data-testid]') : null
    return t && isTurnRoot(t) ? t.getAttribute('data-testid') : null
  }
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes' && m.attributeName === 'style') continue
      const tid = owningTurn(m.target)
      if (tid !== null) w.records.push({ tid })
    }
  })
  obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
  window.__probeRenderCount.observer = obs
  for (const t of turns) w.startEls.push({ tid: t.getAttribute('data-testid'), el: t })
  const mem = performance.memory
  return {
    historicalCount: historical.length,
    totalTurns: turns.length,
    heapUsed: mem ? Number(mem.usedJSHeapSize) : null,
    hasMemoryApi: !!mem,
  }
})()`

const READ_COUNTER = `(() => {
  const w = window.__probeRenderCount
  if (!w) return null
  w.observer?.disconnect()
  const mem = performance.memory
  const unmountedTids = new Set()
  for (const { tid, el } of w.startEls) {
    const now = document.querySelector(\`[data-testid="\${tid}"]\`)
    if (now !== el && !now) unmountedTids.add(tid)
  }
  const idxOfTid = (tid) => Number(String(tid).slice(5))
  let maxIdx = -1
  for (const { tid } of w.startEls) maxIdx = Math.max(maxIdx, idxOfTid(tid))
  const histMutations = w.records.filter((r) => !unmountedTids.has(r.tid) && idxOfTid(r.tid) < maxIdx).length
  return { histMutations, totalMutations: w.records.length, heapUsed: mem ? Number(mem.usedJSHeapSize) : null }
})()`

/** self-time 热点匹配：只按函数名（dev renderer 函数名经 vite --minify false 保留）。 */
const HOTSPOT_RE = /(truncateToolOutput|rebuildFileLogProjection)/

// ── 阶段 helpers（main 只做编排；各段驱动口径注释随代码搬进对应 helper） ──────────

function parseProbeFlags () {
  const flags = parseFlags()
  if (flags.help || flags.h) { usage(); process.exit(0) }
  const repo = String(flags.repo ?? '')
  if (!repo) { usage(); process.exit(2) }
  const minMessages = Number(flags.messages ?? 600)
  const windowMs = Number(flags['window-ms'] ?? 20_000)
  const topN = Number(flags.top ?? 15)
  const maxKbPerFrame = Number(flags['max-kb-per-frame'] ?? 128)
  const timeoutMs = Number(flags.timeout ?? 240_000)
  const startedAt = Date.now()
  const remaining = () => Math.max(1000, timeoutMs - (Date.now() - startedAt))
  return { flags, repo, minMessages, windowMs, topN, maxKbPerFrame, timeoutMs, startedAt, remaining }
}

function resolveProbeInstance (repo, flags) {
  try { return resolveDevInstance(repo, { dataDir: flags['data-dir'], cdpPort: flags['cdp-port'] }) }
  catch (e) { reject(`实例参数派生失败：${e.message}`) }
}

/** session.list 拉取 + 展平（groups → sessions/items 形态兼容），失败按拒测退出。 */
async function listAllSessions (rt, remaining) {
  let list
  try { list = await rt.call('session.list', {}, remaining()) } catch (e) { reject(`session.list 失败：${e.message}`) }
  const out = []
  for (const g of (list?.groups ?? [])) {
    for (const s of (g?.sessions ?? g?.items ?? [])) out.push(s)
  }
  return out
}

/** 逐个核对消息数，返回首个达标会话（预算耗尽即停；无达标返回 null）。 */
async function pickSessionByMessageCount (rt, sessions, minMessages, startedAt, timeoutMs) {
  for (const s of sessions) {
    if (Date.now() - startedAt > timeoutMs) break
    let cnt = -1
    try {
      const r = await rt.call('session.getMessageCount', { sessionId: s.id }, 15_000)
      cnt = Number(r?.count ?? r?.messageCount ?? r ?? -1)
    } catch { continue }
    if (cnt >= minMessages) return { id: s.id, label: String(s.label ?? s.name ?? '') }
  }
  return null
}

/** 目标 session：--sid 显式指定，缺省自动选取消息数达标会话。 */
async function selectTargetSession (rt, flags, repo, minMessages, remaining, startedAt, timeoutMs) {
  // 先刷新侧栏再选 sid：seed-large-session 磁盘预置的会话未经 runtime 广播不在 session.list，
  // 幂等重跑后旧 seed 会话文件已删——先选 sid 会落到旧会话（count 读不到 → 「无达标会话」弃测）
  await refreshSessionListViaBump(rt, path.resolve(repo), 't11-refresh')
  let sid = flags.sid ? String(flags.sid) : ''
  let label = ''
  if (!sid) {
    const sessions = await listAllSessions(rt, remaining)
    const hit = await pickSessionByMessageCount(rt, sessions, minMessages, startedAt, timeoutMs)
    if (!hit) reject(`无消息数 ≥ ${minMessages} 的会话——前置缺失`)
    sid = hit.id
    label = hit.label
  }
  console.log(`[probe] target session: ${sid}`)
  return { sid, label }
}

/** GUI 在场校验：label 优先，缺失/失败回退 data-session-id 判据；全部失败 → exit 3。 */
async function ensureGuiTarget (cdp, sid, label, remaining) {
  const guiOk = label
    ? await ensureGuiOnSessionViaLabel(cdp, sid, label, { timeoutMs: Math.min(25_000, remaining()) })
    : false
  if (!guiOk) {
    try { await ensureGuiOnSession(cdp, sid) } catch { reject(`GUI 未切到目标 session ${sid}`) }
  }
}

/** 装计数器：历史轮至少 1 个（虚拟列表只挂视口行）；切回 label 早于历史回填——轮询等挂载
 * + 节流向上滚动（T7 同款），预算内未挂载才拒测。同时核对 performance.memory 可用并
 * 返回窗前堆水位（分配速率差分的基点）。 */
async function installRenderCounter (cdp, remaining) {
  const SCROLL_UP = `(() => {
    const sc = document.querySelector('.message-stream')
    if (!sc) return false
    sc.scrollTop = Math.max(0, sc.scrollTop - sc.clientHeight * 0.6)
    return true
  })()`
  let installed = null
  const mountDeadline = Date.now() + Math.min(60_000, remaining())
  let lastScrollAt = 0
  for (;;) {
    installed = await evaluatePage(cdp, INSTALL_COUNTER).catch((e) => reject(`计数器注入失败：${e.message}`))
    if (installed && installed.historicalCount >= 1) break
    if (installed && installed.totalTurns >= 1 && Date.now() - lastScrollAt > 2000) {
      await evaluatePage(cdp, SCROLL_UP).catch(() => {})
      lastScrollAt = Date.now()
      await new Promise((r) => setTimeout(r, 600))
    }
    if (Date.now() > mountDeadline) {
      reject(`消息流未挂载历史轮（mounted=${installed?.totalTurns ?? 0}）——先滚动消息流让历史轮次挂载`)
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  if (!installed.hasMemoryApi) reject('performance.memory 不可用（非 Chromium 渲染进程？）——分配速率测量无效')
  return { installed, heapBefore: installed.heapUsed }
}

/** 三通道同运行采集：CPU profile + 历史 mutation 计数 + 堆水位差分（先订阅再提交——
 * delta_batch 帧只在订阅后到达；订阅后启动 ack 泵：出站合并器按 ack 事实放行 delta 批，
 * 不 ack 则引导位扣留，帧数判据全落空）。窗至少盖到 submit 后 windowMs（对齐 harness
 * captureStreamingProfile 的窗口径）。 */
async function captureStreamingWindow (rt, cdp, sid, windowMs, remaining, timeoutMs) {
  let subReply = null
  try { subReply = await rt.call('session.subscribe', { sessionId: sid }, 30_000) }
  catch { /* 订阅失败仍继续，帧数不足会在下方拒绝 */ }
  const ackPump = startAckPump(rt, sid)
  ackPump.baseline(subReply?.lastSeq)
  const profilerStartWall = await startProfiler(cdp)
  console.log('[probe] profiler started, submitting prompt...')
  const eventsAtStart = rt.events.length
  try {
    await rt.call('delivery.submit', { sessionId: sid, content: '请继续输出一段较长的说明文本', clientUuid: `u-${crypto.randomUUID()}` }, 30_000)
  } catch (e) { reject(`delivery.submit 失败：${e.message}`) }
  const sendWall = Date.now()
  const end = await waitForSessionComplete(rt, sid, remaining())
  if (!end) reject(`流式未在 --timeout=${timeoutMs}ms 内完成——弃测（不杀任何进程）`)
  const windowRemain = sendWall + windowMs - Date.now()
  if (windowRemain > 0) await new Promise((r) => setTimeout(r, windowRemain))
  const profile = await stopProfiler(cdp)
  return { profile, ackPump, eventsAtStart, sendWall, profilerStartWall }
}

/** 读计数器并收场（stop ack 泵、关句柄）；读数缺失/零变更 = 测量无效。 */
async function readCountsAndClose (rt, cdp, ackPump) {
  const counts = await evaluatePage(cdp, READ_COUNTER)
  ackPump.stop()
  cdp.close()
  rt.ws.close()
  if (!counts) reject('计数器读数丢失（页面在窗内被刷新/崩溃）——测量无效')
  if (counts.totalMutations === 0) reject('MutationObserver 窗内零变更——流式未触达渲染层，测量无效')
  return counts
}

/** 窗内 delta_batch 帧数（分配速率分母）；过少 = faux 前置不足，分配速率无意义。 */
function countDeltaFrames (rt, sid, eventsAtStart) {
  const frames = rt.events.slice(eventsAtStart)
    .filter((f) => f.type === 'message.delta_batch' && f.payload?.sessionId === sid).length
  if (frames < 10) reject(`窗内 delta_batch 帧数过少（${frames}）——faux 前置不足，分配速率无意义`)
  return frames
}

/** CPU profile 有效性双门（harness windowStats 同款阈值）；返回窗的相对秒区间供热点归因。 */
function assertProfilerWindow (profile, sendWall, profilerStartWall, windowMs) {
  const relFromS = (sendWall - profilerStartWall) / 1000
  const relToS = relFromS + windowMs / 1000
  const { sampledS, nonIdleRatio } = windowStats(profile, relFromS, relToS)
  if (sampledS < (windowMs / 1000) * 0.5 || nonIdleRatio < 0.02) {
    reject(`测量无效：sampled=${sampledS.toFixed(1)}s nonIdle=${(nonIdleRatio * 100).toFixed(1)}%——窗内无渲染活动或采样不足`)
  }
  return { sampledS, nonIdleRatio, relFromS, relToS }
}

/** ① self-time 排名（全部帧 → 降序取前 N）并打印明细；返回排名内的热点命中。 */
function rankHotspots (profile, relFromS, relToS, topN) {
  const selfAll = [...selfTimeByLabel(profile, relFromS, relToS, /.*/).entries()].sort((a, b) => b[1] - a[1])
  const top = selfAll.slice(0, topN)
  const hotspotHits = top.filter(([l]) => HOTSPOT_RE.test(l))
  console.log('[probe] self-time top:')
  for (const [l, s] of top) console.log(`  ${(s).toFixed(3)}s  ${l}`)
  return hotspotHits
}

/** ② 每帧堆分配速率（performance.memory 差分 / delta_batch 帧数）。 */
function computeAllocRate (counts, heapBefore, frames) {
  const heapDeltaKb = counts.heapUsed !== null && heapBefore !== null
    ? (counts.heapUsed - heapBefore) / 1024
    : null
  const kbPerFrame = heapDeltaKb !== null ? heapDeltaKb / frames : null
  return { heapDeltaKb, kbPerFrame }
}

/** 三断言判定（热点退出 / 分配速率 / 历史零重渲染），全绿返回 true。 */
function judgeAllocResults (hotspotHits, kbPerFrame, heapDeltaKb, frames, maxKbPerFrame, counts) {
  let ok = true
  if (hotspotHits.length === 0) console.log('HOTSPOT_EXITED')
  else { console.log(`HOTSPOT_PRESENT: ${hotspotHits.map(([l]) => l).join(' | ')}`); ok = false }

  if (kbPerFrame !== null && kbPerFrame <= maxKbPerFrame) {
    console.log(`ALLOC_RATE_OK ${kbPerFrame.toFixed(2)}KB/frame (delta=${heapDeltaKb.toFixed(0)}KB frames=${frames})`)
  } else {
    console.log(`ALLOC_RATE_FAIL ${kbPerFrame === null ? 'heap readback missing' : `${kbPerFrame.toFixed(2)}KB/frame > ${maxKbPerFrame}`} (delta=${heapDeltaKb?.toFixed(0)}KB frames=${frames})`)
    ok = false
  }

  if (counts.histMutations === 0) console.log('HISTORICAL_TURN_RERENDER_0')
  else { console.log(`HISTORICAL_TURN_RERENDER_FAIL historical=${counts.histMutations}`); ok = false }
  return ok
}

async function main () {
  const { flags, repo, minMessages, windowMs, topN, maxKbPerFrame, timeoutMs, startedAt, remaining } = parseProbeFlags()
  const inst = resolveProbeInstance(repo, flags)
  const rt = await connectRuntime(inst.dataDir).catch((e) => reject(`runtime ws 连接失败：${e.message}`))
  const { sid, label } = await selectTargetSession(rt, flags, repo, minMessages, remaining, startedAt, timeoutMs)
  const cdp = await connectRendererCdp(inst.cdpPort).catch((e) => reject(`renderer CDP 连接失败：${e.message}`))
  console.log('[probe] connected runtime + renderer CDP')
  await ensureGuiTarget(cdp, sid, label, remaining)
  const { heapBefore } = await installRenderCounter(cdp, remaining)

  const capture = await captureStreamingWindow(rt, cdp, sid, windowMs, remaining, timeoutMs)
  const counts = await readCountsAndClose(rt, cdp, capture.ackPump)
  const frames = countDeltaFrames(rt, sid, capture.eventsAtStart)
  const { sampledS, nonIdleRatio, relFromS, relToS } = assertProfilerWindow(capture.profile, capture.sendWall, capture.profilerStartWall, windowMs)
  const hotspotHits = rankHotspots(capture.profile, relFromS, relToS, topN)
  const { heapDeltaKb, kbPerFrame } = computeAllocRate(counts, heapBefore, frames)
  const ok = judgeAllocResults(hotspotHits, kbPerFrame, heapDeltaKb, frames, maxKbPerFrame, counts)

  if (!ok) process.exit(1)
  console.log(`ALLOC_DROP_PASS frames=${frames} sampled=${sampledS.toFixed(1)}s nonIdle=${(nonIdleRatio * 100).toFixed(1)}% elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  // 显式退出：harness 的 CDP/runtime 句柄有未 unref 的定时器，事件循环排空要等它们到期
  // （2026-12-14 实测 wall 240s vs elapsed 11s——探针输出已全部同步 flush）
  process.exit(0)
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
