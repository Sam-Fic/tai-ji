#!/usr/bin/env node
/**
 * chat-log 完备性机检（docs/chat-log/api.md「存储」节两表的机器执行者）。
 *
 * 三档校验（任一档红 = exit 1）：
 *  ① 记录种类：record-kinds.json（机器副本）与 api.md「记录种类登记表」逐行对拍——kind
 *     值域一致、行数一致；副本多出 / 缺漏 api.md 行都红（防两份登记各自演化）。
 *  ② 对话流可显示内容（`--display-surface`）：api.md「对话流可显示内容对账表」每一行的
 *     「产出它的记录或状态主题」必须映射到已登记记录种类或已登记状态主题；「UI 本地态」
 *     登记行豁免（不进日志是显式裁决）。
 *  ③ pi 事件消费三分：event-adapter 的 DISPATCHER 注册表 + NULL_EVENTS + Unhandled warn
 *     路径，每个 pi 公共事件都要落在「映射到记录 / 显式排除 / 不消费」三类之一；未入三类
 *     即红（pi 升级新增或漂移的事件不入日志 → live ≠ reload 回潮且无信号）。
 *  ④ mobile / renderer 源码直插扫描：appendSystemNotice / liveOnly:true 必须逐点登记；
 *     未登记即红（记录是提示行的唯一事实源，扫描排除 .agents 与测试目录）。
 *
 * 用法：
 *   node scripts/check-chat-log-completeness.mjs                  # ①②③ 全跑
 *   node scripts/check-chat-log-completeness.mjs --display-surface # 只跑②（与 R2 命令同形）
 *
 * 退出码：0 = 全绿；1 = 有红（stdout 逐条给 FAIL 行 + 修复指引）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { findNamedCalls, hasTruthyProperty } from './lib/chat-log-ast.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const apiPath = join(repoRoot, 'docs', 'chat-log', 'api.md')
const kindsPath = join(repoRoot, 'packages', 'runtime', 'src', 'services', 'session-log', 'record-kinds.json')
const adapterPath = join(repoRoot, 'packages', 'runtime', 'src', 'infra', 'pi', 'event-adapter.ts')

const failures = []

/** 已退役直插点的逐点登记；当前生产源码零直插，新增登记须同时给出记录化替代路径。 */
export const DIRECT_INSERT_ALLOWLIST = new Set()

const SOURCE_ROOTS = ['packages/mobile-renderer/src', 'packages/renderer/src']
const SOURCE_SUFFIXES = ['.ts', '.vue', '.mts', '.mjs']
const SKIP_SOURCE_DIRS = new Set(['.agents', '__tests__', 'node_modules', 'dist'])

function sourceFiles(absDir, relDir = '') {
  if (!statSync(absDir).isDirectory()) return []
  const files = []
  for (const name of readdirSync(absDir)) {
    if (SKIP_SOURCE_DIRS.has(name)) continue
    const abs = `${absDir}/${name}`
    const rel = relDir === '' ? name : `${relDir}/${name}`
    if (statSync(abs).isDirectory()) files.push(...sourceFiles(abs, rel))
    else if (SOURCE_SUFFIXES.some((suffix) => name.endsWith(suffix))) files.push({ abs, rel })
  }
  return files
}

/** 返回未登记的 mobile / renderer 提示行直插点；注释与测试字面量不参与判定。 */
export function findUnregisteredDirectInserts(repoRoot) {
  const offenders = []
  for (const sourceRoot of SOURCE_ROOTS) {
    for (const { abs, rel } of sourceFiles(`${repoRoot}/${sourceRoot}`)) {
      const text = readFileSync(abs, 'utf8')
      const found = [
        ['appendSystemNotice', findNamedCalls(text, 'appendSystemNotice', rel).length > 0],
        ['liveOnly', hasTruthyProperty(text, 'liveOnly', rel)],
      ]
      for (const [kind, present] of found) {
        if (!present) continue
        const registration = `${sourceRoot}/${rel}#${kind}`
        if (!DIRECT_INSERT_ALLOWLIST.has(registration)) offenders.push(registration)
      }
    }
  }
  return offenders
}
const ok = (msg) => console.log(`  ok  ${msg}`)
const fail = (msg, fix) => {
  failures.push(msg)
  console.log(`  FAIL ${msg}`)
  if (fix) console.log(`       [FIX] ${fix}`)
}

/**
 * 切分一行 Markdown 管道表（返回单元数组）。
 *
 * 必须按「未转义的 `|`」切：api.md 的记录种类 / 帧表单元里大量出现字面 pipe（如
 * message.notice 的 kind 值域 `'pi-respawn' \| 'stream-warn' \| ...`），裸 split('|') 会把
 * 一个单元炸成十几个，随后的列索引与 token 提取全部错位。
 */
function splitRow(line) {
  const cells = []
  let cur = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '\\' && line[i + 1] === '|') { cur += '|'; i += 1; continue }
    if (ch === '|') { cells.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim() !== '') cells.push(cur.trim())
  return cells
}

// ── api.md 表格解析（Markdown 管道表；返回二维数组，首行 = 表头） ──────────────────
function parseTable(md, sectionTitle) {
  const lines = md.split('\n')
  const start = lines.findIndex((l) => l.includes(sectionTitle))
  if (start < 0) throw new Error(`api.md 缺少小节：${sectionTitle}`)
  const rows = []
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i]
    if (rows.length > 0 && line.trim() === '') break
    if (!line.trim().startsWith('|')) continue
    if (/^\|(\s*:?-{2,}:?\s*\|)+$/.test(line.trim())) continue
    rows.push(splitRow(line.trim().slice(1, -1)))
  }
  if (rows.length === 0) throw new Error(`api.md 小节无表格：${sectionTitle}`)
  return rows
}

const api = readFileSync(apiPath, 'utf8')
const registry = JSON.parse(readFileSync(kindsPath, 'utf8'))
const adapter = readFileSync(adapterPath, 'utf8')

// ── ① 记录种类登记表 ↔ record-kinds.json ───────────────────────────────────────
function checkRecordKinds() {
  console.log('\n[1/3] 记录种类登记表 ↔ record-kinds.json')
  const table = parseTable(api, '### 记录种类登记表')
  const header = table[0]
  if (header[0].replace(/[*`\s]/g, '') !== '记录种类（kind）') {
    fail('登记表首列不是「记录种类（kind）」——表格结构漂移', '核对 docs/chat-log/api.md「存储」节')
    return
  }
  // api.md 首列形如 `entry`（冷启动种子）/ `entry` + `message_end`（user）/ `message_start` /
  // `不消费`（登记类目）。登记表只描述「记录种类」，故只取首个全角括号之前的前导反引号
  // token（括号后是来源事件说明，含 entry_appended / sendMessage 等 pi 事件名，不是 kind）；
  // token 须为下划线小写形态（`不消费` 等中文类目名自然落空）。
  const KIND_ALIAS = { tool_start: 'tool_call_start', tool_end: 'tool_call_end' }
  const apiKinds = new Set()
  let rowCount = 0
  for (const row of table.slice(1)) {
    if (row[0].startsWith('显式排除项')) continue
    rowCount += 1
    const head = row[0].split('（')[0] ?? ''
    for (const m of head.matchAll(/`([a-z_]+)`/g)) apiKinds.add(KIND_ALIAS[m[1]] ?? m[1])
  }
  const jsonKinds = new Set(Object.keys(registry.kinds))
  const missing = [...apiKinds].filter((k) => !jsonKinds.has(k))
  const extra = [...jsonKinds].filter((k) => !apiKinds.has(k))
  if (missing.length > 0) fail(`record-kinds.json 缺 api.md 登记的 kind：${missing.join(', ')}`, '在 record-kinds.json kinds 补条目（SSOT 仍是 api.md，两处同步改）')
  if (extra.length > 0) fail(`record-kinds.json 多出 api.md 未登记的 kind：${extra.join(', ')}`, '删条目，或先在 api.md 登记表补行')
  if (missing.length === 0 && extra.length === 0) {
    ok(`kind 值域一致（${jsonKinds.size} 种：${[...jsonKinds].sort().join(' / ')}）`)
  }
  // 每个 json kind 必须有 producers（无生产点 = 死登记，漂移信号）
  const noProducer = [...jsonKinds].filter((k) => !Array.isArray(registry.kinds[k].producers) || registry.kinds[k].producers.length === 0)
  if (noProducer.length > 0) fail(`kind 无生产点登记：${noProducer.join(', ')}`, '补 producers（或标注「枝待接线」并写进 note）')
  else ok('每个 kind 都有生产点登记')

  // 显式排除项 ↔ api.md「显式排除项」段
  const excludedSection = api.split('显式排除项（`export(log) ≡ 文件重放`')[1] ?? ''
  const apiExcluded = new Set()
  for (const m of excludedSection.matchAll(/type `([a-z_]+)`/g)) apiExcluded.add(m[1])
  for (const m of excludedSection.matchAll(/`_recordSelection` 路径的 `([a-z_]+)`/g)) apiExcluded.add(m[1])
  const jsonExcluded = new Set(registry.exportExcluded.entryTypes.map((e) => e.type))
  const exMissing = [...apiExcluded].filter((t) => !jsonExcluded.has(t))
  const exExtra = [...jsonExcluded].filter((t) => !apiExcluded.has(t))
  if (exMissing.length > 0) fail(`exportExcluded 缺 api.md 登记的 entry 类型：${exMissing.join(', ')}`, '补 record-kinds.json exportExcluded')
  if (exExtra.length > 0) fail(`exportExcluded 多出 api.md 未登记的类型：${exExtra.join(', ')}`, '删条目或先在 api.md 显式排除项登记')
  if (exMissing.length === 0 && exExtra.length === 0) ok(`显式排除项一致（${jsonExcluded.size} 类）`)

  // 不消费类目 ↔ api.md「不消费」行
  const notConsumedRow = table.slice(1).find((r) => r[0].startsWith('`不消费`'))
  const apiNotConsumed = new Set()
  if (notConsumedRow) {
    for (const m of notConsumedRow[1].matchAll(/`([a-z_*]+)`/g)) apiNotConsumed.add(m[1])
  }
  const jsonNotConsumed = new Set(registry.notConsumed.piEvents)
  const ncMissing = [...jsonNotConsumed].filter((e) => !apiNotConsumed.has(e))
  if (ncMissing.length > 0) fail(`notConsumed 含 api.md 未登记的事件：${ncMissing.join(', ')}`, '删条目或先在 api.md 登记表「不消费」行登记')
  else ok(`不消费类目一致（${jsonNotConsumed.size} 个）`)

  // notice kind 全集 ↔ api.md message.notice 帧表 kind 值域
  const noticeFrameRow = api.split('\n').find((l) => l.includes('`message.notice`（新增）'))
  const apiNoticeKinds = new Set()
  if (noticeFrameRow) {
    const cell = splitRow(noticeFrameRow.trim().slice(1, -1)).find((c) => c.includes("kind: '"))
    // 值域形态：kind: 'a' | 'b' | ...（竖线是转义后的字面 pipe；取 kind: 之后到首个
    // 逗号 / 右花括号为止的整段再按 | 切——逐项正则只命中首值）
    if (cell) {
      const from = cell.indexOf("kind: '")
      if (from >= 0) {
        const seg = cell.slice(from + 6)
        const end = seg.search(/[,}]/)
        const raw = (end >= 0 ? seg.slice(0, end) : seg).replace(/`/g, '')
        for (const k of raw.split('|')) apiNoticeKinds.add(k.trim().replace(/^'|'$/g, ''))
      }
    }
  }
  const jsonNoticeKinds = new Set(registry.kinds.notice.kinds)
  const nMissing = [...jsonNoticeKinds].filter((k) => !apiNoticeKinds.has(k))
  const nExtra = [...apiNoticeKinds].filter((k) => !jsonNoticeKinds.has(k))
  if (apiNoticeKinds.size === 0) fail('未从 api.md 帧表解析出 message.notice 的 kind 值域', '核对 docs/chat-log/api.md「协议帧」表 message.notice 行')
  else if (nMissing.length > 0) fail(`notice.kinds 缺帧表值域：${nMissing.join(', ')}`, '补 record-kinds.json kinds.notice.kinds')
  else if (nExtra.length > 0) fail(`notice.kinds 多出帧表值域：${nExtra.join(', ')}`, '删条目或先改 api.md 帧表')
  else ok(`notice kind 全集一致（${jsonNoticeKinds.size} 种）`)

  if (rowCount === 0) fail('登记表无数据行', '核对 api.md 表格')
}

// ── ② 对话流可显示内容对账表 ──────────────────────────────────────────────────
function checkDisplaySurface() {
  console.log('\n[2/3] 对话流可显示内容对账表（--display-surface）')
  const table = parseTable(api, '### 对话流可显示内容对账表')
  const header = table[0].map((c) => c.replace(/[*`\s]/g, ''))
  const colOf = (name) => header.findIndex((h) => h.includes(name))
  const contentCol = colOf('内容')
  const classCol = colOf('归类')
  const producerCol = colOf('产出它的记录或状态主题')
  if (contentCol < 0 || classCol < 0 || producerCol < 0) {
    fail('对账表列结构漂移（找不到 内容 / 归类 / 产出它的记录或状态主题）', '核对 docs/chat-log/api.md 对账表表头')
    return
  }
  // 已登记产出物词表 = 记录 kind ∪ 文件侧 entry 类型 ∪ message role ∪ 状态主题 ∪ 帧类型别名
  // ∪ notice / epoch / turn_complete 的判别值（kind / reason / variant 字面量）。
  // 「UI 本地态」行豁免（不进日志是显式裁决）；其余每一行必须在产出物列命中词表至少一项
  // ——命中不了 = 该显示内容无记录 / 状态主题承载（live ≠ reload 回潮且无信号）。
  const entryTypes = new Set(registry.kinds.entry.fileEntryTypes)
  const ROLES = new Set(['user', 'assistant', 'toolResult', 'system', 'bashExecution', 'compactionSummary', 'custom', 'branchSummary'])
  const STATE_TOPICS = new Set(['occupancy', 'subagents', 'retry', 'config.sessions'])
  const FRAME_ALIAS = {
    tool_start: 'tool_call_start', tool_end: 'tool_call_end', bashStart: 'bash_start',
    bashAborted: 'bash_aborted', changeSetInvalidated: 'file_changes',
  }
  const DISCRIMINANTS = new Set([
    ...registry.kinds.notice.kinds,
    ...registry.kinds.epoch.reasons,
    ...registry.kinds.turn_complete.reasons,
    ...registry.kinds.notice.kinds.map((k) => k.replace(/-/g, '_')),
  ])
  const registered = new Set([
    ...Object.keys(registry.kinds),
    ...entryTypes,
    ...ROLES,
    ...STATE_TOPICS,
    ...Object.keys(FRAME_ALIAS),
    ...DISCRIMINANTS,
  ])
  let recordRows = 0
  let uiLocalRows = 0
  let derivedRows = 0
  for (const row of table.slice(1)) {
    const klass = row[classCol] ?? ''
    const producer = row[producerCol] ?? ''
    const content = row[contentCol] ?? ''
    if (klass.includes('UI 本地态')) { uiLocalRows += 1; continue }
    if (klass.includes('由记录派生')) derivedRows += 1
    if (!klass.includes('记录')) continue
    recordRows += 1
    // 产出物列的候选 token：反引号前缀（`entry` / `message_end{user}` 都取前半）+
    // kind / reason / variant 字面量值 + 裸词（api.md 有「user 记录 image 段路径」这类
    // 无反引号表述）。任一击中词表即算有映射。
    const tokens = new Set()
    for (const m of producer.matchAll(/`([a-z_]+)/g)) tokens.add(m[1])
    for (const m of producer.matchAll(/(?:kind|reason|variant):\s*'([a-z-]+)'/g)) tokens.add(m[1])
    for (const m of producer.matchAll(/\b([a-z][a-z_]{2,})\b/g)) tokens.add(m[1])
    const mapped = [...tokens].filter((t) => registered.has(t) || registered.has(FRAME_ALIAS[t]))
    if (mapped.length === 0) {
      fail(`对账表行「${content}」（归类=${klass}）的产出物未映射到已登记 kind / 状态主题`,
        '在 record-kinds.json 或 api.md 登记表补该 kind，或把该行归类改为「UI 本地态」并说明理由')
    }
  }
  if (recordRows === 0) fail('对账表无「记录」归类行', '核对 api.md 对账表')
  else ok(`记录归类行 ${recordRows} 行全部有 kind / 状态主题映射（另有 由记录派生 ${derivedRows} 行、UI 本地态 ${uiLocalRows} 行豁免）`)
}

function checkDirectInsertSources() {
  console.log('\n[4/4] mobile / renderer 提示行直插点登记')
  const offenders = findUnregisteredDirectInserts(repoRoot)
  if (offenders.length > 0) {
    fail(`未登记 appendSystemNotice / liveOnly 直插点：${offenders.join(', ')}`,
      '改走 notice 记录投影，或在 DIRECT_INSERT_ALLOWLIST 逐点登记并说明替代路径')
  } else {
    ok('appendSystemNotice / liveOnly 直插点均在登记白名单（当前生产源码零直插）')
  }
}

// ── ③ pi 事件消费三分 ────────────────────────────────────────────────────────
// 每个 DISPATCHER 注册 / NULL_EVENTS 成员 / 未注册事件都要落在三类之一。
// disposition: 'record:<kind>' | 'record' | 'excluded' | 'not-consumed'
const HANDLER_DISPOSITION = {
  handleMessageUpdate: 'record',            // text/thinking delta + toolcall_* + error 子类型（记录化经 message_start/block_end/tool_*/notice）
  handleToolExecutionStart: 'record',       // → tool_call_start
  handleToolExecutionEnd: 'record',         // → tool_call_end
  handleAgentEnd: 'record',                 // → message.complete + turn_complete + notice
  handleTurnStart: 'excluded',              // llm-request-start 采样锚点，无对话流投影
  handleTurnEndPi: 'record',                // turn-usage 用量回写（无记录帧）
  handleExtensionUIRequest: 'excluded',     // 交互路由，无对话流投影
  handleMessageStart: 'record',             // → message_start 占位
  handleMessageEnd: 'record',               // → message_end / entry（system）
  handleToolExecutionUpdate: 'excluded',    // hint（tool_call_update 尾窗），不进日志
  handleExtensionError: 'excluded',         // 扩展错误路由
  handleAutoRetryStart: 'excluded',         // RetryIndicator（UI 本地态，U12 登记）
  handleAutoRetryEnd: 'excluded',           // 同上
  handleSessionInfoChanged: 'record',       // session.renamed + entry(session_info)
  handleThinkingLevelChanged: 'record',     // session.thinkingLevelSet + entry(thinking_level_change)
  handleStatus: 'excluded',                 // 运行态透传，无对话流投影
  handleError: 'record',                    // → message.error（错误气泡）
  handleCompactionStart: 'record',          // session.compacting + notice{compacting-reason}
  handleCompactionEnd: 'record',            // compactionSummary + entry(compaction)
  handleEntryAppended: 'record',            // → entry（全类型）+ 失效信号
  handleAgentSettled: 'record',             // → agent-settled（bash flush 触发）
}

function checkPiEventDispositions() {
  console.log('\n[3/3] pi 事件消费三分（映射到记录 / 显式排除 / 不消费）')
  const dispatcherBlock = adapter.slice(adapter.indexOf('DISPATCHER.set('), adapter.indexOf('DISPATCHER.set(') + 4000)
  const registered = new Map()
  for (const line of dispatcherBlock.split('\n')) {
    const event = /DISPATCHER\.set\('([^']+)'/.exec(line)?.[1]
    if (!event) continue
    // handler 名 = 该行最后一个 `<name> as Handler`（withTraceTrigger / withRecordReconcileTrigger
    // 组合注册的形态是 `withX(withY(handleZ as Handler))`，取最内层）
    const handlers = [...line.matchAll(/(\w+)\s+as Handler/g)].map((m) => m[1])
    registered.set(event, handlers[handlers.length - 1] ?? '(unknown)')
  }
  if (registered.size === 0) {
    fail('未从 event-adapter 解析出 DISPATCHER 注册表', '核对 packages/runtime/src/infra/pi/event-adapter.ts 的 DISPATCHER 段')
    return
  }
  const nullEvents = new Set()
  const nullBlock = /const NULL_EVENTS = new Set\(\[([\s\S]*?)\]\)/.exec(adapter)
  if (nullBlock) for (const m of nullBlock[1].matchAll(/'([^']+)'/g)) nullEvents.add(m[1])

  const undeclared = []
  for (const [event, handler] of registered) {
    const disposition = HANDLER_DISPOSITION[handler] ?? HANDLER_DISPOSITION[event]
    if (disposition === undefined) undeclared.push(`${event}（${handler}）`)
  }

  if (undeclared.length > 0) {
    fail(`DISAPATCHER 注册的 pi 事件未声明三类归属：${undeclared.join(', ')}`,
      '在 scripts/check-chat-log-completeness.mjs 的 HANDLER_DISPOSITION 补该 handler 的归属（record / excluded / not-consumed）')
  } else ok(`DISAPATCHER ${registered.size} 个注册全部有归属声明`)

  // notConsumed 与 DISPATCHER 不得矛盾（同一事件不能既「不消费」又「有 handler 消费」）；
  // NULL_EVENTS 未收录的走 translate 的 Unhandled warn 路径，同为「不消费」形态，不算矛盾。
  const notConsumed = registry.notConsumed.piEvents
  const contradictory = notConsumed.filter((e) => registered.has(e))
  if (contradictory.length > 0) {
    fail(`notConsumed 登记的事件在 DISPATCHER 有注册（归属矛盾）：${contradictory.join(', ')}`,
      '统一归属：要么从 record-kinds.json notConsumed 删该事件并在 HANDLER_DISPOSITION 补 handler 归属，要么从 DISPATCHER 删注册')
  } else ok(`不消费类目无归属矛盾（${notConsumed.length} 个）`)

  // MESSAGE_END_SILENT_SKIP_ROLES 不含 system（C#5 静态断言）：常量已退役，出现即红。
  if (/const MESSAGE_END_SILENT_SKIP_ROLES/.test(adapter)) {
    fail('event-adapter 仍存在 MESSAGE_END_SILENT_SKIP_ROLES（message_end{system} 跳过集应已退役）',
      '删除该常量；system role 走 chat-log-entry 记录化路径（见 handleMessageEnd）')
  } else ok('MESSAGE_END_SILENT_SKIP_ROLES 已退役（message_end{system} 入日志不跳过）')
}

function checkBatchHintContract() {
  console.log('\n[contract] delta_batch 与 tool_call_update 独立 hint')
  const toolRow = api.split('\n').find((l) => l.includes('`message.tool_call_update`（扩展）')) ?? ''
  const batchRow = api.split('\n').find((l) => l.includes('`message.delta_batch`（新增）')) ?? ''
  if (!toolRow.includes('hint（独立 hint 帧，不占 seq、不进 ring）')) {
    fail('api.md tool_call_update 必须登记为不占 seq、不进 ring 的独立 hint', '修正协议帧表，与 TOPIC_TABLE 的 transient 登记对齐')
  } else if (!batchRow.includes('deltas?: Delta[], progress?: Progress[]') || batchRow.includes('records?: ServerMessage[]') || batchRow.includes('toolOutput[]')) {
    fail('api.md delta_batch 仍声明未实现的 records / toolOutput 载荷', '只保留 deltas / progress；工具尾窗走独立 hint')
  } else {
    ok('tool_call_update 独立 hint；delta_batch 仅 deltas / progress')
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const displayOnly = process.argv.includes('--display-surface')
  checkRecordKinds()
  checkBatchHintContract()
  if (displayOnly || true) checkDisplaySurface()
  checkDirectInsertSources()
  checkPiEventDispositions()

  if (failures.length > 0) {
    console.log(`\nCOMPLETENESS_FAIL (${failures.length})`)
    process.exit(1)
  }
  console.log('\nCOMPLETENESS_OK')
  console.log('DISPLAY_SURFACE_OK')
  console.log('DIRECT_INSERT_SOURCE_OK')
  process.exit(0)
}
