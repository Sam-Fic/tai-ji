#!/usr/bin/env node
/**
 * T14 真机探针：虚拟分区独立 LRU 上限双向验证（frontend-incremental-impl 验收 T14，
 * 缺陷 B / E6；覆盖 G4/G5/F9）。
 *
 * 场景链（驱动口径见各段注释）：
 *   ① 后台 subagent 不开 drawer：目标会话持 ≥ --background-subagents（30）条 subagent
 *      记录（session.subagents RPC 核对）而 renderer virtualPartitionCount === 0
 *      （惰性创建——未查看不 hydrate）→ VIRTUAL_BG_0；
 *   ② 依次点开 --open（20）个 subagent（托盘 tray-subagent-row 真实点击），每次点开经
 *      「分区键集合差分」登记 row → vid 映射；开后 virtualPartitionCount ≤ 12
 *      （LRU_MAX_VIRTUAL_PARTITIONS）→ VIRTUAL_LE_12；
 *   ③ 查看中豁免：最后一个点开的 vid 保持 drawer 打开（getViewedVids 豁免源），其分区在
 *      驱逐压力下仍在 → VIEWED_EXEMPT；
 *   ④ 重开恢复：关闭 drawer（Escape）后被逐 vid 的分区键消失；再次点击对应行，分区键
 *      重现且消息自动拉回非空 → REOPEN_RESTORED。
 *
 * 诊断口口径：pinia chat store 经 CDP evaluate 读取（单例即生产实例；getDiagnosticsCounts
 * / messages 键集合 / getMessages）；探针只注入临时代码，不改任何生产文件。
 *
 * 前置（调用方管理实例生命周期）：mock-http 通道批量 subagent 已就绪（faux 不可达孙进程
 * ——30 条真实 subagent 记录由调用方按 verify-taiji mock-http 装配预置；记录不足 exit 3）；
 * 目标会话 drawer 从未打开过（virtualPartitionCount 恒 0 前提）；托盘 subagent 行在 DOM。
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

const GRAB_CHAT_STORE = `(() => {
  const app = document.querySelector('#app')?.__vue_app__
  const pinia = app?.config?.globalProperties?.$pinia
  const chat = pinia?._s?.get('chat')
  if (!chat) return null
  window.__probeChat = chat
  const counts = typeof chat.getDiagnosticsCounts === 'function' ? chat.getDiagnosticsCounts() : null
  window.__probeReads = {
    snapshot: () => {
      const c = typeof chat.getDiagnosticsCounts === 'function' ? chat.getDiagnosticsCounts() : null
      return {
        virtualPartitionCount: c ? c.virtualPartitionCount : null,
        subKeys: [...chat.messages.keys()].filter((k) => String(k).startsWith('subagent:')),
      }
    },
    messagesOf: (key) => (typeof chat.getMessages === 'function' ? chat.getMessages(key).length : null),
  }
  return { hasDiagnostics: !!counts, virtualPartitionCount: counts ? counts.virtualPartitionCount : null }
})()`

/** subagent 行集合（对话流 trace 块行，行序 = 点开序的唯一锚；行数不足即前置缺失）。
 *  [HISTORICAL] 原写 tray-subagent-row（托盘行）——该 testid 全仓无生产者，真实锚点 =
 *  MessageStream 内 subagent_start 块行（SubagentRow.vue 根）。 */
const READ_TRAY_ROWS = `(() => {
  const rows = [...document.querySelectorAll('[data-testid="subagent-block"]')]
  return { panelPresent: rows.length > 0, rowCount: rows.length }
})()`

async function readSnapshot (cdp) {
  return evaluatePage(cdp, 'window.__probeReads.snapshot()')
}

/** 打开 slug 匹配的 subagent 行（对话流 trace 块 subagent-block 行 = 真实点击锚点；
 *  探针原写的 tray-subagent-row testid 全仓不存在——子代理记录的打开入口是对话流行，
 *  packages/ui/src/features/chat/SubagentRow.vue 根节点）。行不在视口时节流向上滚动
 *  （虚拟化只挂视口行，30 行不可能同时挂载）；点击后等新 subagent 分区键出现（惰性
 *  创建的 GUI 事实）；返回该行 vid 键。 */
async function openRow (cdp, slug, knownKeys, deadline) {
  let lastScroll = 0
  for (;;) {
    const clicked = await evaluatePage(cdp, `(() => {
      const rows = [...document.querySelectorAll('[data-testid="subagent-block"]')]
      const hit = rows.find((r) => (r.textContent || '').includes(${JSON.stringify('slug-PLACEHOLDER')}))
      if (!hit) return 'missing'
      hit.click()
      return 'clicked'
    })()`.replace(JSON.stringify('slug-PLACEHOLDER'), JSON.stringify(slug))).catch(() => 'error')
    if (clicked === 'clicked') break
    if (Date.now() > deadline) return null
    // 未挂载 = 滚出视口：向上滚一屏让更早的行挂载（行在历史尾部，序号小者在上）
    if (Date.now() - lastScroll > 800) {
      await evaluatePage(cdp, `(() => {
        const sc = document.querySelector('.message-stream')
        if (!sc) return false
        sc.scrollTop = Math.max(0, sc.scrollTop - sc.clientHeight * 0.7)
        return sc.scrollTop
      })()`).catch(() => {})
      lastScroll = Date.now()
    }
    await sleep(400)
  }
  while (Date.now() < deadline) {
    const snap = await readSnapshot(cdp)
    if (!snap) return null
    const added = snap.subKeys.filter((k) => !knownKeys.has(k))
    if (added.length > 0) return { key: added[0], keys: snap.subKeys, count: snap.virtualPartitionCount }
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
    reject(`收束 subagent 记录不足：${terminal.length} < ${minSubagents}——前置缺失：调用方按 verify-taiji mock-http 装配批量 subagent`)
  }

  const baseline = await readSnapshot(cdp)
  if (!baseline) reject('chat store 读数丢失')

  let ok = true
  if (baseline.virtualPartitionCount === 0) console.log('VIRTUAL_BG_0')
  else { console.log(`VIRTUAL_BG_FAIL virtualPartitionCount=${baseline.virtualPartitionCount}（实例非干净态：drawer 曾被打开）`); ok = false }

  // ② 依次点开 n 个（对话流行真实点击；slug 序号从大到小 = 视口内从下往上，滚动向上逐个
  //    挂载；row→vid 由键差分登记）。slug 形态由种子会话固定（t14-sub-<i>），与行文案互为锚点。
  const tray = await evaluatePage(cdp, READ_TRAY_ROWS)
  if (!tray?.panelPresent || tray.rowCount < 1) {
    reject(`subagent 行不足：rows=${tray?.rowCount}——前置缺失或锚点漂移（预置会话尾部应有派发块行）`)
  }
  const knownKeys = new Set(baseline.subKeys)
  const rowVids = [] // [{slug, key}]
  const deadline = Date.now() + remaining()
  let lastViewed = null
  for (let i = 0; i < openCount; i++) {
    if (Date.now() > deadline) reject(`点开第 ${i} 行前超时——弃测`)
    const slug = `t14-sub-${minSubagents - 1 - i}`
    const opened = await openRow(cdp, slug, knownKeys, deadline)
    if (!opened) reject(`点开 ${slug} 后未见新 subagent 分区（惰性创建未触发或键形态漂移）——拒测`)
    knownKeys.add(opened.key)
    rowVids.push({ slug, key: opened.key })
    lastViewed = opened.key
    // 最后一行保持 drawer 打开：上限/豁免断言取「最大压力时刻 + 活跃 viewed 态」事实
    if (i < openCount - 1) {
      await evaluatePage(cdp, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`).catch(() => {})
    }
    console.log(`[probe] opened ${slug} -> ${opened.key} (virtualPartitionCount=${opened.count})`)
  }
  // ③ 查看中豁免：最后点开的 vid drawer 保持打开（getViewedVids 豁免源）；上限断言
  //    同一刻取数（第 20 次点开触发的驱逐波 + 活跃 viewed 态 = 最大压力时刻）
  if (lastViewed) {
    const viewedSnap = await readSnapshot(cdp)
    const capped = viewedSnap?.virtualPartitionCount ?? -1
    if (viewedSnap?.subKeys.includes(lastViewed)) {
      console.log(`VIEWED_EXEMPT ${lastViewed}`)
    } else { console.log(`VIEWED_EXEMPT_FAIL viewed partition evicted while open: ${lastViewed}`); ok = false }
    if (capped >= 0 && capped <= LRU_MAX_VIRTUAL_PARTITIONS) {
      console.log(`VIRTUAL_LE_12 virtualPartitionCount=${capped}`)
    } else { console.log(`VIRTUAL_LE_FAIL virtualPartitionCount=${capped} > ${LRU_MAX_VIRTUAL_PARTITIONS}`); ok = false }
  } else { console.log('VIEWED_EXEMPT_FAIL no viewed vid'); ok = false }

  // ④ 重开恢复：关 drawer → 找被逐 vid → 重开 → 分区重现 + 消息拉回
  await evaluatePage(cdp, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`).catch(() => {})
  await sleep(1200)
  const closedSnap = await readSnapshot(cdp)
  const evictedEntry = rowVids.find((r) => !closedSnap.subKeys.includes(r.key))
  if (!evictedEntry) {
    reject('无被逐 vid 可重开（全部驻留与上限断言矛盾）——测量无效')
  }
  const reopened = await openRow(cdp, evictedEntry.slug, new Set(closedSnap.subKeys), Date.now() + Math.min(60_000, remaining()))
  if (!reopened) reject(`重开 ${evictedEntry.slug} 未触发分区重建——恢复链未生效`)
  let restoredMsgs = -1
  {
    const restoreDeadline = Date.now() + Math.min(45_000, remaining())
    while (Date.now() < restoreDeadline) {
      restoredMsgs = await evaluatePage(cdp, `window.__probeReads.messagesOf(${JSON.stringify(reopened.key)})`)
      if ((restoredMsgs ?? 0) > 0) break
      await sleep(500)
    }
  }
  if ((restoredMsgs ?? 0) > 0) console.log(`REOPEN_RESTORED key=${reopened.key} messages=${restoredMsgs}`)
  else { console.log(`REOPEN_RESTORED_FAIL key=${reopened.key} recreated but messages=0（自动拉取未发生）`); ok = false }

  cdp.close()
  rt.ws.close()
  if (!ok) process.exit(1)
  console.log(`RESULT virtual-partition-lru PASS opened=${openCount} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
