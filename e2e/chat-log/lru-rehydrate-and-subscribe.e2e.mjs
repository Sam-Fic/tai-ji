#!/usr/bin/env node
/**
 * e2e/chat-log/lru-rehydrate-and-subscribe.e2e.mjs —— 验收 T9（驱逐后重入 + 统一
 * replaySubscribeReply，缺口① / W7）真机探针。
 *
 * 场景（acceptance.md T9 行）：被主会话 LRU（LRU_MAX_SESSIONS = 8，锚
 * packages/core/src/domain/chat/lru.ts）驱逐的会话切回后从文件尾完整恢复、无重复无丢；
 * 首订与重连走同一回放函数（reply 携带 messages/pathVersion/entries/stateSnapshot 统一
 * 形态 = 命中 replaySubscribeReply 单路径的旁证，E7 轻量订阅 reply 不携带 messages 段）。
 *
 * 前置（验收流程保证，探针不起实例、不杀进程——实例生命周期由调用方管理）：
 *   - dev 实例运行中且 **faux 装配**（verify-taiji §1.1；灌历史每轮消费一个 FauxStep，
 *     调用方响应脚本步数须 ≥ rounds + fill-sessions × fill-rounds）；
 *   - GUI 在场（窗口可见；侧栏会话行可点）。
 *
 * 观测通道（两层事实，各答一半验收断言）：
 *   ① renderer store 真值 = heap-sample 日志行（main 侧 mainLogger 落
 *      <dataDir>/logs/main-<date>.log，meta.messageEntryCounts[sid] = chat store 分区
 *      消息数，packages/renderer/src/boot/heap-observer.ts）。采样只挂事件边界
 *      （session-switch / history-loaded），探针用 session.switch RPC 制造边界，零等待
 *      猜测：每步都以「新 heap-sample 行的 meta 字段」为判据。
 *   ② runtime 文件快照真值 = 探针自持 WS 的 session.subscribe reply（messages 数组带 pi
 *      entry id）。首订（驱逐前）与重订（驱逐后、新 WS 连接）两次 reply 逐 id 比对：
 *      相等 ⇔ 无重复无丢、首尾 id 一致；且两次 reply 都携带 messages+pathVersion 段
 *      （统一回放形态旁证）。
 *      MessageStream 走 virtua 虚拟化，DOM 消息数 ≠ 全量，故不用 DOM 计数。
 *
 * 用法（acceptance.md T9 行）：
 *   node e2e/chat-log/lru-rehydrate-and-subscribe.e2e.mjs --repo .
 *   [--data-dir <dir>] [--cdp-port <port>] [--instance-name <n>] [--rounds 3]
 *   [--fill-sessions 10] [--fill-rounds 1] [--timeout 120000] [--help]
 *
 * 输出：REHYDRATE_OK（逐字）于全部断言过；exit 0 / 1（断言失败）/ 2（用法错误）/
 *       3（拒绝弃测：实例不在 / faux 不可用 / GUI 切不过去——不杀任何进程）。
 *       数据目录与 CDP 端口经 harness resolveProbeInstance 单源解析：缺省
 *       （dev-instance.mjs --print），--data-dir / --cdp-port 成对覆盖（只传其一拒测），
 *       --instance-name 走 verify-taiji 隔离实例派生（优先级最高，P-08-2）。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  connectRuntime,
  connectRendererCdp,
  ensureGuiOnSessionViaLabel,
  waitForSessionComplete,
  parseFlags,
  resolveProbeInstance,
  sleep,
} from '../../scripts/perf-probes/lib/harness.mjs'

const USAGE = `usage: node e2e/chat-log/lru-rehydrate-and-subscribe.e2e.mjs --repo .
  [--data-dir <dir>]        实例数据目录（缺省 = dev-instance.mjs --print 派生；须与 --cdp-port 成对）
  [--cdp-port <port>]       renderer CDP 端口（缺省 = --print 派生；须与 --data-dir 成对）
  [--instance-name <name>]  verify-taiji 隔离实例名（--name 值；优先于 --data-dir/--cdp-port）
  [--rounds <n>]            目标会话灌史轮数（默认 3；每轮 = 1 user + 1 assistant）
  [--fill-sessions <n>]     驱逐用填充会话数（默认 10；必须 > LRU 上限 8）
  [--fill-rounds <n>]       每个填充会话灌史轮数（默认 1）
  [--timeout <ms>]          单轮灌史 / 单次边界等待预算（默认 120000，到期弃测 exit 3）
  [--help]`

const flags = parseFlags()
if (flags.help) { console.log(USAGE); process.exit(0) }

const repoArg = typeof flags.repo === 'string' ? flags.repo : '.'
const repoRoot = path.resolve(process.cwd(), repoArg)
const rounds = Number(flags.rounds ?? 3)
const fillCount = Number(flags['fill-sessions'] ?? 10)
const fillRounds = Number(flags['fill-rounds'] ?? 1)
const timeoutMs = Number(flags.timeout ?? 120000)
/** 主会话 LRU 上限（锚 packages/core/src/domain/chat/lru.ts LRU_MAX_SESSIONS = 8）。 */
const LRU_MAX_SESSIONS = 8

if (!Number.isFinite(rounds) || rounds < 1 || !Number.isFinite(fillRounds) || fillRounds < 1) {
  console.error('[t9] --rounds / --fill-rounds 须为 >=1 的数字'); process.exit(2)
}
if (!Number.isFinite(fillCount) || fillCount <= LRU_MAX_SESSIONS) {
  console.error(`[t9] --fill-sessions 须 > LRU 上限 ${LRU_MAX_SESSIONS}（否则目标会话不会被驱逐）`); process.exit(2)
}

// ── 实例定位（单源解析；--instance-name 隔离实例优先 / --data-dir+--cdp-port 成对覆盖）──────────────────────
/** 实例定位：harness resolveProbeInstance 单源（默认 --print 派生 / 隔离实例 / 成对覆盖，端口禁硬编码）。 */
function resolveInstance () {
  return resolveProbeInstance(repoRoot, {
    instanceName: typeof flags['instance-name'] === 'string' ? flags['instance-name'] : undefined,
    dataDir: typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined,
    cdpPort: typeof flags['cdp-port'] === 'string' ? flags['cdp-port'] : undefined,
  })
}

// ── heap-sample 日志增量读取（offset 断点续读；只认新行，不重扫全文件）────────
/** 逐文件记消费字节位，增量解析新追加的 [heap-sample] 行（行格式 =
 *  `[ISO] [INFO] [heap-sample] renderer heap snapshot at event boundary {…meta…}`）。 */
function makeHeapSampleWatcher (dataDir) {
  const logsDir = path.join(dataDir, 'logs')
  const offsets = new Map()
  /** 已消费样本留痕：多段 waitFor 共用同一增量读取游标，先到的 waitFor 会消费掉
   *  后续谓词才匹配的采样行——若读完即丢，驱逐证据会被填充会话的等待消费掉
   *  （2026-12-13 T9 实测：驱逐发生在填充循环中段，行被填充等待读走后驱逐等待永匹配不到）。
   *  行数极小（事件边界采样），全量留内存无压力。 */
  const seen = []
  function scan () {
    const found = []
    let files = []
    try {
      files = fs.readdirSync(logsDir).filter((f) => /^main-.*\.log(\.\d+)?$/.test(f)).sort()
    } catch { return found }
    for (const f of files) {
      const full = path.join(logsDir, f)
      let size = 0
      try { size = fs.statSync(full).size } catch { continue }
      const from = offsets.get(f) ?? 0
      if (size <= from) continue
      let text = ''
      let fh = -1
      try {
        fh = fs.openSync(full, 'r')
        const buf = Buffer.alloc(size - from)
        fs.readSync(fh, buf, 0, buf.length, from)
        text = buf.toString('utf8')
      } catch { continue } finally { if (fh >= 0) fs.closeSync(fh) }
      offsets.set(f, size)
      for (const line of text.split('\n')) {
        if (!line.includes('[heap-sample]')) continue
        const at = line.indexOf('{')
        if (at < 0) continue
        try {
          found.push({ line, ts: Date.parse(line.slice(1, 25)), meta: JSON.parse(line.slice(at)) })
        } catch { /* 断行/截断行跳过 */ }
      }
    }
    seen.push(...found)
    return found
  }
  /** 轮询直到出现满足 predicate 的新采样行（markMs = 动作前时刻，前置 1s 同秒余量）
   *  或预算到顶返回 null（调用方按前提不满足 exit 3 / 断言失败 exit 1）。匹配域 =
   *  留痕缓冲全量（含先前 waitFor 已消费的行）+ 本次增量。 */
  async function waitFor (predicate, budgetMs, markMs, reason) {
    const deadline = Date.now() + budgetMs
    for (;;) {
      scan()
      const hits = seen.filter((s) => Number.isFinite(s.ts) && s.ts >= markMs - 1000 && predicate(s))
      if (hits.length > 0) return hits[hits.length - 1]
      if (Date.now() > deadline) {
        console.error(`[t9] heap-sample 采样行未在预算 ${budgetMs}ms 内出现（等待条件：${reason}）`)
        return null
      }
      await sleep(400)
    }
  }
  return { waitFor }
}

// ── 驱动原语 ────────────────────────────────────────────────────────────────
/** GUI 侧栏按 label 点切（session.switch RPC 只广播激活信号，renderer 未必真切——
 *  harness ensureGuiOnSession 头注释同款已知坑；heap-sample 边界采样挂在 renderer 侧，
 *  RPC 不产生边界，必须真实点击）。点击后轮询 panel label 到 settle。 */
async function guiSwitchByLabel (cdpClient, label, deadline) {
  const clicked = await cdpClient.send('Runtime.evaluate', {
    expression: `(() => {
      const anchors = [...document.querySelectorAll('[data-testid="default-project-anchor"], [data-testid^="project-anchor-"]')]
      for (const a of anchors) if (a.getAttribute('aria-expanded') === 'false') a.click()
      const rows = [...document.querySelectorAll('.session-item')]
      const hit = rows.find((r) => (r.getAttribute('aria-label') || '').includes(${JSON.stringify(label)}))
      if (hit) { hit.click(); return true }
      return false
    })()`,
    returnByValue: true,
  }).then((r) => r.result?.value).catch(() => false)
  if (!clicked) return false
  while (Date.now() < deadline) {
    const active = await cdpClient.send('Runtime.evaluate', {
      expression: `(document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()`,
      returnByValue: true,
    }).then((r) => String(r.result?.value ?? ''))
    if (active === label) return true
    await sleep(300)
  }
  return false
}

async function createSession (rt, label) {
  const created = await rt.call('session.create', { cwd: repoRoot, label }, 120000).catch((err) => {
    console.error(`[t9] session.create 失败：${err.message}——前提不满足`); process.exit(3)
  })
  const sid = created?.session?.id ?? created?.sessionId ?? ''
  if (!sid) {
    console.error(`[t9] session.create 未返回 id：${JSON.stringify(created).slice(0, 300)}`)
    process.exit(3)
  }
  return sid
}

/** 灌史 N 轮（faux：每轮消费一个 FauxStep）。任一轮超时 = faux 不可用 → exit 3 弃测。 */
async function fillRoundsVia (rt, sid, n, tag) {
  for (let r = 0; r < n; r++) {
    await rt.call('delivery.submit', {
      sessionId: sid,
      content: `t9 filler ${tag} round ${r}: 请原样复述编号 ${r}`,
      clientUuid: `u-${crypto.randomUUID()}`,
    }, 30000).catch((err) => {
      console.error(`[t9] delivery.submit 失败：${err.message}——faux/provider 前提不满足`); process.exit(3)
    })
    const done = await waitForSessionComplete(rt, sid, timeoutMs)
    if (!done) {
      console.error(`[t9] 会话 ${sid} 第 ${r} 轮未在预算内 complete——faux 未装配或步数耗尽，拒绝继续`)
      process.exit(3)
    }
  }
}

function messageIdsOf (reply, tag) {
  const messages = reply?.messages
  if (!Array.isArray(messages)) {
    console.error(`[t9] ${tag} subscribe reply 不携带 messages 段（统一回放形态旁证缺失）`)
    process.exit(1)
  }
  if (reply?.pathVersion === undefined) {
    console.error(`[t9] ${tag} subscribe reply 不携带 pathVersion（文件即日志分支未命中统一回放）`)
    process.exit(1)
  }
  return messages.map((m) => String(m?.id))
}

function assertNoDuplicateIds (ids, tag) {
  if (new Set(ids).size !== ids.length) {
    console.error(`[t9] ${tag} 快照内出现重复消息 id（${ids.length} 条 / 去重 ${new Set(ids).size}）——回放去重失效`)
    process.exit(1)
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
let inst
try {
  inst = resolveInstance()
} catch (err) {
  console.error(`[t9] 实例派生失败：${err.message}——拒绝弃测`); process.exit(3)
}
if (!fs.existsSync(path.join(inst.dataDir, 'runtime.port'))) {
  console.error(`[t9] 实例数据目录无 runtime.port：${inst.dataDir}——dev 实例未运行，拒绝弃测`)
  process.exit(3)
}
const rt = await connectRuntime(inst.dataDir).catch((err) => {
  console.error(`[t9] runtime WS 连接失败：${err.message}——拒绝弃测`); process.exit(3)
})
const cdp = await connectRendererCdp(inst.cdpPort).catch((err) => {
  console.error(`[t9] renderer CDP 连接失败：${err.message}——拒绝弃测`); process.exit(3)
})
console.log(`[t9] connected：dataDir=${inst.dataDir} cdp=${inst.cdpPort}`)
const watch = makeHeapSampleWatcher(inst.dataDir)

// ① 目标会话：建 → 灌史 → 切过去（GUI 真值）→ 等 store 采样取驱逐前基线
const targetLabel = `t9-target-${Date.now().toString(36)}`
const targetSid = await createSession(rt, targetLabel)
console.log(`[t9] target session ${targetSid} (${targetLabel})`)
await fillRoundsVia(rt, targetSid, rounds, 'target')
// 标记先于动作：切换边界采样在 RPC 生效后立即落盘，标记晚于动作会漏掉那份采样
const baselineMark = Date.now()
await rt.call('session.switch', { sessionId: targetSid }, 30000).catch((err) => {
  console.error(`[t9] session.switch 失败：${err.message}——前提不满足`); process.exit(3)
})
if (!(await ensureGuiOnSessionViaLabel(cdp, targetSid, targetLabel))) {
  console.error('[t9] GUI 未切到目标会话——拒绝判定'); process.exit(3)
}
const baselineSample = await watch.waitFor(
  (s) => Number.isFinite(s.meta?.messageEntryCounts?.[targetSid]),
  timeoutMs, baselineMark, `messageEntryCounts[${targetSid.slice(0, 8)}…]（驱逐前基线）`,
)
if (!baselineSample) process.exit(3)
const baselineCount = baselineSample.meta.messageEntryCounts[targetSid]
console.log(`[t9] 驱逐前基线：store 计数 = ${baselineCount}（${rounds} 轮 × 2）`)

// ② 首订快照（探针自持 WS；驱逐前）
const firstIds = messageIdsOf(
  await rt.call('session.subscribe', { sessionId: targetSid }, 30000).catch((err) => {
    console.error(`[t9] 首订失败：${err.message}——前提不满足`); process.exit(3)
  }),
  '首订',
)
assertNoDuplicateIds(firstIds, '首订')
console.log(`[t9] 首订快照：${firstIds.length} 条，pathVersion 段在场`)

// ③ LRU 驱逐：建 K 个填充会话，逐个灌史 + 切换；每个都以「新采样行含该 sid 计数」
//    证明 renderer 真的 hydrate 了分区（没切过去就没分区，驱逐链为空转）。
//    驱逐标记先于整个循环：驱逐可能发生在任一次填充切换的采样上，标记滞后会漏证。
const evictMark = Date.now()
for (let i = 0; i < fillCount; i++) {
  const label = `t9-fill-${i}-${Date.now().toString(36)}`
  const sid = await createSession(rt, label)
  await fillRoundsVia(rt, sid, fillRounds, `fill-${i}`)
  const switchMark = Date.now()
  await rt.call('session.switch', { sessionId: sid }, 30000).catch((err) => {
    console.error(`[t9] 填充会话切换失败：${err.message}`); process.exit(3)
  })
  // RPC 只广播激活信号：补一次真实侧栏点击驱动 renderer 切换（heap-sample 边界在 renderer）
  if (!(await guiSwitchByLabel(cdp, label, Date.now() + 20000))) {
    console.error(`[t9] 填充会话 ${label} GUI 点击切换未生效`); process.exit(3)
  }
  const hydrated = await watch.waitFor(
    (s) => Number.isFinite(s.meta?.messageEntryCounts?.[sid]),
    timeoutMs, switchMark, `填充会话 ${i} 分区建立（messageEntryCounts 含 sid）`,
  )
  if (!hydrated) process.exit(3)
  console.log(`[t9] 填充会话 ${i + 1}/${fillCount} 已 hydrate（store 计数 ${hydrated.meta.messageEntryCounts[sid]}）`)
}

// ④ 驱逐证据：循环后任一采样满足 mainPartitionCount ≤ 8 且目标会话不在簿记内
const evictSample = await watch.waitFor(
  (s) => Number.isFinite(s.meta?.mainPartitionCount)
    && s.meta.mainPartitionCount <= LRU_MAX_SESSIONS
    && s.meta?.messageEntryCounts?.[targetSid] === undefined,
  timeoutMs, evictMark, `驱逐生效（mainPartitionCount ≤ ${LRU_MAX_SESSIONS} 且目标分区被摘除）`,
)
if (!evictSample) {
  console.error('[t9] 未观测到目标会话被驱逐（mainPartitionCount 未降到上限内或目标分区仍在）——驱逐链失效')
  process.exit(1)
}
console.log(`[t9] 驱逐生效：mainPartitionCount=${evictSample.meta.mainPartitionCount}，目标分区已被摘除`)

// ⑤ 重订快照（新 WS 连接 = 「重连」语义字面成立），与首订逐 id 比对
const rt2 = await connectRuntime(inst.dataDir).catch((err) => {
  console.error(`[t9] 重订连接失败：${err.message}`); process.exit(3)
})
const secondIds = messageIdsOf(
  await rt2.call('session.subscribe', { sessionId: targetSid }, 30000).catch((err) => {
    console.error(`[t9] 重订失败：${err.message}——前提不满足`); process.exit(3)
  }),
  '重订',
)
assertNoDuplicateIds(secondIds, '重订')
rt2.ws.close()

if (secondIds.length !== firstIds.length || secondIds.some((id, i) => id !== firstIds[i])) {
  console.error(`[t9] 快照不一致：首订 ${firstIds.length} 条（首 ${firstIds[0]} 末 ${firstIds[firstIds.length - 1]}）`
    + ` vs 重订 ${secondIds.length} 条（首 ${secondIds[0]} 末 ${secondIds[secondIds.length - 1]}）——文件尾恢复缺失/重复`)
  process.exit(1)
}
console.log(`[t9] 重订快照与首订一致：${firstIds.length} 条，首尾 id 一致`)

// ⑥ 切回被逐会话：store 从文件尾重建分区，计数回到基线（无重复无丢的 store 侧事实）
const backMark = Date.now()
await rt.call('session.switch', { sessionId: targetSid }, 30000).catch((err) => {
  console.error(`[t9] 切回失败：${err.message}`); process.exit(3)
})
// RPC 只广播激活信号：补真实侧栏点击驱动 renderer 切换（重入恢复的边界采样在 renderer）
if (!(await guiSwitchByLabel(cdp, targetLabel, Date.now() + 20000))) {
  console.error('[t9] 切回 GUI 点击未生效——拒绝判定'); process.exit(3)
}
const restored = await watch.waitFor(
  (s) => s.meta?.messageEntryCounts?.[targetSid] === baselineCount,
  timeoutMs, backMark, `重入恢复（messageEntryCounts[${targetSid.slice(0, 8)}…] === ${baselineCount}）`,
)
if (!restored) {
  console.error(`[t9] 切回后 store 计数未回到基线 ${baselineCount}——重入恢复失败`)
  process.exit(1)
}
if (!(await ensureGuiOnSessionViaLabel(cdp, targetSid, targetLabel))) {
  console.error('[t9] GUI 未切回目标会话——拒绝判定'); process.exit(3)
}

cdp.close()
rt.ws.close()
console.log('REHYDRATE_OK')
process.exit(0)
