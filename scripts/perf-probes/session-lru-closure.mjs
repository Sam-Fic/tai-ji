#!/usr/bin/env node
/**
 * T8 真机探针：主会话 LRU 闭环双向验证（frontend-incremental-impl 验收 T8，覆盖 G4/G5/F9）。
 *
 * 场景链（全链一轮，驱动口径见各段注释）：
 *   ① 冷会话不建分区：runtime ws session.create 建 --cold-sessions（20）个会话（GUI 从未
 *      打开），renderer chat store 中无任何冷会话分区 → PARTITION_COLD_LE_1（判定口径 =
 *      冷会话 sid ∩ 分区键为空；绝对 partitionCount 随实例残留分区浮动，只作附带读数）；
 *   ② streaming 豁免：目标会话流式期间（isGenerating 真值观察）GUI 切换 --switch（12）个
 *      空闲会话，目标分区不被逐 → STREAMING_EXEMPT；
 *   ③ 阈值驱逐：切换后「可驱逐分区 ≤ LRU_MAX_SESSIONS(8)」→ MAIN_PARTITION_BUDGET_OK
 *      （mainPartitionCount 含 streaming 豁免常驻 1 个——豁免是设计内行为、本身即本 case
 *      的正向断言，故预算判定 = mainPartitionCount − 豁免常驻数(1) ≤ 8；
 *      2026-12-13 裁决修订，原 MAIN_PARTITION_LE_8 期望没算豁免占用槽位），
 *      且 runtime 日志出现 [bus-observe] unsubscribe 行（切换驱动 delta 通道退订）→
 *      UNSUBSCRIBE_OBSERVED；
 *   ④ 驱逐簿记：簿记会话（created[0]，GUI 访问 + composer 真实提交布簿）被驱逐后
 *      entryStates 清理（triggerSessionEvictions 回调证据 → EVICTION_CALLBACKS_RAN）而
 *      inflightCounts / submitSeqs 保留（steer-bubble D4 刻意保留语义 →
 *      EVICTION_BOOKKEEPING_KEPT）。
 *
 * 诊断口口径：renderer 无 window 诊断口——探针经 CDP evaluate 走 pinia 读取路径
 * （document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('chat')，
 * store 实例单例即生产实例），调用 getDiagnosticsCounts() / getInflight() / testInternals
 * 逃生舱读数；探针只注入临时代码，不改任何生产文件。
 *
 * 前置（调用方管理实例生命周期）：faux 装配实例（composer 真实提交 + 流式都需模型出帧，
 * 无可用模型 → 布簿/流式观察不到 → exit 3）；实例为冷启态（除活跃会话外无既有分区）。
 *
 * 预期 stdout 标记（逐字）：PARTITION_COLD_LE_1 + MAIN_PARTITION_BUDGET_OK + UNSUBSCRIBE_OBSERVED
 * + STREAMING_EXEMPT（另附 EVICTION_CALLBACKS_RAN / EVICTION_BOOKKEEPING_KEPT）；exit 0/1/3
 * （3 = 拒绝弃测；--timeout 到期只弃测，不杀任何进程）。
 */
import path from 'node:path'
import {
  connectRuntime,
  connectRendererCdp,
  countLogLines,
  ensureGuiOnSessionViaLabel,
  evaluatePage,
  parseFlags,
  resolveDevInstance,
  sleep,
  waitForSessionComplete, waitInstanceQuiet } from './lib/harness.mjs'

const LRU_MAX_SESSIONS = 8 // packages/core/src/domain/chat/lru.ts 声明值（D6）

function usage () {
  console.log(`用法：node scripts/perf-probes/session-lru-closure.mjs --repo <worktree根> [选项]

必选：
  --repo <dir>            worktree 根
选项：
  --cold-sessions <n>     经 runtime RPC 建立的冷会话数（缺省 20）
  --switch <n>            GUI 依次切换的空闲会话数（缺省 12，取自冷会话前 n 个）
  --sid <id>              streaming 豁免目标 session（缺省取当前活跃会话）
  --data-dir / --cdp-port 显式覆盖实例参数
  --timeout <ms>          总等待预算（缺省 240000 = acceptance T8 超时；到期只弃测 exit 3）
  --help                  本说明

预期标记：PARTITION_COLD_LE_1 / MAIN_PARTITION_BUDGET_OK / UNSUBSCRIBE_OBSERVED / STREAMING_EXEMPT;
exit 0=PASS 1=FAIL 3=拒绝弃测`)
}

function reject (reason) {
  console.error(`[probe] 拒绝采集（exit 3）：${reason}`)
  process.exit(3)
}

// ── 页面侧注入源 ──────────────────────────────────────────────────────────────
// pinia chat store 抓取（单例）；读数函数挂 window.__probeReads，调用点按需求值。
const GRAB_CHAT_STORE = `(() => {
  const app = document.querySelector('#app')?.__vue_app__
  const pinia = app?.config?.globalProperties?.$pinia
  const chat = pinia?._s?.get('chat')
  if (!chat) return null
  window.__probeChat = chat
  window.__probeReads = {
    snapshot: () => {
      const counts = typeof chat.getDiagnosticsCounts === 'function' ? chat.getDiagnosticsCounts() : null
      return {
        partitionCount: chat.messages.size,
        keys: [...chat.messages.keys()],
        mainPartitionCount: counts ? counts.mainPartitionCount : null,
        virtualPartitionCount: counts ? counts.virtualPartitionCount : null,
        entryStateCount: counts ? counts.entryStateCount : null,
        isGeneratingTarget: typeof chat.isGenerating === 'function' ? !!chat.isGenerating(window.__probeSid) : null,
      }
    },
    // 簿记读数每次现读（entryStates/submitSeqs 走不可变替换，捕获引用会陈旧）
    bookkeeping: (sid) => {
      const esRaw = chat.testInternals?._entryStatesForTest
      const es = esRaw instanceof Map ? esRaw : (esRaw?.value instanceof Map ? esRaw.value : null)
      const ssRaw = chat.submitSeqs
      const ss = ssRaw instanceof Map ? ssRaw : (ssRaw?.value instanceof Map ? ssRaw.value : null)
      return {
        hasEntryState: es ? es.has(sid) : null,
        inflight: typeof chat.getInflight === 'function' ? chat.getInflight(sid) : null,
        submitSeq: ss ? (ss.get(sid) ?? 0) : null,
      }
    },
  }
  return { hasDiagnostics: typeof chat.getDiagnosticsCounts === 'function', partitionCount: chat.messages.size }
})()`

/** composer 真实提交（render-sampling 管道同款锚点：contenteditable + 发送按钮探测）。 */
const GUI_SUBMIT = `(async () => {
  const input = document.querySelector('.composer-input[contenteditable="true"]')
  if (!input) return { ok: false, reason: 'composer not found' }
  input.focus()
  document.execCommand('insertText', false, 'lru bookkeeping probe')
  const btn = [...document.querySelectorAll('button')].find((b) => !b.disabled && ((b.getAttribute('aria-label') || '').includes('发送') || (b.getAttribute('aria-label') || '').toLowerCase().includes('send') || b.getAttribute('data-testid') === 'send-button'))
  if (btn) { btn.click(); return { ok: true, via: 'button' } }
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  return { ok: true, via: 'enter' }
})()`

async function readSnapshot (cdp) {
  return evaluatePage(cdp, 'window.__probeReads.snapshot()')
}

async function readBookkeeping (cdp, sid) {
  return evaluatePage(cdp, `window.__probeReads.bookkeeping(${JSON.stringify(sid)})`)
}

/** 侧栏点击切换（DOM 事实判据；点击锚 = 行 data-session-id，label 只作回退）。
 *
 *  [HISTORICAL] 原实现只按 aria-label.includes(label) 找行——冷会话 label 是
 *  `lru-cold-<ts>-<i>` 形态，`-1` 是 `-19` 的子串，DOM 首个匹配命中 -19 → 点击后激活
 *  sid 与期望不符 → 确认循环耗到 deadline 并吞掉整段切换预算（2026-12-13 复跑实测：
 *  压力段零订阅、mainPartitionCount=3）。会话行现在带 data-session-id，按 sid 精确
 *  匹配是唯一稳定锚点；label 相等匹配仅作旧形态回退，禁用 includes 子串匹配。
 *
 *  找行进重试循环：冷建 N 会话后侧栏批量渲染有秒级尾延迟（2026-12-13 实测：建完即切
 *  首次扫描行未挂载，秒后同行可寻——点击与确认各自轮询到 deadline，不靠固定 sleep）。 */
async function guiSwitchToSession (cdp, sid, label, deadline) {
  const expr = `(() => {
    const anchors = [...document.querySelectorAll('[data-testid="default-project-anchor"], [data-testid^="project-anchor-"]')]
    for (const a of anchors) if (a.getAttribute('aria-expanded') === 'false') a.click()
    const rows = [...document.querySelectorAll('.session-item')]
    const bySid = rows.find((r) => r.getAttribute('data-session-id') === ${JSON.stringify(sid)})
    const byLabel = rows.find((r) => (r.getAttribute('aria-label') || '') === ${JSON.stringify(label)})
    const hit = bySid ?? byLabel ?? null
    if (hit) { hit.click(); return true }
    return false
  })()`
  let clicked = false
  while (Date.now() < deadline) {
    clicked = await evaluatePage(cdp, expr).catch(() => false)
    if (clicked) break
    await sleep(300)
  }
  if (!clicked) return false
  while (Date.now() < deadline) {
    // 激活判据按 sid（label 会被 rename 类扩展改写，sid 恒稳）；label 相等作回退。
    const state = await evaluatePage(cdp, `(() => ({
      sid: document.querySelector('.session-item.text-neutral-fg[data-session-id]')?.getAttribute('data-session-id') ?? '',
      label: (document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim(),
    }))()`).catch(() => null)
    if (state && (state.sid === sid || (label && state.label === label))) return true
    await sleep(300)
  }
  return false
}

// ── 阶段 helpers（main 只做编排；各段驱动口径注释随代码搬进对应 helper） ──────────

function parseProbeFlags () {
  const flags = parseFlags()
  if (flags.help || flags.h) { usage(); process.exit(0) }
  const repo = String(flags.repo ?? '')
  if (!repo) { usage(); process.exit(2) }
  const coldCount = Number(flags['cold-sessions'] ?? 20)
  const switchCount = Number(flags.switch ?? 12)
  const timeoutMs = Number(flags.timeout ?? 240_000)
  const startedAt = Date.now()
  const remaining = () => Math.max(1000, timeoutMs - (Date.now() - startedAt))
  return { flags, repo, coldCount, switchCount, startedAt, remaining }
}

function resolveProbeInstance (repo, flags) {
  try { return resolveDevInstance(repo, { dataDir: flags['data-dir'], cdpPort: flags['cdp-port'] }) }
  catch (e) { reject(`实例参数派生失败：${e.message}`) }
}

async function grabChatStore (cdp) {
  // 诊断口注入；失败 = 桌面壳未挂 #app 或 store id 漂移，拒测。
  const grabbed = await evaluatePage(cdp, GRAB_CHAT_STORE)
  if (!grabbed || !grabbed.hasDiagnostics) {
    reject(`pinia chat store 注入失败（${JSON.stringify(grabbed)}）——桌面壳未挂 #app 或 store id 漂移，拒测`)
  }
  return grabbed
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

/** 按 GUI 面板活跃 label 反查 sid（串行跑时 GUI 停留会话即目标；无活跃会话返回 null）。 */
async function findSessionByActiveLabel (rt, cdp, remaining) {
  const activeLabel = await evaluatePage(cdp, `(document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()`)
  for (const s of await listAllSessions(rt, remaining)) {
    const l = String(s?.label ?? s?.name ?? '')
    if (l && l === activeLabel) return { sid: s.id, label: l }
  }
  return null
}

/** 无活跃会话时自建目标会话并等待落稳（不依赖「GUI 停在某个有历史会话上」的隐式前置）。 */
async function createTargetSession (rt, repo) {
  const ts = Date.now().toString(36)
  let sid = ''
  let label = ''
  try {
    const r = await rt.call('session.create', { cwd: path.resolve(repo), label: `lru-target-${ts}`, clientUuid: `probe-lru-target-${ts}` }, 60_000)
    const sx = r?.session ?? r
    sid = String(sx?.id ?? r?.sessionId ?? '')
    label = String(sx?.label ?? `lru-target-${ts}`)
  } catch (e) { reject(`目标会话自建失败：${e.message}`) }
  if (!sid) reject('目标会话自建未返回 id')
  await sleep(800)
  return { sid, label }
}

/** 从 session.list 按 sid 反查真实 label（panel 现值可能是占位/残留，不作期望值）。 */
async function findSessionLabelById (rt, sid, remaining) {
  for (const s of await listAllSessions(rt, remaining)) {
    if (s?.id === sid) return String(s?.label ?? s?.name ?? '')
  }
  return ''
}

/** 目标（streaming 豁免）session 定位：活跃 label → 自建 → label 反查 → GUI 在场。 */
async function resolveTargetSession (rt, cdp, flags, repo, remaining) {
  let sid = flags.sid ? String(flags.sid) : ''
  let label = ''
  let selfCreatedTarget = false
  if (!sid) {
    const found = await findSessionByActiveLabel(rt, cdp, remaining)
    if (found) { sid = found.sid; label = found.label }
    // 无活跃会话（串行跑时 GUI 停在已删除会话上 / 占位态）→ 自建目标会话并切过去，
    // 不依赖「GUI 当前停在某个有历史的会话上」的隐式前置（finish 终裁实测，2026-12-14）
    if (!sid) {
      const created = await createTargetSession(rt, repo)
      sid = created.sid
      label = created.label
      selfCreatedTarget = true
    }
  }
  // --sid 显式指定时 label 仍为空（或落在新建任务占位）：从 session.list 反查真实 label，
  // 否则后续「切回目标」按占位文案找行恒失膑（占位不是任何会话行）。
  if (!label || label === '新建任务') {
    label = await findSessionLabelById(rt, sid, remaining)
    if (!label) reject(`--sid ${sid} 不在 session.list 中——前置缺失`)
  }
  await evaluatePage(cdp, `window.__probeSid = ${JSON.stringify(sid)}; true`)
  if (!label) {
    label = (await evaluatePage(cdp, `(document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()`)) ?? ''
  }
  if (!(await ensureGuiOnSessionViaLabel(cdp, sid, label, { timeoutMs: Math.min(25_000, remaining()) }))) {
    reject(`GUI 未在目标 session ${sid}（label="${label}"）`)
  }
  return { sid, label, selfCreatedTarget }
}

/** ① 冷会话：runtime RPC 建 N 个（GUI 从未打开），返回建成的会话与建后分区快照。 */
async function seedColdSessions (rt, cdp, repo, coldCount) {
  //  测量口径 = 冷会话 sid 是否出现在分区表（真断言）；绝对 partitionCount 是代理指标，
  //  残留分区（上一次探针的目标会话驻留）会把代理指标抬到 2 而冷建实际零建分区
  //  （2026-12-13 复跑实测：baseline=1 来自上一轮目标，coldSnap=2 → 旧断言假阴）。
  const preColdKeys = new Set((await readSnapshot(cdp))?.keys ?? [])
  const created = []
  const ts = Date.now().toString(36)
  const repoRoot = path.resolve(repo)
  // 冷会话数下限 = 残留分区数 + 上限 + 2（压力段切换目标要够，见 effectiveSwitch）
  for (let i = 0; i < Math.max(coldCount, preColdKeys.size + LRU_MAX_SESSIONS + 2); i++) {
    try {
      const r = await rt.call('session.create', {
        cwd: repoRoot,
        label: `lru-cold-${ts}-${i}`,
        clientUuid: `probe-lru-${ts}-${i}`,
      }, 60_000)
      const s = r?.session ?? r
      const sidI = s?.id ?? r?.sessionId
      if (sidI) created.push({ id: sidI, label: String(s?.label ?? `lru-cold-${ts}-${i}`) })
    } catch (e) {
      reject(`session.create #${i} 失败（faux/model 装配前置？）：${e.message}`)
    }
  }
  if (created.length < coldCount) reject(`冷会话仅建成 ${created.length}/${coldCount}——前置缺失`)
  await sleep(1000)
  const coldSnap = await readSnapshot(cdp)
  if (!coldSnap) reject('chat store 读数丢失')
  return { created, coldSnap, preColdKeys }
}

/** 簿记会话提交后轮询布簿出现（inflight/submitSeq 任一非零；预算内未出现返回 null）。 */
async function waitForBookkeeping (cdp, sid, remaining) {
  const bookDeadline = Date.now() + Math.min(20_000, remaining())
  while (Date.now() < bookDeadline) {
    const b = await readBookkeeping(cdp, sid)
    if (b && ((b.inflight ?? 0) > 0 || (b.submitSeq ?? 0) > 0)) return b
    await sleep(300)
  }
  return null
}

/** ④ 布簿：GUI 切到 created[0] 并经 composer 真实提交（renderer 提交路径 bump submitSeq /
 *      incrementInflight），随后它作为「已访问 + 持簿记」的驱逐对象参与阈值驱逐。 */
async function seedBookkeepingSession (cdp, created, switchCount, remaining) {
  const bookkeepingSession = created[0]
  if (!switchTargetsOf(created, switchCount).includes(bookkeepingSession)) {
    reject('switch 数量 < 1，簿记会话不参与切换流程——调大 --switch')
  }
  if (!(await guiSwitchToSession(cdp, bookkeepingSession.id, bookkeepingSession.label, Date.now() + Math.min(20_000, remaining())))) {
    reject(`无法切到簿记会话 ${bookkeepingSession.label}——侧栏锚点漂移`)
  }
  const submitOutcome = await evaluatePage(cdp, GUI_SUBMIT)
  if (!submitOutcome?.ok) reject(`composer 提交驱动失败：${submitOutcome?.reason ?? 'unknown'}`)
  const bookBefore = await waitForBookkeeping(cdp, bookkeepingSession.id, remaining)
  if (!bookBefore || ((bookBefore.inflight ?? 0) === 0 && (bookBefore.submitSeq ?? 0) === 0)) {
    reject('簿记会话提交后未观察到 inflight/submitSeq 布簿——实例无可用模型（faux 前置）或提交被拒')
  }
  return { bookkeepingSession, bookBefore }
}

/** ② streaming 豁免窗：切回目标 → 队列预推进 → 提交流式回合 → 轮询 isGenerating。
 *    返回流式提交前的 unsubscribe 日志基线（供 ③ 判定 delta 退订）。 */
async function runStreamingExemptionWindow (rt, cdp, inst, sid, label, remaining) {
  // ② streaming 豁免窗：提交后观察到 isGenerating，即「流式进行中」执行 GUI 切换压力
  //    （流结束后切 = 豁免已解除，测不到本断言——窗必须覆盖压力段，否则测量无效 exit 3）
  //    提交前先切回目标：簿记段已把 GUI 切到簿记会话，目标订阅随切换退订，message_start
  //    不再送达 renderer → turnInFlight 不置位 → isGenerating 恒 false（2026-12-13 实测）。
  //    切回目标让 renderer 重新订阅，提交后 message_start 送达置位，随后再开始切换压力。
  if (!(await guiSwitchToSession(cdp, sid, label, Date.now() + Math.min(20_000, remaining())))) {
    reject(`无法切回目标会话 ${label}——流式订阅前置失败`)
  }
  // 队列预推进：响应脚本 step[0] 是短步（簿记会话的 composer 提交消费它后能在压力段内
  // 收束、豁免解除、被后续切换驱逐），本探针的流式窗需要长步覆盖整个压力段——先在目标
  // 上消耗一条短步（同队列顺序消费，等它完成后），让实测流式提交命中长步。
  try {
    await rt.call('delivery.submit', { sessionId: sid, content: '预热推进', clientUuid: `u-${crypto.randomUUID()}` }, 30_000)
    await waitForSessionComplete(rt, sid, Math.min(60_000, remaining()))
  } catch (e) { reject(`目标队列预推进失败：${e.message}`) }
  const unsubBefore = countLogLines(inst.dataDir, 'runtime', /\[bus-observe\] unsubscribe/)
  try { await rt.call('delivery.submit', { sessionId: sid, content: '请继续输出一段较长的说明文本', clientUuid: `u-${crypto.randomUUID()}` }, 30_000) }
  catch (e) { reject(`delivery.submit 失败：${e.message}`) }
  let streamingSeen = false
  const genDeadline = Date.now() + Math.min(20_000, remaining())
  while (Date.now() < genDeadline) {
    const snap = await readSnapshot(cdp)
    if (snap?.isGeneratingTarget) { streamingSeen = true; break }
    await sleep(200)
  }
  if (!streamingSeen) reject('流式窗未观察到 isGenerating=true——faux 前置缺失，豁免段测量无效')
  return unsubBefore
}

/** ③ GUI 依次切换 N 个空闲会话（流式进行中；空闲 = 只切换不提交）。 */
async function runSwitchPressure (cdp, created, effectiveSwitch, remaining) {
  const switchTargets = switchTargetsOf(created, effectiveSwitch)
  const deadline = Date.now() + remaining()
  let switched = 0
  let generatingDuringPressure = true
  for (const t of switchTargets) {
    if (Date.now() > deadline) break
    // 单目标独立预算：一个目标失败不吞掉其余目标的切换窗（原实现单次失败即耗尽整段预算，
    // 2026-12-13 实测只剩 1 次尝试 → 零驱逐信号）。
    const perTarget = Math.min(deadline, Date.now() + 25_000)
    if (await guiSwitchToSession(cdp, t.id, t.label, perTarget)) {
      switched += 1
      const snap = await readSnapshot(cdp)
      if (snap && snap.isGeneratingTarget === false) generatingDuringPressure = false
    } else {
      console.log(`[probe] 切换 ${t.label} 未在 GUI 生效（继续，按已生效子集判定）`)
    }
  }
  if (switched === 0) reject('零会话切换生效——侧栏行 aria-label 锚点漂移，拒测')
  if (!generatingDuringPressure) {
    reject('切换压力段内流式已提前结束（faux 脚本太短）——豁免窗未覆盖压力段，测量无效')
  }
  // 目标分区驻留断言取「压力段内」事实，随后再等流式收尾
  const duringPressure = await readSnapshot(cdp)
  return { switched, duringPressure }
}

/** 等流式收尾 + 驱逐/退订日志落盘窗，取收尾后的分区快照与 unsubscribe 计数。 */
async function settleAfterPressure (rt, cdp, inst, sid, duringPressure, remaining) {
  await waitForSessionComplete(rt, sid, remaining())
  await sleep(1500) // 驱逐与退订日志落盘窗（事件边沿后的一次读数窗，非判死时钟）
  const afterSnap = (await readSnapshot(cdp)) ?? duringPressure
  const unsubAfter = countLogLines(inst.dataDir, 'runtime', /\[bus-observe\] unsubscribe/)
  return { afterSnap, unsubAfter }
}

/** ① 判定：冷会话 sid ∩ 分区键为空。 */
function judgeColdPartitions (coldSnap, preColdKeys, created) {
  const coldPartitions = coldSnap.keys.filter((k) => created.some((c) => c.id === k))
  if (coldPartitions.length === 0) {
    console.log(`PARTITION_COLD_LE_1 partitions=${coldSnap.partitionCount} baseline=${preColdKeys.size} coldPartitions=0`)
    return true
  }
  console.log(`PARTITION_COLD_FAIL partitions=${coldSnap.partitionCount} coldPartitions=${coldPartitions.length} ${coldPartitions.slice(0, 3).join(',')}`)
  return false
}

/** ③ 判定：可驱逐分区 ≤ 8——mainPartitionCount 含 streaming 豁免常驻 1 个（豁免
 *  本身即本 case 正向断言，占用槽位不参与 LRU 预算——2026-12-13 裁决修订）。 */
function judgePartitionBudget (afterSnap) {
  const evictableCount = (afterSnap.mainPartitionCount ?? Infinity) - 1
  if (evictableCount <= LRU_MAX_SESSIONS) {
    console.log(`MAIN_PARTITION_BUDGET_OK mainPartitionCount=${afterSnap.mainPartitionCount} evictable=${evictableCount}`)
    return true
  }
  console.log(`MAIN_PARTITION_FAIL mainPartitionCount=${afterSnap.mainPartitionCount} evictable=${evictableCount}`)
  return false
}

/** ③ 判定：切换驱动了 delta 通道退订（runtime 日志 [bus-observe] unsubscribe 增量）。 */
function judgeUnsubscribe (unsubBefore, unsubAfter) {
  if (unsubAfter > unsubBefore) {
    console.log(`UNSUBSCRIBE_OBSERVED delta=${unsubAfter - unsubBefore}`)
    return true
  }
  console.log(`UNSUBSCRIBE_FAIL before=${unsubBefore} after=${unsubAfter}`)
  return false
}

/** ② 判定：压力段内目标分区不被逐（streaming 豁免）。 */
function judgeStreamingExempt (duringPressure, sid) {
  if (duringPressure && duringPressure.keys.includes(sid)) { console.log('STREAMING_EXEMPT'); return true }
  console.log(`STREAMING_EXEMPT_FAIL target partition evicted during pressure: ${sid}`)
  return false
}

/** ④ 判定（簿记保留）：被逐会话的 submitSeqs / inflightCounts 保留（steer-bubble D4 刻意保留语义）。 */
function judgeBookkeepingRetained (bookAfter, bookBefore) {
  const retained = (bookAfter?.submitSeq ?? 0) >= (bookBefore.submitSeq ?? 0)
    && (bookBefore.inflight ?? 0) > 0 ? (bookAfter?.inflight ?? 0) >= (bookBefore.inflight ?? 0) : true
  if (bookAfter && retained) console.log(`EVICTION_BOOKKEEPING_KEPT submitSeq=${bookAfter.submitSeq} inflight=${bookAfter.inflight}`)
  else { console.log(`EVICTION_BOOKKEEPING_FAIL before=${JSON.stringify(bookBefore)} after=${JSON.stringify(bookAfter)}`); return false }
  return true
}

/** ④ 判定（回调证据）：entryStates 清理（triggerSessionEvictions 回调跑过）。 */
function judgeEvictionCallbacks (bookAfter) {
  if (bookAfter?.hasEntryState === false) console.log('EVICTION_CALLBACKS_RAN')
  else if (bookAfter?.hasEntryState === null) console.log('[probe] entryStates 逃生舱不可读——回调证据降级为分区消失事实')
  else { console.log('EVICTION_CALLBACKS_FAIL entryState still present after eviction'); return false }
  return true
}

/** ④ 判定：簿记会话被逐后 entryStates 清理、inflightCounts / submitSeqs 保留。 */
async function judgeEvictionBookkeeping (cdp, afterSnap, bookkeepingSession, bookBefore) {
  // ④ 驱逐簿记核对（对象 = 簇记会话；未驱逐则说明 LRU 未按预期收敛，按 FAIL 记）
  const bookAfter = await readBookkeeping(cdp, bookkeepingSession.id)
  if (afterSnap.keys.includes(bookkeepingSession.id)) {
    console.log(`EVICTION_SKIPPED bookkeeping session still resident: ${bookkeepingSession.id}`)
    return false
  }
  if (!judgeBookkeepingRetained(bookAfter, bookBefore)) return false
  return judgeEvictionCallbacks(bookAfter)
}

/** 收尾清理（RESULT 之后、退出之前）：删除本探针自建的会话（冷会话 + 自建目标），不把 20+
 * 个带 pi 子进程的会话留给串行验收的后续 case（T19 在 56 会话实例上每循环增量被广播帧放大
 * 到 9–16 MiB，finish 实测）。并行删 + 总预算封顶，清理失败不影响判定（best-effort）。 */
async function cleanupCreatedSessions (rt, created, sid, selfCreatedTarget) {
  const toDelete = selfCreatedTarget && sid ? [...created.map((c) => c.id), sid] : created.map((c) => c.id)
  await Promise.race([
    Promise.allSettled(toDelete.map((id) => rt.call('session.delete', { sessionId: id }, 30_000))),
    new Promise((r) => setTimeout(r, 45_000)),
  ])
}

async function main () {
  const { flags, repo, coldCount, switchCount, startedAt, remaining } = parseProbeFlags()
  const inst = resolveProbeInstance(repo, flags)
  const rt = await connectRuntime(inst.dataDir).catch((e) => reject(`runtime ws 连接失败：${e.message}`))
  const cdp = await connectRendererCdp(inst.cdpPort).catch((e) => reject(`renderer CDP 连接失败：${e.message}`))
  console.log('[probe] connected runtime + renderer CDP')
  // 串行验收：前序 case 的 pi 回合可能仍在跑，composer 提交会落在 pi reload 窗口（布簿观察不到）——先等实例静默
  if (!(await waitInstanceQuiet(cdp, Math.min(90_000, remaining())))) reject('实例未在预算内静默（仍有流式/pending 回合）——弃测')

  const grabbed = await grabChatStore(cdp)
  console.log(`[probe] chat store grabbed, baseline partitions=${grabbed.partitionCount}`)

  const { sid, label, selfCreatedTarget } = await resolveTargetSession(rt, cdp, flags, repo, remaining)
  const { created, coldSnap, preColdKeys } = await seedColdSessions(rt, cdp, repo, coldCount)
  // 压力段切换数按实例残留分区动态补足：LRU 上限 8 个槽位会被前序 case 留下的残留分区占住，
  // 固定切 12 个时被驱逐的是残留（更旧）而不是本 case 的簿记会话（created[0]）——
  // 切换数 = max(--switch, 残留分区数 + 上限 + 2)，保证簿记会话在压力段内被逐出
  // （finish 串行终裁实测：残留 5 个时 mainPartitionCount=7 簿记会话仍驻留，2026-12-14）。
  const effectiveSwitch = Math.max(switchCount, preColdKeys.size + LRU_MAX_SESSIONS + 2)
  const { bookkeepingSession, bookBefore } = await seedBookkeepingSession(cdp, created, switchCount, remaining)
  console.log(`[probe] bookkeeping seeded on ${bookkeepingSession.label}: ${JSON.stringify(bookBefore)}`)
  const unsubBefore = await runStreamingExemptionWindow(rt, cdp, inst, sid, label, remaining)
  const { switched, duringPressure } = await runSwitchPressure(cdp, created, effectiveSwitch, remaining)
  const { afterSnap, unsubAfter } = await settleAfterPressure(rt, cdp, inst, sid, duringPressure, remaining)

  let ok = true
  if (!judgeColdPartitions(coldSnap, preColdKeys, created)) ok = false
  if (!judgePartitionBudget(afterSnap)) ok = false
  if (!judgeUnsubscribe(unsubBefore, unsubAfter)) ok = false
  if (!judgeStreamingExempt(duringPressure, sid)) ok = false
  if (!(await judgeEvictionBookkeeping(cdp, afterSnap, bookkeepingSession, bookBefore))) ok = false

  cdp.close()
  rt.ws.close()
  // PASS/FAIL 都显式收场：harness 的 ack pump / 未关尽的事件句柄会让 Node 在判定输出后
  // 继续挂住（2026-12-13 复跑实测：RESULT PASS 后进程存活 3 分钟不退出）——验收 runner 等的是
  // 退出码，不是 stdout 行，挂住即无法结算。
  console.log(`RESULT session-lru-closure ${ok ? 'PASS' : 'FAIL'} cold=${coldCount} switched=${switched} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  await cleanupCreatedSessions(rt, created, sid, selfCreatedTarget)
  process.exit(ok ? 0 : 1)
}

/** 切换目标 = 冷会话前 n 个（簿记会话 created[0] 必在其中）。 */
function switchTargetsOf (created, n) {
  return created.slice(0, Math.max(1, n))
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
