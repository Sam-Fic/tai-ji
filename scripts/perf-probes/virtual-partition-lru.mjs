#!/usr/bin/env node
/**
 * T14 真机探针：虚拟分区独立 LRU 上限双向验证（frontend-incremental-impl 验收 T14，
 * 缺陷 B / E6；覆盖 G4/G5/F9）。
 *
 * 场景链（驱动口径见各段注释）：
 *   ① 后台 subagent 不点开：目标会话持 ≥ --background-subagents（30）条 subagent 记录
 *      （session.getSubagents RPC + 抽屉反查 store 双核对）而 renderer
 *      virtualPartitionCount === 0（惰性创建——未查看不 hydrate）→ VIRTUAL_BG_0；
 *   ② 依次经托盘 subagent widget 打开 --open（20）个 subagent（真实 UI 路径：托盘
 *      widget 按钮 → 「已结束」分段 → 行点击 → 抽屉 subagent tab），每次点开经
 *      「分区键集合差分」登记 slug → vid；
 *   ③ LRU 上限：设计 E6 的 touch 点 = entry/stream 帧写入（applySubagentEntries /
 *      chunk 通道），历史记录经抽屉 fetchAndInject 只走 setMessages（设计外通道，不
 *      touch）。故压力段必须产生**真实 entry 帧**：探针临时装配 mock-http 孙进程通道
 *      （faux 不装进 --no-extensions 孙进程，verify-taiji §1.1），派发一个 live
 *      subagent；其 entry 帧落地即触发 evictVirtualPartitionsIfNeeded →
 *      非查看态分区 ≤ 12 → VIRTUAL_LE_12；
 *   ④ 查看中豁免：最后一个点开的 vid 保持 drawer 打开（getViewedVids 豁免源），其分区在
 *      驱逐压力下仍在 → VIEWED_EXEMPT；
 *   ⑤ 重开恢复：关闭 drawer 后被逐 vid 的分区键消失；再次经托盘行打开该 subagent，
 *      分区键重现且消息自动拉回非空 → REOPEN_RESTORED。
 *
 * 交互面核实（2026-12-13 复跑，CDP 实测）：
 *   - 消息流聚合卡（`process-aggregate` → `agg-tool-row`）点击打开的是 toolCall 详情抽屉
 *     （ToolCallDetailPanel），**不创建 subagent 虚拟分区**；当前渲染形态下 agentgraph 块
 *     一律收进过程段（SegmentToolRow 只有工具详情通道，SubagentRow 已不在对话流挂载链）。
 *   - 虚拟分区的真实 UI 入口 = composer 托盘 subagent widget（扩展 setWidgetDual 推树）：
 *     行声明 hostAction {kind:'drawer', tabId:'subagent', params:{recordId}} → 宿主
 *     openDrawerTab → core openSubagent → SubagentTab fetchAndInject（虚拟分区惰性创建）。
 *   - 托盘 widget 可见性前置：pi 进程存活（session_start 推送）+ 扩展侧 RecordStore 能从
 *     子会话 identity entry 重建记录（seed 脚本已按 session-lifecycle 同形态写入）。
 *
 * 前置（调用方管理实例生命周期）：
 *   - faux 装配实例；目标会话由 seed-subagent-session.mjs 预置（30 条记录 + 子会话历史）；
 *   - **本探针会临时改写** <dataDir>/agent/faux-responses.json 与 models.json 的 mockllm
 *     provider（收尾恢复原值），并起本地 mock LLM（只在本次派发期间存活）；
 *   - 目标会话 drawer 从未打开过（virtualPartitionCount 恒 0 前提）。
 *
 * 诊断口口径：pinia chat store 经 CDP evaluate 读取（单例即生产实例；getDiagnosticsCounts
 * / messages 键集合 / getMessages）；探针只注入临时代码，不改任何生产文件。
 *
 * 预期 stdout 标记（逐字）：VIRTUAL_BG_0 + VIRTUAL_LE_12 + VIEWED_EXEMPT + REOPEN_RESTORED；
 * exit 0/1/3（3 = 拒绝弃测，--timeout 到期只弃测不杀任何进程）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  connectRuntime,
  connectRendererCdp,
  ensureGuiOnSessionViaLabel,
  evaluatePage,
  parseFlags,
  resolveDevInstance,
  sleep,
  waitForSessionComplete, refreshSessionListViaBump, waitInstanceQuiet } from './lib/harness.mjs'
import { createMockLlm } from './lib/mock-llm.mjs'

const LRU_MAX_VIRTUAL_PARTITIONS = 12 // packages/core/src/domain/chat/lru.ts E6
// 两态收敛后 record.status ∈ {running, idle}（subagent.ts SubagentStatus，legacy 终态词
// 已归一）——idle 即收束终态，探针据它判定「可入 LRU 压力池」的记录。
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'completed', 'success', 'aborted', 'idle'])
// 孙进程演员模型 ref：写在 faux 派发步的 toolCall args.model（覆盖 engineDefaults）。
const MOCK_SUB_MODEL = 'mockllm/mock-sub-a'

function usage () {
  console.log(`用法：node scripts/perf-probes/virtual-partition-lru.mjs --repo <worktree根> [选项]

必选：
  --repo <dir>                 worktree 根
选项：
  --background-subagents <n>   要求的（已收束）subagent 记录数下限（缺省 30）
  --open <n>                   依次点开的 subagent 数（缺省 20）
  --sid <id>                   目标 session（缺省取当前活跃会话）
  --data-dir / --cdp-port      显式覆盖实例参数
  --timeout <ms>               总等待预算（缺省 240000 = acceptance T14 超时；到期只弃测 exit 3）
  --help                       本说明

预期标记：VIRTUAL_BG_0 / VIRTUAL_LE_12 / VIEWED_EXEMPT / REOPEN_RESTORED；exit 0=PASS 1=FAIL 3=拒绝弃测`)
}

function reject (reason) {
  console.error(`[probe] 拒绝采集（exit 3）：${reason}`)
  process.exit(3)
}

// ── 页面侧注入源 ──────────────────────────────────────────────────────────────
const GRAB_CHAT_STORE = `(() => {
  const app = document.querySelector('#app')?.__vue_app__
  const pinia = app?.config?.globalProperties?.$pinia
  const chat = pinia?._s?.get('chat')
  if (!chat) return null
  window.__probeChat = chat
  window.__probePinia = pinia
  window.__probeReads = {
    snapshot: () => {
      const c = typeof chat.getDiagnosticsCounts === 'function' ? chat.getDiagnosticsCounts() : null
      return {
        virtualPartitionCount: c ? c.virtualPartitionCount : null,
        subKeys: [...chat.messages.keys()].filter((k) => String(k).startsWith('subagent:')),
        activeDrawerVid: (() => {
          const el = [...document.querySelectorAll('[data-testid="drawer-subagent-tab-item"]')].find((e) => e.getAttribute('data-active') === 'true')
          return el ? el.getAttribute('data-vid') : null
        })(),
      }
    },
    messagesOf: (key) => (typeof chat.getMessages === 'function' ? chat.getMessages(key).length : null),
  }
  return {
    hasDiagnostics: typeof chat.getDiagnosticsCounts === 'function',
    virtualPartitionCount: (typeof chat.getDiagnosticsCounts === 'function' ? chat.getDiagnosticsCounts()?.virtualPartitionCount : null) ?? null,
    subKeys: [...chat.messages.keys()].filter((k) => String(k).startsWith('subagent:')),
  }
})()`

/** 托盘 subagent widget 是否已在 view-host store（扩展推树；pi 存活 + 记录非空的产物）。 */
const HAS_TRAY_WIDGET = `(() => {
  const prov = document.querySelector('#app')?.__vue_app__?._context?.provides
  const key = prov ? Reflect.ownKeys(prov).find((k) => String(k) === 'Symbol(view-host-source)') : undefined
  const src = key ? prov[key] : null
  if (!src) return null
  const sid = window.__probeSid
  const ids = src.getViewIds(sid) ?? []
  const entry = src.getView(sid, 'subagent')
  return { ids, hasWidget: entry !== undefined && entry.placement === 'composer.tray' }
})()`

/** 托盘面板入口（两种密度档）：
 *  - expanded：每件一个按钮 `tray-widget-button`（抽屉关闭 / 宽屏正常态）；
 *  - aggregated：托盘收为单钮 `tray-aggregate-button`（抽屉打开后 composer 变窄即进入——
 *    2026-12-13 实测：开第一个 subagent 后 widget 单钮消失、只剩聚合单入口，里面内联
 *    渲染同一 widget 面板）。两档都归致 `tray-widget-panel` 就位后再取行。 */
const OPEN_TRAY_PANEL = `(() => {
  const rows = () => document.querySelectorAll('[data-testid="gui-list-tree-action-0"]').length
  const panel = document.querySelector('[data-testid="tray-widget-panel"]')
  if (panel) return { open: true, rows: rows() }
  const aggPanel = document.querySelector('[data-testid="tray-aggregate-panel"]')
  if (aggPanel) return { open: true, rows: rows() }
  const aggBtn = document.querySelector('[data-testid="tray-aggregate-button"]')
  if (aggBtn) { aggBtn.click(); return { open: true, rows: 0 } }
  const btn = document.querySelector('[data-testid="tray-widget-button"]')
  if (!btn) return { open: false, rows: 0, missing: true }
  btn.click()
  return { open: true, rows: 0 }
})()`

/** 点「已结束 N」分段（历史记录段；进行中段只含 live 记录）。 */
const SELECT_ENDED_TAB = `(() => {
  const tabs = [...document.querySelectorAll('[data-testid="gui-tab-bar"] .tab-bar__tab')]
  const hit = tabs.find((t) => (t.textContent || '').includes('已结束'))
  if (hit) hit.click()
  return tabs.map((t) => (t.textContent || '').trim())
})()`

/** 按 slug 点行（行文案 = agent 主名 + slug 副文本 + 状态胶囊；slug 唯一）。 */
function clickTrayRowExpr (slug) {
  return `(() => {
    const rows = [...document.querySelectorAll('[data-testid="gui-list-tree-action-0"]')]
    const hit = rows.find((r) => (r.textContent || '').includes(${JSON.stringify(slug)}))
    if (!hit) return { clicked: false, rowCount: rows.length }
    hit.click()
    return { clicked: true, rowCount: rows.length }
  })()`
}

async function readSnapshot (cdp) {
  return evaluatePage(cdp, 'window.__probeReads.snapshot()')
}

/** 确保托盘面板打开 + 已结束分段有行；返回行数（0 = 面板结构漂移）。 */
async function ensureTrayRows (cdp, deadline) {
  for (;;) {
    const opened = await evaluatePage(cdp, OPEN_TRAY_PANEL).catch(() => null)
    if (opened?.missing) return 0
    if ((opened?.rows ?? 0) > 0) return opened.rows
    await evaluatePage(cdp, SELECT_ENDED_TAB).catch(() => {})
    await sleep(300)
    const rows = await evaluatePage(cdp, `document.querySelectorAll('[data-testid="gui-list-tree-action-0"]').length`).catch(() => 0)
    if ((rows ?? 0) > 0) return rows
    if (Date.now() > deadline) return 0
    await sleep(300)
  }
}

/** 点「进行中 N」分段（live 记录段；widget 双段 tab-bar 的另一半）。 */
const SELECT_RUNNING_TAB = `(() => {
  const tabs = [...document.querySelectorAll('[data-testid="gui-tab-bar"] .tab-bar__tab')]
  const hit = tabs.find((t) => (t.textContent || '').includes('进行中'))
  if (hit) hit.click()
  return tabs.map((t) => (t.textContent || '').trim())
})()`

/**
 * 在 live 运行窗内点开它的抽屉（fetchAndInject 建分区 → 后续 entry/chunk 帧才过
 * useMessageEffects.handleSubagentEntries 的懒建门：未查看且分区不存在 → 帧被丢弃，
 * 不会触发 LRU touch）。返回新分区键；窗口耗尽返回 null。
 */
async function openRunningSubagentViaTray (cdp, slug, knownKeys, deadline) {
  for (;;) {
    const opened = await evaluatePage(cdp, OPEN_TRAY_PANEL).catch(() => null)
    if (opened?.missing) return null
    // 每轮都显式切到「进行中」分段（tab 切换幂等；记录注册后 widget 会重推，行随之出现）
    await evaluatePage(cdp, SELECT_RUNNING_TAB).catch(() => {})
    await sleep(250)
    const res = await evaluatePage(cdp, clickTrayRowExpr(slug)).catch(() => null)
    if (res?.clicked) {
      const keyDeadline = Math.min(deadline, Date.now() + 10_000)
      while (Date.now() < keyDeadline) {
        const snap = await readSnapshot(cdp)
        const added = snap?.subKeys.filter((k) => !knownKeys.has(k)) ?? []
        if (added.length > 0) return added[0]
        await sleep(300)
      }
      return null
    }
    if (Date.now() > deadline) return null
    await sleep(300)
  }
}

async function openSubagentViaTray (cdp, slug, knownKeys, deadline) {
  for (;;) {
    const rows = await ensureTrayRows(cdp, deadline)
    if (rows === 0) return null
    const res = await evaluatePage(cdp, clickTrayRowExpr(slug)).catch(() => null)
    if (res?.clicked) break
    if (Date.now() > deadline) return null
    await sleep(400)
  }
  while (Date.now() < deadline) {
    const snap = await readSnapshot(cdp)
    if (!snap) return null
    const added = snap.subKeys.filter((k) => !knownKeys.has(k))
    if (added.length > 0) return added[0]
    await sleep(300)
  }
  return null
}

/**
 * 探针夹具装配：mock-http 孙进程通道 + faux 派发剧本。
 *
 * 收尾必须恢复原文件（try/finally）：这两个文件是实例级配置，泄漏会把后续探针的模型
 * 拓扑与剧本队列改掉。返回 restore()。
 */
function armLiveDispatchFixture (dataDir) {
  const modelsPath = path.join(dataDir, 'agent', 'models.json')
  const fauxPath = path.join(dataDir, 'agent', 'faux-responses.json')
  const modelsRaw = fs.readFileSync(modelsPath, 'utf8')
  const fauxRaw = fs.readFileSync(fauxPath, 'utf8')
  let restoreModels = () => fs.writeFileSync(modelsPath, modelsRaw)
  const restoreFaux = () => fs.writeFileSync(fauxPath, fauxRaw)
  return {
    prepare (mockBaseUrl) {
      const models = JSON.parse(modelsRaw)
      models.providers = models.providers ?? {}
      models.providers.mockllm = {
        name: 'Mock LLM (perf-probe live subagent)',
        api: 'openai-completions',
        baseUrl: mockBaseUrl,
        apiKey: 'mock-key-not-needed',
        models: [{
          id: 'mock-sub-a', name: 'Mock Sub A', reasoning: false, input: ['text'],
          contextWindow: 128_000, maxTokens: 16_384,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      }
      fs.writeFileSync(modelsPath, `${JSON.stringify(models, null, 2)}\n`)
      // faux 剧本：step0 = 预热文本（spawn 后首轮），step1 = 派发 live subagent（entry 帧源）
      const steps = [
        { text: 't14 warmup ok', stopReason: 'stop' },
        { toolCalls: [{ name: 'subagent_start', args: { slug: 't14-live-entry', task: 'Echo T14_LIVE_CANARY, nothing else.', model: MOCK_SUB_MODEL } }], stopReason: 'toolUse' },
        { text: 'dispatch done', stopReason: 'stop' },
        { text: 'idle response', stopReason: 'stop' },
      ]
      fs.writeFileSync(fauxPath, `${JSON.stringify(steps, null, 2)}\n`)
    },
    restore () {
      restoreModels()
      restoreFaux()
    },
  }
}

// ── 阶段 helpers（main 只做编排；各段驱动口径注释随代码搬进对应 helper） ──────────

function parseProbeFlags () {
  const flags = parseFlags()
  if (flags.help || flags.h) { usage(); process.exit(0) }
  const repo = String(flags.repo ?? '')
  if (!repo) { usage(); process.exit(2) }
  const minSubagents = Number(flags['background-subagents'] ?? 30)
  const openCount = Number(flags.open ?? 20)
  const timeoutMs = Number(flags.timeout ?? 240_000)
  const startedAt = Date.now()
  const remaining = () => Math.max(1000, timeoutMs - (Date.now() - startedAt))
  return { flags, repo, minSubagents, openCount, startedAt, remaining }
}

function resolveProbeInstance (repo, flags) {
  try { return resolveDevInstance(repo, { dataDir: flags['data-dir'], cdpPort: flags['cdp-port'] }) }
  catch (e) { reject(`实例参数派生失败：${e.message}`) }
}

/** 夹具：起本地 mock LLM + 实例配置文件改写（models.json / faux 剧本，收尾经 restore 恢复）。 */
async function armLiveFixture (dataDir) {
  try {
    const mock = await createMockLlm({ script: { 'mock-sub-a': [{ text: 'T14_LIVE_CANARY_OK', stopReason: 'stop', delayMs: 20_000 }] }, name: 't14' })
    const fixture = armLiveDispatchFixture(dataDir)
    fixture.prepare(mock.baseUrl)
    return { mock, fixture }
  } catch (e) {
    reject(`live-dispatch 夹具装配失败（models.json / faux 剧本不可写？）：${e.message}`)
  }
}

async function connectAndSettle (inst, remaining) {
  const rt = await connectRuntime(inst.dataDir).catch((e) => reject(`runtime ws 连接失败：${e.message}`))
  const cdp = await connectRendererCdp(inst.cdpPort).catch((e) => reject(`renderer CDP 连接失败：${e.message}`))
  console.log('[probe] connected runtime + renderer CDP')
  // 串行验收：前序 case 的 pi 回合可能仍在跑，composer 提交会落在 pi reload 窗口（布簿观察不到）——先等实例静默
  if (!(await waitInstanceQuiet(cdp, Math.min(90_000, remaining())))) reject('实例未在预算内静默（仍有流式/pending 回合）——弃测')
  return { rt, cdp }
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

/** --label：按会话标题定位 sid（seed-subagent-session 产出的会话每次 id 不同，验收命令不能写死 sid）。 */
async function findSidByLabel (rt, wantLabel, remaining) {
  for (const s of await listAllSessions(rt, remaining)) {
    if (String(s?.label ?? s?.name ?? '') === wantLabel) return s.id
  }
  reject(`--label "${wantLabel}" 无匹配会话——前置缺失：会话未按 seed-subagent-session.mjs --label ${wantLabel} 预置`)
}

/** 缺省定位：GUI 活跃 label（GUI 活跃会话可能是上一个 case 留下的，不能当 --label 定位依据）。 */
async function findSessionByActiveLabel (rt, cdp, remaining) {
  const activeLabel = await evaluatePage(cdp, `(document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()`)
  for (const s of await listAllSessions(rt, remaining)) {
    const l = String(s?.label ?? s?.name ?? '')
    if (l && l === activeLabel) return { sid: s.id, label: l }
  }
  reject('无法定位当前活跃会话——用 --sid 显式指定')
}

/** --sid 显式指定时从 session.list 反查真实 label：panel 现值可能是上一个会话的残留
 * （或新建任务占位），拿它当期望 label 会在 ensureGuiOnSessionViaLabel 误判已切换。 */
async function findSessionLabelById (rt, sid, remaining) {
  for (const s of await listAllSessions(rt, remaining)) {
    if (s?.id === sid) return String(s?.label ?? s?.name ?? '')
  }
  reject(`--sid ${sid} 不在 session.list 中——前置缺失`)
}

/** GUI 在场校验；侧栏无目标行时经一次真实 create+delete 触发 session.list 广播刷新后重试。 */
async function ensureGuiOnTarget (rt, cdp, sid, label, repo, remaining) {
  if (!(await ensureGuiOnSessionViaLabel(cdp, sid, label, { timeoutMs: Math.min(25_000, remaining()) }))) {
    // 磁盘预置的会话不经 session.create → runtime 不广播 session.list，renderer 侧栏仍是
    // 启动时那批（实测：runtime session.list 已含目标，DOM 只有旧行）。用一次真实的
    // create+delete（GUI「新建任务」同源通道）触发 broadcastSessionList 刷新，再重试定位。
    console.log('[probe] 侧栏无目标行（磁盘预置会话未广播）——经 create+delete 触发 session.list 刷新')
    await refreshSessionListViaBump(rt, path.resolve(repo), 't14-refresh')
    if (!(await ensureGuiOnSessionViaLabel(cdp, sid, label, { timeoutMs: Math.min(25_000, remaining()) }))) {
      reject(`GUI 未在目标 session ${sid}（label="${label}"）`)
    }
  }
}

/** 目标 session 定位：--sid / --label / 活跃 label 三路 + label 反查 + GUI 在场。 */
async function resolveTargetSession (rt, cdp, flags, repo, remaining) {
  // 目标 session 定位 + GUI 在场
  let sid = flags.sid ? String(flags.sid) : ''
  let label = ''
  const wantLabel = flags.label ? String(flags.label) : ''
  if (!sid && wantLabel) {
    sid = await findSidByLabel(rt, wantLabel, remaining)
    label = wantLabel
  }
  if (!sid) {
    const found = await findSessionByActiveLabel(rt, cdp, remaining)
    sid = found.sid
    label = found.label
  }
  if (!label) {
    label = await findSessionLabelById(rt, sid, remaining)
  }
  await ensureGuiOnTarget(rt, cdp, sid, label, repo, remaining)
  await evaluatePage(cdp, `window.__probeSid = ${JSON.stringify(sid)}; true`)
  return { sid, label }
}

async function grabChatStore (cdp) {
  const grabbed = await evaluatePage(cdp, GRAB_CHAT_STORE)
  if (!grabbed || !grabbed.hasDiagnostics) {
    reject(`pinia chat store 注入失败（${JSON.stringify(grabbed)}）——拒测`)
  }
  return grabbed
}

/** ① 前置：目标会话 subagent 记录核对（收束记录 ≥ n；运行中记录会受豁免/流式态干扰）。 */
async function checkTerminalRecords (rt, sid, minSubagents) {
  let subReply
  try { subReply = await rt.call('session.getSubagents', { sessionId: sid }, 30_000) }
  catch (e) { reject(`session.subagents RPC 失败：${e.message}`) }
  const records = Array.isArray(subReply?.subagents) ? subReply.subagents : []
  const terminal = records.filter((r) => TERMINAL_STATUSES.has(String(r?.status ?? '')))
  console.log(`[probe] subagent records total=${records.length} terminal=${terminal.length}`)
  if (terminal.length < minSubagents) {
    reject(`收束 subagent 记录不足：${terminal.length} < ${minSubagents}——前置缺失：会话未按 seed-subagent-session.mjs 预置`)
  }
}

/** ② 预热一回合：spawn pi（session_start 推托盘 widget + 记录从子会话 identity 重建），
 *    并轮询等托盘 subagent widget 出现。 */
async function warmupTrayWidget (rt, cdp, sid, label, remaining) {
  //    先 forceQuit：哑会话若已有 pi 在跑，faux 队列游标位置不可知；重启后队列必从
  //    step0（预热文本）/ step1（派发 live subagent）开始，剧本消费位置可判定。
  try { await rt.call('session.forceQuit', { sessionId: sid }, 20_000) } catch { /* 未运行属正常 */ }
  await sleep(800)
  try { await rt.call('delivery.submit', { sessionId: sid, content: 't14 widget warmup', clientUuid: `u-${randomUUID()}` }, 30_000) }
  catch (e) { reject(`预热回合提交失败：${e.message}`) }
  if (!(await waitForSessionComplete(rt, sid, Math.min(90_000, remaining())))) {
    reject('预热回合未在预算内收尾——faux 前置缺失')
  }
  // forceQuit 会让 renderer 收到 session.exited 并回落到「新建任务」占位（实测 16:32）——
  // 托盘 widget 与抽屉 recordId 反查都按 focused session 取数，必须重新定位回目标会话。
  if (!(await ensureGuiOnSessionViaLabel(cdp, sid, label, { timeoutMs: Math.min(25_000, remaining()) }))) {
    reject(`预热后 GUI 未回到目标 session ${sid}（label="${label}"）`)
  }
  let widget = await evaluatePage(cdp, HAS_TRAY_WIDGET)
  const widgetDeadline = Date.now() + Math.min(20_000, remaining())
  while (Date.now() < widgetDeadline) {
    widget = await evaluatePage(cdp, HAS_TRAY_WIDGET)
    if (widget?.hasWidget) break
    await sleep(500)
  }
  if (!widget?.hasWidget) reject(`托盘 subagent widget 未出现（viewIds=${JSON.stringify(widget?.ids ?? [])}）——扩展推树前置缺失`)
}

/** ③ 抽屉记录反查前置：行点击的 hostAction 经 core openDrawerTab → boundSubagentRecordLookup
 *    读 renderer subagent store；store 分区为空时导航落默认空 tab（不写选中态、不建分区）。
 *    正常态由 sidebar 切换触发 loadSubagents；此处显式补一次并校验（幂等读）。 */
async function ensureSubagentStoreReady (cdp, sid, minSubagents) {
  const storeCount = await evaluatePage(cdp, `(async () => {
    const sub = window.__probePinia?._s?.get('subagent')
    if (!sub) return -1
    if ((sub.getRecordsBySession(${JSON.stringify(sid)}) || []).length === 0) {
      try { await sub.loadSubagents(${JSON.stringify(sid)}) } catch { return -2 }
    }
    return (sub.getRecordsBySession(${JSON.stringify(sid)}) || []).length
  })()`)
  if (!(storeCount >= minSubagents)) {
    reject(`renderer subagent store 记录不足：${storeCount} < ${minSubagents}——抽屉 recordId 反查前置缺失`)
  }
  console.log(`[probe] renderer subagent store records=${storeCount}, tray widget ready`)
}

/** 基线判定：目标会话 drawer 从未打开 → virtualPartitionCount === 0。 */
function judgeVirtualBaseline (baseline) {
  let ok = true
  if (baseline.virtualPartitionCount === 0) console.log('VIRTUAL_BG_0')
  else { console.log(`VIRTUAL_BG_FAIL virtualPartitionCount=${baseline.virtualPartitionCount} keys=${baseline.subKeys.slice(0, 3).join(',')}（实例非干净态：drawer 曾被打开）`); ok = false }
  return ok
}

/** ④ 依次点开 n 个（托盘行真实点击）。slug 形态由种子会话固定（t14-sub-<i>），
 *    从最新（序号最大）向下取，与托盘排序一致。drawer 保持打开（下一点开切换二级 tab），
 *    最后一行即查看态豁免对象。 */
async function openTraySubagents (cdp, baseline, openCount, minSubagents, remaining) {
  const knownKeys = new Set(baseline.subKeys)
  const rowVids = [] // [{slug, key}]
  const deadline = Date.now() + remaining()
  let lastViewed = null
  for (let i = 0; i < openCount; i++) {
    if (Date.now() > deadline) reject(`点开第 ${i} 行前超时——弃测`)
    const slug = `t14-sub-${minSubagents - 1 - i}`
    const key = await openSubagentViaTray(cdp, slug, knownKeys, Math.min(deadline, Date.now() + 30_000))
    if (!key) reject(`点开 ${slug} 后未见新 subagent 分区（托盘行缺失 / 导航未生效 / 键形态漂移）——拒测`)
    knownKeys.add(key)
    rowVids.push({ slug, key })
    lastViewed = key
    console.log(`[probe] opened ${slug} -> ${key} (virtualPartitionCount=${(await readSnapshot(cdp))?.virtualPartitionCount})`)
  }
  const openedSnap = await readSnapshot(cdp)
  console.log(`[probe] opened ${rowVids.length} partitions; virtualPartitionCount=${openedSnap?.virtualPartitionCount}`)
  return { knownKeys, rowVids, lastViewed }
}

/** ⑤ 压力段：派发一个 live subagent（mock-http 孙进程）产生真实 entry 帧 →
 *    applySubagentEntries → touchVirtualPartitionForLru → 超界驱逐。这是设计 E6
 *    指定的自动路径（entry/stream 写入），历史抽屉的 setMessages 不在 touch 点内。
 *    返回压力段结束时的查看态 vid。 */
async function dispatchLiveSubagent (rt, cdp, mock, sid, knownKeys, lastViewed, remaining) {
  const mockBefore = mock.requests.length
  const dispatchSubmit = rt.call('delivery.submit', { sessionId: sid, content: 't14 dispatch live subagent', clientUuid: `u-${randomUUID()}` }, 30_000)
    .catch((e) => { throw new Error(`live 派发回合提交失败：${e.message}`) })
  // 孙进程启动 + mock 延迟窗（delayMs）内把它自己的抽屉打开：fetchAndInject 建分区后，
  // 后续 entry/chunk 帧才被 handleSubagentEntries 接收并触发 LRU touch。
  const liveKey = await openRunningSubagentViaTray(cdp, 't14-live-entry', knownKeys, Date.now() + Math.min(30_000, remaining()))
  let viewed = lastViewed
  if (liveKey) {
    knownKeys.add(liveKey)
    viewed = liveKey
    console.log(`[probe] live subagent drawer opened -> ${liveKey}`)
  } else {
    console.log('[probe] live 记录抽屉未在进行中段打开（窗口错过）——无 entry touch，上限断言将按实测判定')
  }
  await dispatchSubmit
  if (!(await waitForSessionComplete(rt, sid, Math.min(120_000, remaining())))) {
    reject('live 派发回合未在预算内收尾——弃测')
  }
  // entry 帧到达 + 驱逐是异步的：轮询「非查看态分区 ≤ 上限」或预算耗尽（条件轮询，非判死）。
  const evictDeadline = Date.now() + Math.min(20_000, remaining())
  for (;;) {
    const snap = await readSnapshot(cdp)
    const total = snap?.virtualPartitionCount ?? -1
    const exempt = snap?.activeDrawerVid === viewed ? 1 : 0
    if (total >= 0 && total - exempt <= LRU_MAX_VIRTUAL_PARTITIONS) break
    if (Date.now() > evictDeadline) break
    await sleep(400)
  }
  console.log(`[probe] live subagent mock requests=${mock.requests.length - mockBefore}`)
  return viewed
}

/** ⑥ 查看中豁免 + 上限（同一刻取数 = 驱逐后 + 活跃 viewed 态）：
 *    预算判定 = 非查看态分区 ≤ 12（viewed 豁免恒占 1 个槽位，与 T8 主分区预算
 *    裁决同口径：mainPartitionCount − 豁免常驻 ≤ 8）。 */
async function judgeViewedExemptAndBudget (cdp, viewed) {
  let ok = true
  if (viewed) {
    const viewedSnap = await readSnapshot(cdp)
    const total = viewedSnap?.virtualPartitionCount ?? -1
    const exempt = viewedSnap?.activeDrawerVid === viewed ? 1 : 0
    const evictable = total >= 0 ? total - exempt : -1
    if (viewedSnap?.subKeys.includes(viewed)) {
      console.log(`VIEWED_EXEMPT ${viewed}`)
    } else { console.log(`VIEWED_EXEMPT_FAIL viewed partition evicted while open: ${viewed}`); ok = false }
    if (evictable >= 0 && evictable <= LRU_MAX_VIRTUAL_PARTITIONS) {
      console.log(`VIRTUAL_LE_12 virtual=${total} evictable=${evictable} viewed=${exempt}`)
    } else { console.log(`VIRTUAL_LE_FAIL virtual=${total} evictable=${evictable} > ${LRU_MAX_VIRTUAL_PARTITIONS}`); ok = false }
  } else { console.log('VIEWED_EXEMPT_FAIL no viewed vid'); ok = false }
  return ok
}

/** ⑦ 重开恢复：关 drawer → 找被逐 vid → 经托盘行重开 → 分区重现 + 消息拉回。 */
async function verifyReopenRestore (cdp, rowVids, remaining) {
  await evaluatePage(cdp, `(() => { const b = document.querySelector('[data-testid="drawer-close"]'); if (b) b.click(); return true })()`).catch(() => {})
  await sleep(800)
  const closedSnap = await readSnapshot(cdp)
  if (!closedSnap) reject('关 drawer 后 chat store 读数丢失')
  const evictedEntry = rowVids.find((r) => !closedSnap.subKeys.includes(r.key))
  if (!evictedEntry) {
    reject('无被逐 vid 可重开（全部驻留与上限断言矛盾）——测量无效')
  }
  const reopened = await openSubagentViaTray(cdp, evictedEntry.slug, new Set(closedSnap.subKeys), Date.now() + Math.min(60_000, remaining()))
  if (!reopened) reject(`重开 ${evictedEntry.slug} 未触发分区重建——恢复链未生效`)
  let restoredMsgs = -1
  const restoreDeadline = Date.now() + Math.min(45_000, remaining())
  while (Date.now() < restoreDeadline) {
    restoredMsgs = await evaluatePage(cdp, `window.__probeReads.messagesOf(${JSON.stringify(reopened)})`)
    if ((restoredMsgs ?? 0) > 0) break
    await sleep(500)
  }
  if ((restoredMsgs ?? 0) > 0) console.log(`REOPEN_RESTORED key=${reopened} messages=${restoredMsgs}`)
  else { console.log(`REOPEN_RESTORED_FAIL key=${reopened} recreated but messages=0（自动拉取未发生）`); return false }
  return true
}

async function main () {
  const { flags, repo, minSubagents, openCount, startedAt, remaining } = parseProbeFlags()
  const inst = resolveProbeInstance(repo, flags)

  // 夹具：mock LLM + 实例配置文件改写（收尾恢复）
  const { mock, fixture } = await armLiveFixture(inst.dataDir)
  const restoreFixture = () => {
    try { fixture?.restore() } catch { /* 恢复失败不掩盖主判据 */ }
    void mock?.close?.()
  }
  process.on('exit', restoreFixture)

  const { rt, cdp } = await connectAndSettle(inst, remaining)
  const { sid, label } = await resolveTargetSession(rt, cdp, flags, repo, remaining)
  await grabChatStore(cdp)
  await checkTerminalRecords(rt, sid, minSubagents)
  await warmupTrayWidget(rt, cdp, sid, label, remaining)
  await ensureSubagentStoreReady(cdp, sid, minSubagents)

  const baseline = await readSnapshot(cdp)
  if (!baseline) reject('chat store 读数丢失')
  let ok = judgeVirtualBaseline(baseline)

  const { knownKeys, rowVids, lastViewed } = await openTraySubagents(cdp, baseline, openCount, minSubagents, remaining)
  const viewed = await dispatchLiveSubagent(rt, cdp, mock, sid, knownKeys, lastViewed, remaining)
  if (!(await judgeViewedExemptAndBudget(cdp, viewed))) ok = false
  if (!(await verifyReopenRestore(cdp, rowVids, remaining))) ok = false

  cdp.close()
  rt.ws.close()
  restoreFixture()
  // PASS/FAIL 都显式收场：残留句柄会让 Node 在判定输出后继续挂住（验收 runner 等的是
  // 退出码而不是 stdout 行，挂住即无法结算）。
  console.log(`RESULT virtual-partition-lru ${ok ? 'PASS' : 'FAIL'} opened=${openCount} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  process.exit(ok ? 0 : 1)
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
