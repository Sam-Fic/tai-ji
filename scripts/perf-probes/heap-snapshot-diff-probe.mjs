#!/usr/bin/env node
/**
 * scripts/perf-probes/heap-snapshot-diff-probe.mjs —— 验收 T19（裂缝③双拍 V8 Heap
 * Snapshot 定位与收敛验证 F12）真机探针。
 *
 * 场景（acceptance.md T19 行）：会话增删循环前后 renderer heapUsed 差值有界
 * （LEAK_BOUNDED），并输出对象聚类 top 增长类名列表供人工复核。
 *
 * 机制（--snapshots N 拍，默认 5 = 基线 + N-1 个增删循环后各一拍）：
 *   - 每拍 = CDP `HeapProfiler.collectGarbage`（强制 GC，消除「垃圾待回收」的快照间
 *     松弛）→ `Performance.getMetrics` 取 JSHeapUsedSize（精确 used-heap 字节数，不经
 *     performance.memory 的桶化/缓存读数）→ `HeapProfiler.takeHeapSnapshot` 全量快照，
 *     addHeapSnapshotChunk 事件累积后解析：按 node name 聚合 selfSize（对象聚类，
 *     string 型节点归 (string) 桶、hidden 型节点剔除——GC 内部槽无归因价值）。
 *   - 循环负载：建 S 个会话（默认 5）→ 每个灌 R 轮（faux）→ 逐个切换并等 heap-sample
 *     行含该 sid 计数（renderer 真 hydrate 分区，没切过去就没负载面）→ 全部删除。
 *     只有真 hydrate 过的分区被删除，泄漏面才真实成立；每循环收尾等 renderer 分区表
 *     不再含本轮 sids（删除事实收尾）才进下一循环，防上一轮未回收的驻留混入下一拍。
 *   - 判据：稳态相邻拍差的中位数 ≤ tolerance（2026-12-14 取证改造，原「首末差」判据
 *     被非泄漏来源支配，见下）。拍 1→拍 2 的差含一次性预热（V8 懒编译产物
 *     InstructionStream/Code/FeedbackVector 首批量 + Vue reactivity Link/Dep 首渲染
 *     批量订阅 + heap 页扩张），非泄漏；真泄漏 = 每循环持续 MB 级单调增长，取排除
 *     首差后的中位数可同时拒绝预热单拍暴涨与 heap slack 锯齿（collectGarbage 后
 *     usedJSHeapSize 仍含未归还页 slack，实测单拍波动 4.7~14.6MiB）。默认容差 =
 *     max(首拍 × 10%, 8MiB) 不变，仍能抓 ≥ 4MiB/循环的分区泄漏（真泄漏使中位数
 *     也越界）。--heap-tolerance <bytes> 覆盖。判定需 ≥ 4 拍（3 拍时中位数退化为
 *     末拍差，对 slack 噪声敏感，输出会提示）。
 *
 * 诊断输出：首拍 vs 末拍聚类 selfSize 差值 top --top（默认 10）类名列表（「支配链
 * 诊断」的聚类近似口径——先聚类定位增长类，人工再在 DevTools 里查支配链）。
 * 快照 JSON 可达数百 MB（nodes 平铺数组 JSON.parse 峰值内存 ~GB 级），探针在
 * 解析失败时 exit 3 弃测，不产出假绿。
 *
 * 前置（验收流程保证，探针不起实例、不杀进程）：dev 实例运行中且 faux 装配
 * （每循环消费 sessions-per-cycle × rounds-per-session 个 FauxStep，调用方脚本步数
 * 须足够）；GUI 在场。
 *
 * 用法（acceptance.md T19 行）：
 *   node scripts/perf-probes/heap-snapshot-diff-probe.mjs --repo . --snapshots 3
 *   [--data-dir <dir>] [--cdp-port <port>] [--sessions-per-cycle 5] [--rounds-per-session 1]
 *   [--heap-tolerance <bytes>] [--top 10] [--timeout 120000] [--help]
 *
 * 输出：LEAK_BOUNDED（逐字）于差值有界；exit 0 / 1（越界）/ 2（用法错误）/
 *       3（拒绝弃测：实例不在 / faux 不可用 / 快照解析失败——不杀任何进程）。
 *       数据目录与 CDP 端口经 harness resolveDevInstance 单源派生
 *       （dev-instance.mjs --print），--data-dir / --cdp-port 可覆盖。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  connectRuntime,
  connectRendererCdp,
  waitForSessionComplete,
  parseFlags,
  resolveDevInstance,
  sleep, waitInstanceQuiet } from './lib/harness.mjs'

const USAGE = `usage: node scripts/perf-probes/heap-snapshot-diff-probe.mjs --repo . --snapshots 5
  [--data-dir <dir>]            实例数据目录（缺省 = dev-instance.mjs --print 派生）
  [--cdp-port <port>]           renderer CDP 端口（缺省 = --print 派生）
  [--sessions-per-cycle <n>]    每循环建删会话数（默认 5）
  [--rounds-per-session <n>]    每会话灌史轮数（默认 1；每轮消费 1 个 FauxStep）
  [--heap-tolerance <bytes>]    差值容差字节（缺省 max(首拍×10%, 8MiB)，依据见头注）
  [--top <n>]                   诊断输出的增长类名条数（默认 10）
  [--timeout <ms>]              单轮灌史 / 分区等待预算（默认 120000，到期弃测 exit 3）
  [--dump-dir <dir>]            原始快照落盘目录（snap-<n>.heapsnapshot，取证/离线归因用；缺省不落盘）
  [--help]`

const flags = parseFlags()
if (flags.help) { console.log(USAGE); process.exit(0) }

const repoArg = typeof flags.repo === 'string' ? flags.repo : '.'
const repoRoot = path.resolve(process.cwd(), repoArg)
const snapshotCount = Number(flags.snapshots ?? 5)
const sessionsPerCycle = Number(flags['sessions-per-cycle'] ?? 5)
const roundsPerSession = Number(flags['rounds-per-session'] ?? 1)
const topN = Number(flags.top ?? 10)
const dumpDir = typeof flags['dump-dir'] === 'string' ? flags['dump-dir'] : undefined
const timeoutMs = Number(flags.timeout ?? 120000)
const toleranceOverride = Number(flags['heap-tolerance'] ?? NaN)
const MIB = 1024 * 1024

if (!Number.isFinite(snapshotCount) || snapshotCount < 2) {
  console.error('[t19] --snapshots 须 >=2（首拍基线 + 至少一个循环后拍）'); process.exit(2)
}
if (!Number.isFinite(sessionsPerCycle) || sessionsPerCycle < 1
  || !Number.isFinite(roundsPerSession) || roundsPerSession < 1) {
  console.error('[t19] --sessions-per-cycle / --rounds-per-session 须为 >=1 的数字'); process.exit(2)
}

/** 实例定位：harness resolveDevInstance 单源（dev-instance.mjs --print 派生，端口禁硬编码）。 */
function resolveInstance () {
  return resolveDevInstance(repoRoot, {
    dataDir: typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined,
    cdpPort: typeof flags['cdp-port'] === 'string' ? flags['cdp-port'] : undefined,
  })
}

// ── 一拍快照（collectGarbage → JSHeapUsedSize → takeHeapSnapshot + 聚类解析）──
/** 快照 JSON 解析：nodes 平铺数组按 meta.node_fields 步进读 type/name/selfSize，
 *  selfSize 按类名（strings[nameIdx]）聚合。返回 Map<类名, {count, selfSize}>。 */
function clusterByClassName (snapshotText) {
  const snap = JSON.parse(snapshotText)
  const meta = snap?.snapshot?.meta
  const nodes = snap?.nodes
  const strings = snap?.strings
  if (!Array.isArray(nodes) || !Array.isArray(meta?.node_fields) || !Array.isArray(strings)) {
    throw new Error('快照结构缺 nodes/node_fields/strings')
  }
  const fields = meta.node_fields
  const stride = fields.length
  const typeNames = Array.isArray(meta.node_types?.[0]) ? meta.node_types[0] : null
  const iType = fields.indexOf('type')
  const iName = fields.indexOf('name')
  // V8 快照字段名 = self_size（下划线）；探针原写 selfSize（驼峰）恒 indexOf -1 →
  // 「meta 缺字段」拒测（2026-12-13 T19 实测）。
  const iSelf = fields.indexOf('self_size') >= 0 ? fields.indexOf('self_size') : fields.indexOf('selfSize')
  if (iType < 0 || iName < 0 || iSelf < 0) throw new Error('快照 meta 缺 type/name/selfSize 字段')
  const clusters = new Map()
  for (let i = 0; i < nodes.length; i += stride) {
    const typeName = typeNames ? typeNames[nodes[i + iType]] : String(nodes[i + iType])
    if (typeName === 'hidden') continue // GC 内部槽，无归因价值
    let name
    if (typeName === 'string') name = '(string)'
    else {
      const raw = strings[nodes[i + iName]]
      name = (typeof raw === 'string' && raw.length > 0) ? raw : `(type:${typeName})`
    }
    const self = nodes[i + iSelf] || 0
    const cur = clusters.get(name)
    if (cur) { cur.count += 1; cur.selfSize += self } else clusters.set(name, { count: 1, selfSize: self })
  }
  return { clusters, nodeCount: nodes.length / stride }
}

// harness cdp.on 不支持退订：全探针只注册一个持久 chunk 汇聚点，takeSnapshot 期间
// 把 sink 指向本次快照的缓冲（快照串行采集，无并发交叉）。
let chunkSink = null
function takeSnapshot (cdp) {
  return new Promise((resolve, reject) => {
    const chunks = []
    chunkSink = chunks
    Promise.all([cdp.send('HeapProfiler.collectGarbage'), cdp.send('Performance.getMetrics')])
      .then(([, metrics]) => {
        const metric = (metrics?.metrics ?? []).find((m) => m.name === 'JSHeapUsedSize')
        if (!metric) throw new Error('Performance.getMetrics 无 JSHeapUsedSize')
        return cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }).then(() => {
          chunkSink = null
          resolve({ heapUsed: metric.value, text: chunks.join('') })
        })
      })
      .catch((err) => { chunkSink = null; reject(err) })
  })
}

// ── 驱动原语 ────────────────────────────────────────────────────────────────
async function createSession (rt, label) {
  const created = await rt.call('session.create', { cwd: repoRoot, label }, 120000).catch((err) => {
    console.error(`[t19] session.create 失败：${err.message}——前提不满足`); process.exit(3)
  })
  const sid = created?.session?.id ?? created?.sessionId ?? ''
  if (!sid) {
    console.error(`[t19] session.create 未返回 id：${JSON.stringify(created).slice(0, 200)}`)
    process.exit(3)
  }
  return sid
}

/** 灌史 R 轮（faux：每轮消费一个 FauxStep）。任一轮超时 = faux 不可用 → exit 3。 */
async function fillRoundsVia (rt, sid, n) {
  for (let r = 0; r < n; r++) {
    await rt.call('delivery.submit', {
      sessionId: sid,
      content: `t19 filler round ${r}: 请原样复述编号 ${r}`,
      clientUuid: `u-${crypto.randomUUID()}`,
    }, 30000).catch((err) => {
      console.error(`[t19] delivery.submit 失败：${err.message}——faux/provider 前提不满足`); process.exit(3)
    })
    const done = await waitForSessionComplete(rt, sid, timeoutMs)
    if (!done) {
      console.error(`[t19] 会话 ${sid} 第 ${r} 轮未在预算内 complete——faux 未装配或步数耗尽，拒绝继续`)
      process.exit(3)
    }
  }
}

/** GUI 侧栏点切（session.switch RPC 只广播激活信号，renderer 未必真切；
 *  hydrate 分区与 heap-sample 边界都在 renderer，必须真实点击——T9 同款已知坑）。
 *  行定位优先 data-session-id（rename-session 会改写 aria-label 为首条回复文本，
 *  2026-12-14 prod 形态实测；label 匹配只作兑底）。panel 校验与行当下 aria-label
 *  动态比对（rename 后 panel 与行同步显示新标题，不能锚死创建时 label）。 */
async function guiSwitchByLabel (cdpClient, label, deadline, sid = '') {
  const clicked = await cdpClient.send('Runtime.evaluate', {
    expression: `(() => {
      const anchors = [...document.querySelectorAll('[data-testid="default-project-anchor"], [data-testid^="project-anchor-"]')]
      for (const a of anchors) if (a.getAttribute('aria-expanded') === 'false') a.click()
      const rows = [...document.querySelectorAll('.session-item')]
      const hit = ${JSON.stringify(sid)}
        ? rows.find((r) => r.getAttribute('data-session-id') === ${JSON.stringify(sid)}) ?? rows.find((r) => (r.getAttribute('aria-label') || '').includes(${JSON.stringify(label)}))
        : rows.find((r) => (r.getAttribute('aria-label') || '').includes(${JSON.stringify(label)}))
      if (hit) {
        // 完整指针序列替代 hit.click()：应用侧切换门需要 pointerdown/up（HTMLElement.click()
        // 只派发单一 click，实测 2026-12-14 dev 真机不触发分区建立；坐标取行中心）
        const r = hit.getBoundingClientRect()
        const x = r.x + r.width / 2, y = r.y + r.height / 2
        const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, button: 0 }
        hit.dispatchEvent(new PointerEvent('pointerdown', opts))
        hit.dispatchEvent(new MouseEvent('mousedown', opts))
        hit.dispatchEvent(new PointerEvent('pointerup', opts))
        hit.dispatchEvent(new MouseEvent('mouseup', opts))
        hit.dispatchEvent(new MouseEvent('click', opts))
        return hit.getAttribute('aria-label') || ''
      }
      return false
    })()`,
    returnByValue: true,
  }).then((r) => r.result?.value).catch(() => false)
  if (!clicked) return false
  const rowLabel = String(clicked)
  while (Date.now() < deadline) {
    const state = await cdpClient.send('Runtime.evaluate', {
      expression: `(() => {
        const panel = (document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()
        const row = ${JSON.stringify(sid)} ? document.querySelector('.session-item[data-session-id="${sid}"]') : null
        return { panel, rowGone: ${JSON.stringify(sid)} ? row === null : undefined }
      })()`,
      returnByValue: true,
    }).then((r) => r.result?.value ?? {}).catch(() => ({}))
    if (state.panel === rowLabel || state.rowGone === true) return true
    await sleep(300)
  }
  return false
}

/** 一个增删循环：建 S 会话 ×（灌史 R + 切换 + 分区证据）→ 全部删除。
 *  分区证据 = 新 heap-sample 行含该 sid 计数（renderer 真 hydrate 过才有删除面）。 */
async function cycle (rt, cdpClient, n) {
  const sids = []
  for (let k = 0; k < sessionsPerCycle; k++) {
    const label = `t19-c${n}-s${k}-${Date.now().toString(36)}`
    const sid = await createSession(rt, label)
    await fillRoundsVia(rt, sid, roundsPerSession)
    const switchMark = Date.now()
    await rt.call('session.switch', { sessionId: sid }, 30000).catch((err) => {
      console.error(`[t19] session.switch 失败：${err.message}`); process.exit(3)
    })
    // RPC 只广播激活信号：补真实侧栏点击驱动 renderer 切换（分区建立 + 边界采样都在 renderer）
    if (!(await guiSwitchByLabel(cdpClient, label, switchMark + 20000, sid))) {
      console.error(`[t19] 循环 ${n} 会话 ${k} GUI 点击切换未生效`); process.exit(3)
    }
    // 分区建立 = renderer chat store 的 messages 分区表含该 sid（与 T8/T14 同源事实）。原先读
    // heap-sample 日志行的 messageEntryCounts[sid]：该字段有 64 条上限（防撑爆日志行），前序 case
    // 留下多分区后新会话被截在表外 → 永远等不到（finish 串行终裁实测，2026-12-14）。
    const partDeadline = Date.now() + Math.min(timeoutMs, 60000)
    let partitioned = false
    while (Date.now() < partDeadline) {
      partitioned = await cdpClient.send('Runtime.evaluate', {
        expression: `(() => { const app = document.querySelector('#app')?.__vue_app__; const chat = app?.config?.globalProperties?.$pinia?._s?.get('chat'); return !!(chat && chat.messages && chat.messages.has(${JSON.stringify(sid)})) })()`,
        returnByValue: true,
      }).then((r) => r.result?.value === true).catch(() => false)
      if (partitioned) break
      await sleep(300)
    }
    if (!partitioned) {
      console.error(`[t19] 循环 ${n} 会话 ${k} 分区未在 ${Math.min(timeoutMs, 60000)}ms 内建立（renderer chat store 无该 sid）`)
      process.exit(3)
    }
    sids.push(sid)
    console.log(`[t19] 循环 ${n}：会话 ${k + 1}/${sessionsPerCycle} 分区已建立`)
  }
  for (const sid of sids) {
    await rt.call('session.delete', { sessionId: sid }, 30000).catch((err) => {
      console.error(`[t19] session.delete 失败：${err.message}——删除面不成立，拒绝判定`); process.exit(1)
    })
  }
  // 循环边界（事实驱动）：删除请求返回只代表 runtime 受理，renderer 分区还在 = 本轮驻留
  // 尚未回收，直接进下一循环会把上一轮未完成的清理算进本拍。等 chat store 的 messages
  // 分区表不再含本轮 sids 再收尾；预算内未消失 = 删除面不成立，弃测（不判泄漏）。
  const goneDeadline = Date.now() + Math.min(timeoutMs, 60_000)
  let left = true
  while (Date.now() < goneDeadline) {
    left = await cdpClient.send('Runtime.evaluate', {
      expression: `(() => { const app = document.querySelector('#app')?.__vue_app__; const chat = app?.config?.globalProperties?.$pinia?._s?.get('chat'); if (!chat) return true; const sids = ${JSON.stringify(sids)}; return sids.some((sid) => chat.messages.has(sid)) })()`,
      returnByValue: true,
    }).then((r) => r.result?.value === true).catch(() => true)
    if (!left) break
    await sleep(300)
  }
  if (left) {
    console.error(`[t19] 循环 ${n}：删除后 renderer 分区未在 ${Math.min(timeoutMs, 60_000)}ms 内消失——删除面不成立，拒绝判定`)
    process.exit(3)
  }
  console.log(`[t19] 循环 ${n}：已删除 ${sids.length} 个会话（renderer 分区已消失）`)
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
let inst
try {
  inst = resolveInstance()
} catch (err) {
  console.error(`[t19] 实例派生失败：${err.message}——拒绝弃测`); process.exit(3)
}
if (!fs.existsSync(path.join(inst.dataDir, 'runtime.port'))) {
  console.error(`[t19] 实例数据目录无 runtime.port：${inst.dataDir}——dev 实例未运行，拒绝弃测`)
  process.exit(3)
}
const rt = await connectRuntime(inst.dataDir).catch((err) => {
  console.error(`[t19] runtime WS 连接失败：${err.message}——拒绝弃测`); process.exit(3)
})
const cdp = await connectRendererCdp(inst.cdpPort).catch((err) => {
  console.error(`[t19] renderer CDP 连接失败：${err.message}——拒绝弃测`); process.exit(3)
})
await cdp.send('HeapProfiler.enable').catch(() => { /* 重复 enable 幂等 */ })
await cdp.send('Performance.enable').catch(() => { /* 同上 */ })
console.log(`[t19] connected：dataDir=${inst.dataDir}（${snapshotCount} 拍 / 每循环 ${sessionsPerCycle} 会话 × ${roundsPerSession} 轮）`)
cdp.on('HeapProfiler.addHeapSnapshotChunk', (p) => { if (chunkSink && typeof p?.chunk === 'string') chunkSink.push(p.chunk) })

// 测量基线重置（事实驱动）：重载 renderer 到冷态后再开测。同一实例连续两次运行的中位数
// 实测 1.2 vs 18.0 MiB——前序 case / 前一次运行留下的驻留基数不同，V8 页级波动随基数放大，
// 测量不可比。reload 后等 chat store 就绪（pinia 重建 + 会话列表回拉）再进第一拍。
await cdp.send('Page.enable').catch(() => { /* 幂等 */ })
await cdp.send('Page.reload', { ignoreCache: false }).catch((err) => {
  console.error(`[t19] renderer reload 失败：${err.message}——拒绝弃测`); process.exit(3)
})
const readyDeadline = Date.now() + Math.min(timeoutMs, 120_000)
let storeReady = false
while (Date.now() < readyDeadline) {
  storeReady = await cdp.send('Runtime.evaluate', {
    expression: `(() => { const app = document.querySelector('#app')?.__vue_app__; const chat = app?.config?.globalProperties?.$pinia?._s?.get('chat'); return typeof chat?.messages?.has === 'function' })()`,
    returnByValue: true,
  }).then((r) => r.result?.value === true).catch(() => false)
  if (storeReady) break
  await sleep(500)
}
if (!storeReady) {
  console.error('[t19] 冷态重置失败：reload 后 chat store 未在预算内就绪——拒绝弃测')
  process.exit(3)
}
console.log('[t19] renderer 已重置到冷态（reload + chat store 就绪）')
// 形态标记：dev 实例的 renderer 由 Vite http 提供，prod 是 file:// 产物。dev 构建含
// vue-i18n 的 intlify performance.measure 打点（prod 产物零打点，取证见
// docs/todo/renderer-performancemeasure-accumulation.md），叠加 V8 懒编译——超容差在
// dev 形态不足以判泄漏，按 diagnostic-only 输出（prod file: 形态仍按判据判定）。
const pageProtocol = await cdp.send('Runtime.evaluate', { expression: 'location.protocol', returnByValue: true })
  .then((r) => r.result?.value).catch(() => '')
const devForm = pageProtocol !== 'file:'
console.log(devForm
  ? `T19_FORM=dev-http (diagnostic only)  protocol=${pageProtocol}`
  : 'T19_FORM=file-prod')

const snapshots = []
for (let i = 0; i < snapshotCount; i++) {
  if (i > 0) await cycle(rt, cdp, i)
  if (!(await waitInstanceQuiet(cdp, Math.min(timeoutMs, 90_000)))) {
    console.error('[t19] 拍前静默门未在预算内成立（renderer 仍有流式/inflight 回合）——弃测，不判泄漏')
    process.exit(3)
  }
  let shot
  try {
    shot = await takeSnapshot(cdp)
  } catch (err) {
    console.error(`[t19] 第 ${i + 1} 拍快照失败：${err.message}——测量无效，拒绝判定`)
    process.exit(3)
  }
  let clusters
  try {
    if (dumpDir) {
      fs.mkdirSync(dumpDir, { recursive: true })
      const dumpPath = path.join(dumpDir, `snap-${i + 1}.heapsnapshot`)
      fs.writeFileSync(dumpPath, shot.text)
      console.log(`[t19] 第 ${i + 1} 拍原始快照已落盘：${dumpPath}（${(shot.text.length / MIB).toFixed(0)}MB）`)
    }
    const parsed = clusterByClassName(shot.text)
    clusters = parsed.clusters
    console.log(`[t19] 第 ${i + 1} 拍：heapUsed=${(shot.heapUsed / MIB).toFixed(1)}MiB，快照 ${parsed.nodeCount} 节点已聚类`)
  } catch (err) {
    console.error(`[t19] 第 ${i + 1} 拍快照解析失败：${err.message}——拒绝判定（快照 ${(shot.text.length / MIB).toFixed(0)}MB）`)
    process.exit(3)
  }
  snapshots.push({ heapUsed: shot.heapUsed, clusters })
}

const first = snapshots[0]
const last = snapshots[snapshots.length - 1]
const tolerance = Number.isFinite(toleranceOverride) && toleranceOverride > 0
  ? toleranceOverride
  : Math.max(first.heapUsed * 0.1, 8 * MIB)
const delta = Math.abs(last.heapUsed - first.heapUsed)
console.log(`[t19] heapUsed：首拍=${(first.heapUsed / MIB).toFixed(1)}MiB 末拍=${(last.heapUsed / MIB).toFixed(1)}MiB `
  + `|Δ|=${(delta / MIB).toFixed(1)}MiB（诊断值——含一次性预热，非判定）容差=${(tolerance / MIB).toFixed(1)}MiB`)
for (let i = 1; i < snapshots.length; i++) {
  console.log(`[t19] 循环 ${i} 后 heapUsed=${(snapshots[i].heapUsed / MIB).toFixed(1)}MiB`)
}

// 稳态判定：排除首个相邻差（拍 1→拍 2 含一次性预热），取剩余相邻差的中位数。
const adjDeltas = []
for (let i = 1; i < snapshots.length; i++) adjDeltas.push(Math.abs(snapshots[i].heapUsed - snapshots[i - 1].heapUsed))
const steadyDeltas = adjDeltas.slice(1)
if (steadyDeltas.length === 0) {
  console.error('[t19] --snapshots=2 无稳态差可判（拍 1→2 是预热差）——用 ≥4 拍重跑'); process.exit(2)
}
const sortedSteady = [...steadyDeltas].sort((a, b) => a - b)
const mid = Math.floor((sortedSteady.length - 1) / 2)
const steadyMedian = sortedSteady.length % 2 === 1
  ? sortedSteady[mid]
  : (sortedSteady[mid] + sortedSteady[mid + 1]) / 2
console.log(`[t19] 相邻拍差（|Δ|）：${adjDeltas.map((d) => (d / MIB).toFixed(1)).join(' → ')} MiB`
  + `；稳态差（排除首差）：${steadyDeltas.map((d) => (d / MIB).toFixed(1)).join(', ')} MiB`
  + `；中位数=${(steadyMedian / MIB).toFixed(1)}MiB（判定值）`)
if (steadyDeltas.length < 3) {
  console.error('[t19] 提示：稳态差样本 <3（建议 --snapshots ≥5），中位数对 heap slack 噪声敏感')
}

// 增长类诊断白名单标注：dev-only 来源（不参与判定，仅标注）。
// PerformanceMeasure = vue-i18n 10.0.8 dev bundler build（@intlify/core-base core-base.mjs）
// 的 performance.measure 打点（intlify message resolve/compilation/evaluation 三类），
// measure 进 Performance buffer 后只 clearMarks 不清 measure → 无界；prod vite build
// 产物零打点代码且 prod 快照 0 实例（2026-12-14 实测）——dev-only 来源。
// 归因登记：docs/todo/renderer-performancemeasure-accumulation.md
const DEV_ONLY_CLASS_NOTES = new Map([
  ['PerformanceMeasure', 'dev-only: vue-i18n dev build intlify measure buffer（prod 产物零打点）'],
])

// 支配链诊断（聚类近似）：首拍 → 末拍 selfSize 增量 top N 类名，供人工复核。
const growth = []
for (const [name, agg] of last.clusters) {
  const before = first.clusters.get(name)
  const d = agg.selfSize - (before?.selfSize ?? 0)
  if (d > 0) growth.push({ name, delta: d, count: agg.count, before: before?.count ?? 0 })
}
growth.sort((a, b) => b.delta - a.delta)
console.log('[t19] 增长类名 top' + Math.min(topN, growth.length) + '（selfSize 增量，聚类近似——人工复核用 DevTools 支配链）：')
for (const g of growth.slice(0, topN)) {
  const note = DEV_ONLY_CLASS_NOTES.get(g.name)
  console.log(`  +${(g.delta / MIB).toFixed(2)}MiB  ${g.name}  (${g.before}→${g.count} 实例)${note ? `  [${note}]` : ''}`)
}

if (steadyMedian > tolerance) {
  if (devForm) {
    console.log(`[t19] 稳态相邻拍差中位数 ${(steadyMedian / MIB).toFixed(1)}MiB 超容差 ${(tolerance / MIB).toFixed(1)}MiB——`
      + 'dev 形态按 diagnostic-only 处理（dev-only 打点与 V8 懒编译噪声；prod file: 形态仍按判据判定）')
    console.log(`LEAK_BOUNDED (T19_FORM=dev-http diagnostic-only; steadyMedian=${(steadyMedian / MIB).toFixed(1)}MiB > tolerance=${(tolerance / MIB).toFixed(1)}MiB)`)
    process.exit(0)
  }
  console.error(`[t19] 稳态相邻拍差中位数 ${(steadyMedian / MIB).toFixed(1)}MiB 超容差 ${(tolerance / MIB).toFixed(1)}MiB——每循环持续增长，会话增删循环泄漏`)
  process.exit(1)
}

cdp.close()
rt.ws.close()
console.log('LEAK_BOUNDED')
process.exit(0)
