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
 *      「分区键集合差分」登记 slug → vid；上限断言 = 非查看态分区 ≤ 12
 *      （LRU_MAX_VIRTUAL_PARTITIONS）→ VIRTUAL_LE_12；
 *   ③ 查看中豁免：最后一个点开的 vid 保持 drawer 打开（getViewedVids 豁免源），其分区
 *      在驱逐压力下仍在 → VIEWED_EXEMPT；
 *   ④ 重开恢复：关闭 drawer 后被逐 vid 的分区键消失；再次经托盘行打开该 subagent，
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
 * 诊断口口径：pinia chat store 经 CDP evaluate 读取（单例即生产实例；getDiagnosticsCounts
 * / messages 键集合 / getMessages）；探针只注入临时代码，不改任何生产文件。
 *
 * 前置（调用方管理实例生命周期）：faux 装配实例 + 会话由 seed-subagent-session.mjs 预置
 * （30 条 subagent 记录 + 子会话历史）；目标会话 drawer 从未打开过（virtualPartitionCount
 * 恒 0 前提）。
 *
 * 预期 stdout 标记（逐字）：VIRTUAL_BG_0 + VIRTUAL_LE_12 + VIEWED_EXEMPT + REOPEN_RESTORED；
 * exit 0/1/3（3 = 拒绝弃测，--timeout 到期只弃测不杀任何进程）。
 */
import {
  connectRuntime,
  connectRendererCdp,
  ensureGuiOnSessionViaLabel,
  evaluatePage,
  parseFlags,
  resolveDevInstance,
  sleep,
  waitForSessionComplete,
} from './lib/harness.mjs'

const LRU_MAX_VIRTUAL_PARTITIONS = 12 // packages/core/src/domain/chat/lru.ts E6
// 两态收敛后 record.status ∈ {running, idle}（subagent.ts SubagentStatus，legacy 终态词
// 已归一）——idle 即收束终态，探针据它判定「可入 LRU 压力池」的记录。
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'completed', 'success', 'aborted', 'idle'])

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
  return { hasDiagnostics: typeof chat.getDiagnosticsCounts === 'function', virtualPartitionCount: (typeof chat.getDiagnosticsCounts === 'function' ? chat.getDiagnosticsCounts()?.virtualPartitionCount : null) ?? null, subKeys: [...chat.messages.keys()].filter((k) => String(k).startsWith('subagent:')) }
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

/** 托盘 widget 面板是否打开；打开后确保「已结束」分段在场（有行即已切换）。 */
const OPEN_TRAY_PANEL = `(() => {
  const panel = document.querySelector('[data-testid="tray-widget-panel"]')
  if (panel) return { open: true, rows: document.querySelectorAll('[data-testid="gui-list-tree-action-0"]').length }
  const btn = document.querySelector('[data-testid="tray-widget-button"]')
  if (!btn) return { open: false, rows: 0, missing: true }
  btn.click()
  return { open: true, rows: 0 }
})()`

/** 点「已结束 N」分段（进行中分段恒空，行只在已结束分段）。 */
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

/** 点开 slug 对应托盘行 → 等新 subagent 分区键出现（惰性创建 = GUI 事实）→ 返回 vid。 */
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

async function main () {
  const flags = parseFlags()
  if (flags.help || flags.h) { usage(); process.exit(0) }
  const repo = String(flags.repo ?? '')
  if (!repo) { usage(); process.exit(2) }
  const minSubagents = Number(flags['background-subagents'] ?? 30)
  const openCount = Number(flags.open ?? 20)
  const timeoutMs = Number(flags.timeout ?? 240_000)
  const startedAt = Date.now()
  const remaining = () => Math.max(1000, timeoutMs - (Date.now() - startedAt))

  let inst
  try { inst = resolveDevInstance(repo, { dataDir: flags['data-dir'], cdpPort: flags['cdp-port'] }) }
  catch (e) { reject(`实例参数派生失败：${e.message}`) }

  const rt = await connectRuntime(inst.dataDir).catch((e) => reject(`runtime ws 连接失败：${e.message}`))
  const cdp = await connectRendererCdp(inst.cdpPort).catch((e) => reject(`renderer CDP 连接失败：${e.message}`))
  console.log('[probe] connected runtime + renderer CDP')

  // 目标 session 定位 + GUI 在场
  let sid = flags.sid ? String(flags.sid) : ''
  let label = ''
  if (!sid) {
    const activeLabel = await evaluatePage(cdp, `(document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()`)
    let list
    try { list = await rt.call('session.list', {}, remaining()) } catch (e) { reject(`session.list 失败：${e.message}`) }
    for (const g of (list?.groups ?? [])) {
      for (const s of (g?.sessions ?? g?.items ?? [])) {
        const l = String(s?.label ?? s?.name ?? '')
        if (l && l === activeLabel) { sid = s.id; label = l; break }
      }
      if (sid) break
    }
    if (!sid) reject('无法定位当前活跃会话——用 --sid 显式指定')
  }
  if (!label) {
    // --sid 显式指定时从 session.list 反查真实 label：panel 现值可能是上一个会话的残留
    // （或新建任务占位），拿它当期望 label 会在 ensureGuiOnSessionViaLabel 误判已切换。
    let list
    try { list = await rt.call('session.list', {}, remaining()) } catch (e) { reject(`session.list 失败：${e.message}`) }
    for (const g of (list?.groups ?? [])) {
      for (const s of (g?.sessions ?? g?.items ?? [])) {
        if (s?.id === sid) { label = String(s?.label ?? s?.name ?? ''); break }
      }
      if (label) break
    }
    if (!label) reject(`--sid ${sid} 不在 session.list 中——前置缺失`)
  }
  if (!(await ensureGuiOnSessionViaLabel(cdp, sid, label, { timeoutMs: Math.min(25_000, remaining()) }))) {
    reject(`GUI 未在目标 session ${sid}（label="${label}"）`)
  }
  await evaluatePage(cdp, `window.__probeSid = ${JSON.stringify(sid)}; true`)

  const grabbed = await evaluatePage(cdp, GRAB_CHAT_STORE)
  if (!grabbed || !grabbed.hasDiagnostics) {
    reject(`pinia chat store 注入失败（${JSON.stringify(grabbed)}）——拒测`)
  }

  // ① 前置：目标会话 subagent 记录核对（收束记录 ≥ n；运行中记录会受豁免/流式态干扰）
  let subReply
  try { subReply = await rt.call('session.getSubagents', { sessionId: sid }, 30_000) }
  catch (e) { reject(`session.subagents RPC 失败：${e.message}`) }
  const records = Array.isArray(subReply?.subagents) ? subReply.subagents : []
  const terminal = records.filter((r) => TERMINAL_STATUSES.has(String(r?.status ?? '')))
  console.log(`[probe] subagent records total=${records.length} terminal=${terminal.length}`)
  if (terminal.length < minSubagents) {
    reject(`收束 subagent 记录不足：${terminal.length} < ${minSubagents}——前置缺失：会话未按 seed-subagent-session.mjs 预置`)
  }

  // ② 托盘 widget 可见性前置：pi 进程存活（session_start 推树）+ 扩展侧记录从
  //    子会话 identity entry 重建。缺 widget 时补一回合（faux 短步）触发 session_start。
  let widget = await evaluatePage(cdp, HAS_TRAY_WIDGET)
  if (!widget?.hasWidget) {
    console.log('[probe] 托盘 widget 不在场（pi 未 spawn / 记录未重建）——补一回合触发 session_start')
    try { await rt.call('delivery.submit', { sessionId: sid, content: 't14 widget warmup', clientUuid: `u-${crypto.randomUUID()}` }, 30_000) }
    catch (e) { reject(`预热回合提交失败：${e.message}`) }
    const done = await waitForSessionComplete(rt, sid, Math.min(90_000, remaining()))
    if (!done) reject('预热回合未在预算内收尾——faux 前置缺失')
    const deadline = Date.now() + Math.min(20_000, remaining())
    while (Date.now() < deadline) {
      widget = await evaluatePage(cdp, HAS_TRAY_WIDGET)
      if (widget?.hasWidget) break
      await sleep(500)
    }
    if (!widget?.hasWidget) reject(`托盘 subagent widget 未出现（viewIds=${JSON.stringify(widget?.ids ?? [])}）——扩展推树前置缺失`)
  }

  // ③ 抽屉记录反查前置：行点击的 hostAction 经 core openDrawerTab → boundSubagentRecordLookup
  //    读 renderer subagent store；store 分区为空时导航落默认空 tab（不写选中态、不建分区）。
  //    正常态由 sidebar 切换触发 loadSubagents；此处显式补一次并校验（幂等读）。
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

  const baseline = await readSnapshot(cdp)
  if (!baseline) reject('chat store 读数丢失')

  let ok = true
  if (baseline.virtualPartitionCount === 0) console.log('VIRTUAL_BG_0')
  else { console.log(`VIRTUAL_BG_FAIL virtualPartitionCount=${baseline.virtualPartitionCount} keys=${baseline.subKeys.slice(0, 3).join(',')}（实例非干净态：drawer 曾被打开）`); ok = false }

  // ④ 依次点开 n 个（托盘行真实点击）。slug 形态由种子会话固定（t14-sub-<i>），
  //    从最新（序号最大）向下取，与托盘排序一致。每次点开后 drawer 保持打开（下一点开
  //    切换二级 tab），最后一行即查看态豁免对象。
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

  // ⑤ 查看中豁免 + 上限（同一刻取数 = 最大压力时刻 + 活跃 viewed 态）：
  //    预算判定 = 非查看态分区 ≤ 12（viewed 豁免恒占 1 个槽位，与 T8 主分区预算
  //    裁决同口径：mainPartitionCount − 豁免常驻 ≤ 8）。
  if (lastViewed) {
    const viewedSnap = await readSnapshot(cdp)
    const total = viewedSnap?.virtualPartitionCount ?? -1
    const exempt = viewedSnap?.activeDrawerVid === lastViewed ? 1 : 0
    const evictable = total >= 0 ? total - exempt : -1
    if (viewedSnap?.subKeys.includes(lastViewed)) {
      console.log(`VIEWED_EXEMPT ${lastViewed}`)
    } else { console.log(`VIEWED_EXEMPT_FAIL viewed partition evicted while open: ${lastViewed}`); ok = false }
    if (evictable >= 0 && evictable <= LRU_MAX_VIRTUAL_PARTITIONS) {
      console.log(`VIRTUAL_LE_12 virtual=${total} evictable=${evictable} viewed=${exempt}`)
    } else { console.log(`VIRTUAL_LE_FAIL virtual=${total} evictable=${evictable} > ${LRU_MAX_VIRTUAL_PARTITIONS}`); ok = false }
  } else { console.log('VIEWED_EXEMPT_FAIL no viewed vid'); ok = false }

  // ⑥ 重开恢复：关 drawer → 找被逐 vid → 经托盘行重开 → 分区重现 + 消息拉回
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
  {
    const restoreDeadline = Date.now() + Math.min(45_000, remaining())
    while (Date.now() < restoreDeadline) {
      restoredMsgs = await evaluatePage(cdp, `window.__probeReads.messagesOf(${JSON.stringify(reopened)})`)
      if ((restoredMsgs ?? 0) > 0) break
      await sleep(500)
    }
  }
  if ((restoredMsgs ?? 0) > 0) console.log(`REOPEN_RESTORED key=${reopened} messages=${restoredMsgs}`)
  else { console.log(`REOPEN_RESTORED_FAIL key=${reopened} recreated but messages=0（自动拉取未发生）`); ok = false }

  cdp.close()
  rt.ws.close()
  // PASS/FAIL 都显式收场：残留句柄会让 Node 在判定输出后继续挂住（验收 runner 等的是
  // 退出码而不是 stdout 行，挂住即无法结算）。
  console.log(`RESULT virtual-partition-lru ${ok ? 'PASS' : 'FAIL'} opened=${openCount} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  process.exit(ok ? 0 : 1)
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
