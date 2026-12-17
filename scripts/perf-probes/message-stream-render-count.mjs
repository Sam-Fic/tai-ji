#!/usr/bin/env node
/**
 * T7 真机探针：MessageStream 渲染链端到端引用短路（frontend-incremental-impl 验收 T7，
 * trunk 真机主干：H1–H5 + TurnRenderCache + streamViewItems + virtua ListItem）。
 *
 * 场景：≥600 消息会话流式 100 帧期间，历史 <Turn> 零 re-render（HISTORICAL_TURN_RERENDER_0），
 * pinnedIndexes 引用稳定（PINNED_INDEXES_STABLE，DOM 结构旁证口径）。
 *
 * 驱动口径（本探针不启实例——实例生命周期由调用方管理，verify-taiji / dev-instance.mjs
 * 装配 faux LLM；探针只连接已运行实例）：
 *   - --repo 定位仓库 → dev-instance.mjs --print 派生 dataDir / CDP 端口（禁硬编码端口）；
 *   - 目标 session：--sid 显式指定，缺省取消息数 ≥ --messages 的既有会话（session.list +
 *     session.getMessageCount 逐个核对；无达标会话 = 前置缺失 exit 3——600 消息会话由调用方
 *     用 seed-faux 大 fixture 或既有会话预备）；
 *   - 流式帧 = runtime ws message.delta_batch 帧计数（faux TPS / 响应脚本长度决定帧数，
 *     不足 --frames = 测量无效 exit 3）；
 *   - re-render 计数 = DOM mutation 计数（renderer Turn 节点自带 data-testid="turn-<idx>"，
 *     MutationObserver 监听历史轮元素内的 childList/attributes/characterData 变更）；
 *   - skill notice = --skill-notice 旗标声明「本轮流式应含一条 skill notice 流」，探针在窗内
 *     观察 runtime session.skillNotice 帧（runtime 侧 skill-injector 按提示词装配触发）；
 *     旗标在而窗内零 notice 帧 = 前置缺失 exit 3，不判 PASS。
 *
 * pinned DOM 旁证口径：virtua 虚拟化会合法卸载滚出视口的历史行（无替代节点 = 合法），
 * 恒等性判据 = 「窗开始时挂载的 turn 节点，窗结束时若仍在 DOM（含 keepMounted 行），
 * 必须是同一元素对象；同 testid 换新对象 = remount = pinned 引用失稳」。
 *
 * 预期 stdout 标记（逐字）：HISTORICAL_TURN_RERENDER_0 + PINNED_INDEXES_STABLE；exit 0/1/3
 * （3 = 拒绝弃测；超时只弃测不杀任何进程——超时预算来自调用方 --timeout / acceptance 表）。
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
  startAckPump,
  waitForSessionComplete, refreshSessionListViaBump } from './lib/harness.mjs'

function usage () {
  console.log(`用法：node scripts/perf-probes/message-stream-render-count.mjs --repo <worktree根> [选项]

必选：
  --repo <dir>            worktree 根（定位 dev-instance.mjs 派生实例参数）
选项：
  --messages <n>          目标会话最小消息数（缺省 600；低于即前置缺失 exit 3）
  --frames <n>            流式窗内最小 delta_batch 帧数（缺省 100；不足即测量无效 exit 3）
  --skill-notice          声明本轮流式应含 skill notice（窗内零 session.skillNotice 帧 → exit 3）
  --sid <id>              目标 session id（缺省自动选取消息数达标会话）
  --data-dir / --cdp-port 显式覆盖实例参数（隔离实例场景）
  --timeout <ms>          总等待预算（缺省 180000 = acceptance T7 超时；到期只弃测 exit 3）
  --help                  本说明

预期标记：HISTORICAL_TURN_RERENDER_0 / PINNED_INDEXES_STABLE；exit 0=PASS 1=FAIL 3=拒绝弃测`)
}

function reject (reason) {
  console.error(`[probe] 拒绝采集（exit 3）：${reason}`)
  process.exit(3)
}

// ── 页面侧注入源：历史轮 mutation 计数 + turn 节点身份快照 ─────────────────────
// 数据事实源 = data-testid="turn-<idx>"（packages/ui/src/features/chat/Turn.vue）。
// 只认轮根节点：Turn.vue 内部子块 testid（turn-meta-tokens / turn-actions-anchor 等）同样以
// turn- 开头，^turn- 前缀查询会把它们当轮根卷进快照；子块的 idxOf 解析为 NaN→0 反而全部落进
// historical（2026-12-13 T7 实测 97 条伪历史 mutation / 伪 remount 的根因）。
// 历史轮 = 窗开始时已挂载、下标 < 最大已挂载下标（当前流式轮）的 turn 根节点。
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
      // 虚拟化定位噪声过滤：virtua 滚动窗口随流式自动滚动推移，行包装层的 style transform
      // 逐帧更新——这是虚拟化定位（合法），不是历史轮内容重渲染。attributes 维度忽略 style。
      if (m.type === 'attributes' && m.attributeName === 'style') continue
      // 同族：turn 根 class 的 turn-offscreen 翻转（IntersectionObserver isIntersecting 随流式
      // 自动滚动变化——useTurnViewport 唯一状态源），是视口相交性驱动的一次性 class 变更，
      // 不是流式帧触发的重渲染。只豁免差集恰为 turn-offscreen 的变更，其它 class 变更照记
      // （2026-12-14 实测 turn-19:attributes:class 为唯一噪声源）。
      if (m.type === 'attributes' && m.attributeName === 'class' && typeof m.oldValue === 'string') {
        const before = new Set(m.oldValue.split(/\s+/).filter(Boolean))
        const after = new Set(String(m.target.getAttribute?.('class') || '').split(/\s+/).filter(Boolean))
        let only = true
        for (const c of after) if (!before.has(c) && c !== 'turn-offscreen') only = false
        for (const c of before) if (!after.has(c) && c !== 'turn-offscreen') only = false
        if (only) continue
      w.classSamples = w.classSamples || []; if (w.classSamples.length < 6) w.classSamples.push((m.target.getAttribute?.('data-testid') || '?') + ' | ' + (m.oldValue || '') + ' => ' + String(m.target.getAttribute?.('class') || ''))
      }
      const tid = owningTurn(m.target)
      if (tid !== null) w.records.push({ tid, type: m.type, attr: m.attributeName ?? null })
    }
  })
  obs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true })
  for (const t of turns) w.startEls.push({ tid: t.getAttribute('data-testid'), el: t })
  // 流式窗起点 = 首个 delta 帧到达（探针在收到首帧时调用）：提交后首帧前的 DOM 变更
  // （user turn 挂载、原末位 turn 因 isLastTurn 翻转而更新 class——stream-view-items 的
  // 标量显式比对设计上就该重建它）不属于「流式帧期间的历史重渲染」，不计数。
  w.streamStarted = false
  w.markStreamStart = () => { w.records.length = 0; w.streamStarted = true }
  return { totalTurns: turns.length, historicalCount: historical.length, maxIdx }
})()`

const READ_COUNTER = `(() => {
  const w = window.__probeRenderCount
  if (!w) return null
  const remounts = []
  const missing = []
  const unmountedTids = new Set()
  for (const { tid, el } of w.startEls) {
    const now = document.querySelector(\`[data-testid="\${tid}"]\`)
    if (now === el) continue
    if (now) remounts.push(tid)
    else { missing.push(tid); unmountedTids.add(tid) }
  }
  // 仍挂载的历史轮才参与重渲染计数：滚出视口被虚拟化卸载的历史轮（missing 集合），其
  // 卸载拆树过程的 childList/characterData 记录也挂在自己名下——那是卸载噪声不是流式
  // 触碰的重渲染（2026-12-13 T7 实测 16 条伪历史 mutation 的根因）。
  const idxOfTid = (tid) => Number(String(tid).slice(5))
  let maxIdx = -1
  for (const { tid } of w.startEls) maxIdx = Math.max(maxIdx, idxOfTid(tid))
  const histRecords = w.records.filter(
    (r) => !unmountedTids.has(r.tid) && idxOfTid(r.tid) < maxIdx,
  )
  const histMutations = histRecords.length
  return { classSamples: w.classSamples || [], histMutations, histSamples: histRecords.slice(0, 5).map((r) => r.tid + ':' + r.type + (r.attr ? ':' + r.attr : '')), totalMutations: w.records.length, remounts, missing, tracked: w.startEls.length }
})()`

const STOP_COUNTER = `(() => { window.__probeRenderCount?.observer?.disconnect(); return true })()`

// ── 阶段 helpers（main 只做编排；各段驱动口径注释随代码搬进对应 helper） ──────────

function parseProbeFlags () {
  const flags = parseFlags()
  if (flags.help || flags.h) { usage(); process.exit(0) }
  const repo = String(flags.repo ?? '')
  if (!repo) { usage(); process.exit(2) }
  const minMessages = Number(flags.messages ?? 600)
  const minFrames = Number(flags.frames ?? 100)
  const wantSkillNotice = flags['skill-notice'] === true
  const timeoutMs = Number(flags.timeout ?? 180_000)
  const startedAt = Date.now()
  const remaining = () => Math.max(1000, timeoutMs - (Date.now() - startedAt))
  return { flags, repo, minMessages, minFrames, wantSkillNotice, timeoutMs, startedAt, remaining }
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
  await refreshSessionListViaBump(rt, path.resolve(repo), 't7-refresh')
  let sid = flags.sid ? String(flags.sid) : ''
  let label = ''
  if (!sid) {
    const sessions = await listAllSessions(rt, remaining)
    if (sessions.length === 0) reject('session.list 回包无会话条目（groups 形态漂移或实例空）——拒测')
    const hit = await pickSessionByMessageCount(rt, sessions, minMessages, startedAt, timeoutMs)
    if (!hit) reject(`无消息数 ≥ ${minMessages} 的会话——前置缺失：调用方先用 seed-faux 大 fixture / 既有会话预备`)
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

/** 装计数器：历史轮至少 1 个（虚拟列表只挂视口行——全部行都卸载时测不到历史轮）。
 * 切换 label 生效（乐观标题）早于历史回填渲染：此处轮询等 turn 节点挂载（DOM 事实），
 * 预算内未挂载才拒测（历史拉取失败 / 空会话属前置缺失）。
 * 首次挂载后视口常只含末轮（虚拟化只留视口行）：向上滚动一屏让历史轮次挂载再计数。 */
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
    // 历史回填完成前视口只有末轮：节流重复向上滚动（每次回填完成滚动位会重置到底部，
    // 单次滚动会被后续回填复位覆盖——直到 historical ≥ 1 为止）。
    if (installed && installed.totalTurns >= 1 && Date.now() - lastScrollAt > 2000) {
      await evaluatePage(cdp, SCROLL_UP).catch(() => {})
      lastScrollAt = Date.now()
      // virtua 挂载新滚入行是异步的：等一个挂载拍再重装计数器
      await new Promise((r) => setTimeout(r, 600))
    }
    if (Date.now() > mountDeadline) {
      reject(`消息流未挂载历史轮（mounted=${installed?.totalTurns ?? 0}）——先滚动消息流让历史轮次挂载，或核对会话确有历史消息`)
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return installed
}

/** 流式窗：订阅（delta 帧只在订阅后到达）→ 提交 prompt（faux LLM 出帧）→ 等 message.complete。
 * 订阅后启动 ack 泵：出站合并器按 ack 事实放行 delta 批（引导位），不 ack 则窗内零 delta 帧。
 * 首个 delta_batch 帧到达即标流式窗起点（页面侧清掉首帧前的记录）。 */
async function runStreamingWindow (rt, cdp, sid, wantSkillNotice, remaining, timeoutMs) {
  let subReply = null
  try { subReply = await rt.call('session.subscribe', { sessionId: sid }, 30_000) }
  catch { /* 订阅失败仍继续，帧数不足会在下方拒绝 */ }
  const ackPump = startAckPump(rt, sid)
  ackPump.baseline(subReply?.lastSeq)
  const eventsAtStart = rt.events.length
  let streamMarked = false
  const markTimer = setInterval(() => {
    if (streamMarked) return
    if (rt.events.slice(eventsAtStart).some((f) => f.type === 'message.delta_batch' && f.payload?.sessionId === sid)) {
      streamMarked = true
      evaluatePage(cdp, 'window.__probeRenderCount?.markStreamStart?.(); true').catch(() => {})
    }
  }, 50)
  const clientUuid = `u-${crypto.randomUUID()}`
  // --skill-notice：runtime 注入器只对失效/残缺标记产 notice（有效标记静默展开）——
  // 故注入一个不存在的 skill name（skill_missing 路径，确定性不依赖磁盘 skill 状态）。
  const promptText = wantSkillNotice
    ? '请继续输出一段较长的说明文本\n<taiji-skill name="probe-nonexistent-skill"/>'
    : '请继续输出一段较长的说明文本'
  try { await rt.call('delivery.submit', { sessionId: sid, content: promptText, clientUuid }, 30_000) }
  catch (e) { reject(`delivery.submit 失败：${e.message}`) }
  const end = await waitForSessionComplete(rt, sid, remaining())
  if (!end) reject(`流式未在 --timeout=${timeoutMs}ms 内完成——弃测（不杀任何进程）`)
  clearInterval(markTimer)
  if (!streamMarked) reject('窗内零 delta_batch 帧——流式窗起点未建立')
  return { ackPump, eventsAtStart }
}

/** 窗内帧数与 skill notice 帧核对（只认提交后到达的帧）；帧数不足 / notice 缺失 = 测量无效。 */
function assertWindowFrames (rt, sid, eventsAtStart, minFrames, wantSkillNotice) {
  const windowFrames = rt.events.slice(eventsAtStart)
    .filter((f) => f.type === 'message.delta_batch' && f.payload?.sessionId === sid)
  const noticeFrames = rt.events.slice(eventsAtStart)
    .filter((f) => f.type === 'session.skillNotice' && f.payload?.sessionId === sid)
  if (windowFrames.length < minFrames) {
    reject(`窗内 delta_batch 帧数不足：${windowFrames.length} < ${minFrames}——faux TPS / 响应脚本长度不足，测量无效`)
  }
  if (wantSkillNotice && noticeFrames.length === 0) {
    reject('--skill-notice 已声明但窗内零 session.skillNotice 帧——skill 注入前置未装配，拒测')
  }
  return { windowFrames, noticeFrames }
}

/** 读计数器并收场（STOP_COUNTER 断开 observer、stop ack 泵、关句柄）；读数缺失/零变更 = 测量无效。 */
async function readCountsAndClose (rt, cdp, ackPump, windowFrames, noticeFrames) {
  const counts = await evaluatePage(cdp, READ_COUNTER)
  await evaluatePage(cdp, STOP_COUNTER).catch(() => {})
  ackPump.stop()
  cdp.close()
  rt.ws.close()
  if (!counts) reject('计数器读数丢失（页面在窗内被刷新/崩溃）——测量无效')
  if (counts.totalMutations === 0) reject(`MutationObserver 窗内零变更——流式未触达渲染层，测量无效（帧=${windowFrames.length}）`)
  console.log(`[probe] mutations total=${counts.totalMutations} historical=${counts.histMutations} trackedTurns=${counts.tracked} remounts=${counts.remounts.length} legitUnmounts=${counts.missing.length}`)
  console.log(`[probe] frames=${windowFrames.length} skillNotice=${noticeFrames.length}`)
  return counts
}

/** 双断言判定：历史轮零重渲染 + pinned DOM 引用稳定，全绿返回 true。 */
function judgeRenderResults (counts) {
  let ok = true
  if (counts.histMutations === 0) console.log('HISTORICAL_TURN_RERENDER_0')
  else { console.log(`HISTORICAL_TURN_RERENDER_FAIL historical=${counts.histMutations} samples=${JSON.stringify(counts.histSamples ?? [])} missing=${counts.missing.length} classes=${JSON.stringify(counts.classSamples ?? [])}`); ok = false }
  if (counts.remounts.length === 0) console.log('PINNED_INDEXES_STABLE')
  else { console.log(`PINNED_INDEXES_UNSTABLE remounts=${counts.remounts.join(',')}`); ok = false }
  return ok
}

async function main () {
  const { flags, repo, minMessages, minFrames, wantSkillNotice, timeoutMs, startedAt, remaining } = parseProbeFlags()
  const inst = resolveProbeInstance(repo, flags)
  // 目标 session：显式 sid 或按消息数自动选取
  const rt = await connectRuntime(inst.dataDir).catch((e) => reject(`runtime ws 连接失败：${e.message}`))
  const { sid, label } = await selectTargetSession(rt, flags, repo, minMessages, remaining, startedAt, timeoutMs)
  const cdp = await connectRendererCdp(inst.cdpPort).catch((e) => reject(`renderer CDP 连接失败：${e.message}`))
  console.log('[probe] connected runtime + renderer CDP')
  await ensureGuiTarget(cdp, sid, label, remaining)
  const installed = await installRenderCounter(cdp, remaining)
  console.log(`[probe] counter installed: turns=${installed.totalTurns} historical=${installed.historicalCount}`)

  const { ackPump, eventsAtStart } = await runStreamingWindow(rt, cdp, sid, wantSkillNotice, remaining, timeoutMs)
  const { windowFrames, noticeFrames } = assertWindowFrames(rt, sid, eventsAtStart, minFrames, wantSkillNotice)
  const counts = await readCountsAndClose(rt, cdp, ackPump, windowFrames, noticeFrames)
  const ok = judgeRenderResults(counts)

  if (!ok) process.exit(1)
  console.log(`RESULT message-stream-render-count PASS frames=${windowFrames.length} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  // 显式退出：同 chat-stream-alloc-profile（wall 180s vs elapsed 40s）
  process.exit(0)
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
