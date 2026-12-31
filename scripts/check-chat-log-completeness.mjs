#!/usr/bin/env node
/**
 * chat-log 完备性机检（C-state-24 执行者；filelog-retire 后的机检目标 = file-log 侧等价
 * 完备性，机器副本 record-kinds.json 随 session-log 目录退役，登记 SSOT = docs/chat-log-filelog/api.md）。
 *
 * 校验段（任一红 = exit 1）：
 *  ① entry 类型全集三方对账：docs/chat-log-filelog/api.md「entry 类型登记」表 ↔ core reducer
 *     case 全集（apply-entry.ts dispatchEntry / dispatchMessageEntry）↔ 确认路径（尾读直通
 *     分类 tail-reader-scan.ts + 配对谓词 tail-reader-frame.ts）——未映射即红；
 *  ② 提示/失效帧类型集合：notice kind 值域（shared protocol message.notice 行，wire SSOT）
 *     ↔ core notice-record 投影词表；构造侧 ChatNoticeRecordPayload 从 protocol 派生（不手抄
 *     词表，漂移由 shared typecheck 拦截），机检断言该派生关系在场；失效帧（file_changes /
 *     changeSetInvalidated）在场；
 *  ③ 对话流可显示内容（`--display-surface`）：docs/chat-log-filelog/api.md 对账表 32 行逐行
 *     映射到五类新载体（持久层 / 在途段 / 提示记录 / 状态主题 / UI 本地态），与原运行
 *     docs/chat-log/api.md 对账表行数对拍（32 = 32）；UI 本地态行逐条列名；
 *  ④ pi 事件消费三分：event-adapter 的 DISPATCHER 注册表每个 pi 公共事件落在
 *     「映射到记录 / 显式排除 / 不消费」三类之一；pi 升级新增或漂移的事件即红；
 *  ⑤ mobile / renderer 源码直插扫描：appendSystemNotice / liveOnly 逐点登记；
 *  ⑥ 会话事实唯一持久化落点（G2）：runtime 任务根内零「事实正文」的第二持久化写点——
 *     落盘写点全部在非事实 sink 底册登记，会话域零 append 模式写点（B6-1）。
 *
 * 用法：
 *   node scripts/check-chat-log-completeness.mjs                  # ①②③④⑤⑥ 全跑
 *   node scripts/check-chat-log-completeness.mjs --display-surface # 只跑③（与 F-R2 命令同形）
 *
 * 退出码：0 = 全绿；1 = 有红（stdout 逐条给 FAIL 行 + 修复指引）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { findNamedCalls, hasTruthyProperty } from './lib/chat-log-ast.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const filelogApiPath = join(repoRoot, 'docs', 'chat-log-filelog', 'api.md')
const legacyApiPath = join(repoRoot, 'docs', 'chat-log', 'api.md')
const adapterPath = join(repoRoot, 'packages', 'runtime', 'src', 'infra', 'pi', 'event-adapter.ts')
const applyEntryPath = join(repoRoot, 'packages', 'core', 'src', 'domain', 'chat', 'apply-entry.ts')
const protocolPath = join(repoRoot, 'packages', 'shared', 'src', 'protocol.ts')
const tailReaderFramePath = join(repoRoot, 'packages', 'runtime', 'src', 'services', 'session', 'tail-reader-frame.ts')
const noticeRecordPath = join(repoRoot, 'packages', 'core', 'src', 'domain', 'chat', 'effects', 'notice-record.ts')
const chatNoticePath = join(repoRoot, 'packages', 'shared', 'src', 'chat-notice.ts')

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
export function findUnregisteredDirectInserts(root) {
  const offenders = []
  for (const sourceRoot of SOURCE_ROOTS) {
    for (const { abs, rel } of sourceFiles(`${root}/${sourceRoot}`)) {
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
 * 切分一行 Markdown 管道表（返回单元数组）。必须按「未转义的 `|`」切：api.md 表格单元里
 * 大量出现字面 pipe（转义 `\|`），裸 split('|') 会把一个单元炸成十几个。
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

const filelogApi = readFileSync(filelogApiPath, 'utf8')
const legacyApi = readFileSync(legacyApiPath, 'utf8')
const adapter = readFileSync(adapterPath, 'utf8')
const applyEntry = readFileSync(applyEntryPath, 'utf8')
const protocol = readFileSync(protocolPath, 'utf8')
const tailReaderFrame = readFileSync(tailReaderFramePath, 'utf8')
const noticeRecord = readFileSync(noticeRecordPath, 'utf8')
const chatNotice = readFileSync(chatNoticePath, 'utf8')

// ── ① entry 类型全集三方对账 ─────────────────────────────────────────────────
// SSOT = docs/chat-log-filelog/api.md「entry 类型登记」表（pi SessionEntry 11 种联合 +
// session header 共 12 种 type）。三方：表 ↔ reducer case ↔ 确认路径。
// message entry 细分 role（user / assistant / toolResult / system / bashExecution /
// compactionSummary / custom / branchSummary）在 reducer 侧由 dispatchMessageEntry 按 role
// 分派，对账 = 各 role 在 reducer 侧有 case（或显式 no-op 注释）。
const ENTRY_TYPES_EXPECTED = new Set([
  'session', 'message', 'custom_message', 'custom', 'compaction', 'label',
  'model_change', 'thinking_level_change', 'session_info', 'context_edit',
  'branch_summary', 'usage',
])

// reducer 侧 dispatchEntry 的显式 case（apply-entry.ts）；default = thinking_level_change /
// session_info / pi 未来新增 → no-op（注释明示）。
const REDUCER_ENTRY_CASES = new Set(['message', 'compaction', 'model_change', 'branch_summary', 'custom_message', 'custom', 'label', 'usage', 'context_edit'])

// api.md 登记表行核对（防 SSOT 表漂移）
function checkApiEntryTable() {
  const table = parseTable(filelogApi, '### entry 类型登记')
  const apiTypes = new Set()
  for (const row of table.slice(1)) {
    const m = /`([a-z_]+)`/.exec(row[0] ?? '')
    if (m) apiTypes.add(m[1])
  }
  const missingInApi = [...ENTRY_TYPES_EXPECTED].filter((t) => !apiTypes.has(t))
  const extraInApi = [...apiTypes].filter((t) => !ENTRY_TYPES_EXPECTED.has(t))
  if (missingInApi.length > 0) fail(`api.md entry 登记表缺类型：${missingInApi.join(', ')}`, '核对 docs/chat-log-filelog/api.md「entry 类型登记」表与 session-manager.d.ts 联合')
  else if (extraInApi.length > 0) fail(`api.md entry 登记表多出类型：${extraInApi.join(', ')}`, '删除行或先核对 pi SessionEntry 联合（session-manager.d.ts:128）')
  else ok(`api.md 登记表类型全集一致（${apiTypes.size} 种：${[...apiTypes].sort().join(' / ')}）`)
}

// reducer case 全集：dispatchEntry 的 switch case + 显式 no-op（custom / label / usage /
// context_edit 是有 case 的 no-op；thinking_level_change / session_info 走 default no-op
// ——default 注释明示，机检锚定 default 分支注释里的词表）
function checkReducerEntryCases() {
  for (const t of REDUCER_ENTRY_CASES) {
    if (!new RegExp(`case '${t}':`).test(applyEntry)) {
      fail(`reducer 缺 entry case：${t}`, '在 apply-entry.ts dispatchEntry 补 case（有派生视图或显式 no-op）')
    }
  }
  const defaultNoopAnchored = /未建模 entry 类型（thinking_level_change \/ session_info/.test(applyEntry)
  if (!defaultNoopAnchored) {
    fail('reducer default 分支未明示 no-op 词表（thinking_level_change / session_info）',
      '在 apply-entry.ts dispatchEntry default 分支保留词表注释（未建模类型 no-op 的显式声明）')
  } else ok('reducer case 全集对齐（9 显式 case + default no-op 词表锚定）')
}

// 确认路径：非消息类行的直通确认 = 尾读器对未配对行统一发 message.entry_appended
//（send 点在场）；custom_message 摘要配对谓词按 {customType, content}；bashExecution /
// 四 role 配对在 frameRoleAndDigest。类型名不出现在扫描分类（未配对即直通是结构性保证），
// 机检锚定三个结构点。
function checkConfirmationPath() {
  const readerSrc = readFileSync(join(repoRoot, 'packages', 'runtime', 'src', 'services', 'session', 'tail-reader.ts'), 'utf8')
  if (!readerSrc.includes("'message.entry_appended'")) {
    fail('尾读器缺未配对行直通确认帧', 'tail-reader.ts 对未配对（非消息类 / 无 live 对应）行发 message.entry_appended')
  }
  const pairsCustomMessage = tailReaderFrame.includes("'custom_message'") && tailReaderFrame.includes("'custom'")
  const pairsFourRoles = /FOUR_ROLES/.test(tailReaderFrame) || /'toolResult'/.test(tailReaderFrame)
  if (!pairsCustomMessage || !pairsFourRoles) {
    fail('确认路径配对谓词漂移', 'tail-reader-frame.ts 须覆盖四 role 配对 + custom_message 按 {customType, content} 摘要配对')
  } else ok('确认路径结构点对齐（直通确认帧 + 四 role/custom_message 配对谓词）')
}

// message entry 细分 role：reducer 侧 dispatchMessageEntry 的 case 词表
function checkMessageRoleCases() {
  for (const role of ['user', 'assistant', 'toolResult', 'system', 'bashExecution', 'compactionSummary', 'custom', 'branchSummary']) {
    if (!new RegExp(`case '${role}':`).test(applyEntry)) {
      fail(`reducer 缺 message role case：${role}`, '在 apply-entry.ts dispatchMessageEntry 补 case（派生或显式 no-op）')
    }
  }
  if (failures.length === 0 || failures.every((f) => !f.startsWith('reducer 缺 message role'))) {
    ok('message role 细分词表对齐（8 role 全 case）')
  }
}

function checkEntryTypeCompleteness() {
  console.log('\n[1] entry 类型全集三方对账（api.md 登记表 ↔ reducer ↔ 确认路径）')
  checkApiEntryTable()
  checkReducerEntryCases()
  checkConfirmationPath()
  checkMessageRoleCases()
}

// ── ② 提示/失效帧类型集合 ────────────────────────────────────────────────────
// notice kind 值域：shared protocol（wire SSOT）↔ core notice-record 投影词表。构造侧
// ChatNoticeRecordPayload 不再手抄词表——类型从 protocol 的 ServerMessageMap['message.notice']
// 派生（Omit 掉帧级 sessionId / key），kind 值域与 wire SSOT 同源；手抄副本回流即红，
// 类型层漂移由 shared tsc --noEmit 拦截。失效帧 = file_changes + changeSetInvalidated
// 在 protocol 的登记在场。
const NOTICE_KINDS_EXPECTED = new Set([
  'pi-respawn', 'stream-warn', 'stream-error', 'turn-stopped', 'turn-truncated',
  'skill', 'fork', 'compacting-reason', 'mobile-action',
])

function extractNoticeKindsFromProtocol() {
  // kind 值域在单行内（跨行捕获会并入 variant 等相邻字段）
  const line = protocol.split('\n').find((l) => l.includes("kind: 'pi-respawn'"))
  if (!line) return new Set()
  return new Set([...line.matchAll(/'([a-z-]+)'/g)].map((x) => x[1]))
}

/** 构造侧派生关系：kind 值域随 protocol 单源（类型层漂移由 shared tsc --noEmit 拦截）。 */
function hasNoticePayloadDerivation() {
  return /export type ChatNoticeRecordPayload\s*=\s*Omit<\s*ServerMessageMap\['message\.notice'\]\s*,\s*'sessionId'\s*\|\s*'key'\s*>/.test(chatNotice)
}

function checkNoticeFrameCompleteness() {
  console.log('\n[2] 提示/失效帧类型集合（notice kind 派生 + 失效帧在场）')
  const protoKinds = extractNoticeKindsFromProtocol()
  if (protoKinds.size === 0) fail('未从 protocol.ts 解析出 message.notice kind 值域', '核对 packages/shared/src/protocol.ts message.notice 行')
  else if (protoKinds.size !== NOTICE_KINDS_EXPECTED.size || [...NOTICE_KINDS_EXPECTED].some((k) => !protoKinds.has(k))) {
    fail(`protocol notice kind 值域漂移（期望 ${NOTICE_KINDS_EXPECTED.size} 种，实得 ${protoKinds.size}）`, '核对 message.notice 行 kind 值域 = 登记九 kind')
  } else ok(`protocol notice kind 值域一致（${protoKinds.size} 种）`)

  if (!hasNoticePayloadDerivation()) {
    fail('ChatNoticeRecordPayload 构造侧未从 protocol 派生', "保持 export type ChatNoticeRecordPayload = Omit<ServerMessageMap['message.notice'], 'sessionId' | 'key'>，kind 词表不手抄")
  } else ok('构造侧 kind 词表派生自 protocol（单源，无手抄副本）')

  // core 投影词表：notice-record.ts 从 payload.kind 分派（读词表锚 = KIND 文件头或 handler 注册）
  const projectAnchor = /kind === '|case '/.test(noticeRecord) || noticeRecord.includes('noticeMessageFromRecord')
  if (!projectAnchor) fail('core notice-record 投影入口未找到', '核对 effects/notice-record.ts noticeMessageFromRecord 单点')
  else ok('core notice 投影单点在场（noticeMessageFromRecord）')

  // 失效帧在 protocol 登记在场
  if (!protocol.includes("'message.file_changes':") || !protocol.includes("'message.changeSetInvalidated':")) {
    fail('失效帧（file_changes / changeSetInvalidated）未在 protocol 登记', '核对 packages/shared/src/protocol.ts 两帧定义')
  } else ok('失效帧登记在场（file_changes + changeSetInvalidated）')

  // message.bind / message.epoch 零回流（类型层退役后的运行时兜底）
  if (/"message\.bind"|'message\.bind'/.test(protocol) || /'message\.epoch'/.test(protocol)) {
    fail('退役帧 message.bind / message.epoch 在 protocol 回流', '从 ServerMessageType 与 payload 表删除（filelog-retire 退役）')
  } else ok('退役帧零回流（bind / epoch）')
}

// ── ③ 对话流可显示内容对账表（32 行逐行映射新载体） ─────────────────────────
const CARRIERS = new Set(['持久层', '在途段', '提示记录', '状态主题', 'UI 本地态', '快照元数据'])
const UI_LOCAL_ROWS_EXPECTED = 6

function checkDisplaySurface() {
  console.log('\n[3] 对话流可显示内容对账表（filelog api.md 32 行 ↔ 原运行 32 行 ↔ 新载体映射）')
  const table = parseTable(filelogApi, '## 对话流可显示内容对账表')
  const header = table[0].map((c) => c.replace(/[*`\s]/g, ''))
  const contentCol = header.findIndex((h) => h.includes('内容'))
  const carrierCol = header.findIndex((h) => h.includes('新载体'))
  if (contentCol < 0 || carrierCol < 0) {
    fail('filelog api.md 对账表列结构漂移（找不到 内容 / 新载体）', '核对 docs/chat-log-filelog/api.md 对账表表头')
    return
  }
  const rows = table.slice(1)
  // 与原运行 api.md 行数对拍（枚举基线 32 行；design.md R-12 口径）
  const legacyTable = parseTable(legacyApi, '### 对话流可显示内容对账表')
  const legacyRows = legacyTable.slice(1)
  if (rows.length !== legacyRows.length) {
    fail(`对账表行数不一致：filelog ${rows.length} 行 vs 原运行 ${legacyRows.length} 行`, '行数漂移 = 枚举基线变化，须在两份 api.md 同步增删行')
  } else ok(`行数对拍一致（${rows.length} = ${legacyRows.length}）`)

  let uiLocalRows = 0
  const uiLocalNames = []
  for (const row of rows) {
    const content = (row[contentCol] ?? '').replace(/`/g, '')
    const carrier = row[carrierCol] ?? ''
    const hit = [...CARRIERS].filter((c) => carrier.includes(c))
    if (hit.length === 0) {
      fail(`对账表行「${content.slice(0, 30)}」的新载体未命中五类词表`, '载体 = 持久层 / 在途段 / 提示记录 / 状态主题 / UI 本地态（快照元数据派生并入持久层段）')
      continue
    }
    if (carrier.includes('UI 本地态')) {
      uiLocalRows += 1
      uiLocalNames.push(content.split('（')[0].trim())
    }
  }
  if (failures.every((f) => !f.startsWith('对账表行'))) ok(`全部 ${rows.length} 行新载体映射命中词表`)
  if (uiLocalRows !== UI_LOCAL_ROWS_EXPECTED) {
    fail(`UI 本地态行数漂移（期望 ${UI_LOCAL_ROWS_EXPECTED} 条，实得 ${uiLocalRows}）`, '对账结论段锁定六类：重试指示 / 加载更早失败行与动作钮 / 展开态与滚动位置 / fork 状态翻转行 / bash 计时时钟 / 乐观气泡——新增或减少须同步对账结论')
  } else ok(`UI 本地态逐条列名（${uiLocalRows} 条：${uiLocalNames.join(' / ')}）`)
}

// ── ④ pi 事件消费三分 ────────────────────────────────────────────────────────
// 每个 DISPATCHER 注册 / NULL_EVENTS 成员 / 未注册事件都要落在三类之一。
// disposition: 'record' | 'excluded' | 'not-consumed'
const HANDLER_DISPOSITION = {
  handleMessageUpdate: 'record',            // text/thinking delta + toolcall_* + error 子类型（在途段 + 提示记录）
  handleToolExecutionStart: 'record',       // → tool_call_start 提示帧
  handleToolExecutionEnd: 'record',         // → tool_call_end / toolResult 确认
  handleAgentEnd: 'record',                 // → message.complete + turn_complete + notice
  handleTurnStart: 'excluded',              // llm-request-start 采样锚点，无对话流投影
  handleTurnEndPi: 'record',                // turn-usage 用量回写
  handleExtensionUIRequest: 'excluded',     // 交互路由，无对话流投影
  handleMessageStart: 'record',             // → message_start 占位提示帧
  handleMessageEnd: 'record',               // → message_end 确认/待确认
  handleToolExecutionUpdate: 'excluded',    // hint（tool_call_update 尾窗提示）
  handleExtensionError: 'excluded',         // 扩展错误路由
  handleAutoRetryStart: 'excluded',         // RetryIndicator（UI 本地态，原运行 U12 登记）
  handleAutoRetryEnd: 'excluded',           // 同上
  handleSessionInfoChanged: 'record',       // session.renamed（session_info entry 经尾读确认）
  handleThinkingLevelChanged: 'record',     // session.thinkingLevelSet（thinking_level_change entry 经尾读确认）
  handleStatus: 'excluded',                 // 运行态透传，无对话流投影
  handleError: 'record',                    // → message.error（错误气泡）
  handleCompactionStart: 'record',          // session.compacting + notice{compacting-reason}
  handleCompactionEnd: 'record',            // session.compacted + context 刷新（compaction entry 经尾读确认）
  handleEntryAppended: 'record',            // 失效信号（entry 本体经尾读确认）
  handleAgentSettled: 'record',             // → agent-settled（bash flush 触发）
}

function checkPiEventDispositions() {
  console.log('\n[4] pi 事件消费三分（映射到记录 / 显式排除 / 不消费）')
  const dispatcherBlock = adapter.slice(adapter.indexOf('DISPATCHER.set('), adapter.indexOf('DISPATCHER.set(') + 4000)
  const registered = new Map()
  for (const line of dispatcherBlock.split('\n')) {
    const event = /DISPATCHER\.set\('([^']+)'/.exec(line)?.[1]
    if (!event) continue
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
    fail(`DISPATCHER 注册的 pi 事件未声明三类归属：${undeclared.join(', ')}`,
      '在 scripts/check-chat-log-completeness.mjs 的 HANDLER_DISPOSITION 补该 handler 的归属（record / excluded / not-consumed）')
  } else ok(`DISPATCHER ${registered.size} 个注册全部有归属声明`)

  // MESSAGE_END_SILENT_SKIP_ROLES 不含 system（C#5 静态断言）：常量已退役，出现即红。
  if (/const MESSAGE_END_SILENT_SKIP_ROLES/.test(adapter)) {
    fail('event-adapter 仍存在 MESSAGE_END_SILENT_SKIP_ROLES（message_end{system} 跳过集应已退役）',
      '删除该常量；system role 由尾读确认承载（reducer 显式 no-op case）')
  } else ok('MESSAGE_END_SILENT_SKIP_ROLES 已退役（message_end{system} 走确认路径）')
}

function checkDirectInsertSources() {
  console.log('\n[5] mobile / renderer 提示行直插点登记')
  const offenders = findUnregisteredDirectInserts(repoRoot)
  if (offenders.length > 0) {
    fail(`未登记 appendSystemNotice / liveOnly 直插点：${offenders.join(', ')}`,
      '改走 notice 记录投影，或在 DIRECT_INSERT_ALLOWLIST 逐点登记并说明替代路径')
  } else {
    ok('appendSystemNotice / liveOnly 直插点均在登记白名单（当前生产源码零直插）')
  }
}

// ── ⑥ 会话事实唯一持久化落点（G2；prune B6-1 机检段） ────────────────────────
// 断言：会话事实的唯一持久化落点 = pi 会话文件；runtime 任务根内零「事实正文」（entry /
// 消息正文全文）的第二持久化写点。扫描范围 = 任务根内 runtime 域生产源码
// （packages/runtime/src + extensions/taiji/host-bridge/src/internals，测试与探针不在判定面）；
// 命中 fs 写调用（写意向）的文件必须在 SINGLE_SINK_ROSTER 登记非事实理由——新写点出现
// 即红，先登记再写代码。会话域（services/session + infra/pi）另断言零 append 模式写点：
// 对既有文件追加 = 第二日志本体（C-data-12 的姊妹约束）。
const SINGLE_SINK_SCAN_ROOTS = ['packages/runtime/src', 'extensions/taiji/host-bridge/src/internals']
const SINGLE_SINK_SESSION_DOMAIN = ['packages/runtime/src/services/session', 'packages/runtime/src/infra/pi']

/** 非事实 sink 底册（任务根相对路径 → 非事实理由）：落盘内容均非 entry / 消息正文。 */
const SINGLE_SINK_ROSTER = new Map([
  // 运维与诊断文件
  ['packages/runtime/src/infra/logger.ts', '运行日志与 pi stdout tee（诊断副本）'],
  ['packages/runtime/src/infra/pi/extension-features-file.ts', '扩展特性清单快照 JSON（spawn 注入面配置，非会话事实）'],
  ['packages/runtime/src/utils/secret-write.ts', '凭据/secret 文件统一写入口（0600 状态文件，非会话事实）'],
  ['packages/runtime/src/infra/crash-log.ts', '崩溃运行日志（进程诊断行）'],
  ['packages/runtime/src/infra/system/uncaught-policy.ts', 'uncaught 兜底日志'],
  ['packages/runtime/src/infra/single-instance-guard.ts', '单实例锁记录'],
  ['packages/runtime/src/infra/pi/spawn-markers.ts', 'pi spawn 标记文件'],
  ['packages/runtime/src/infra/pi/extension-features-file.ts', 'extension-features.json spawn 期派生快照（子开关生效表，非会话事实）'],
  // pi 会话文件本体产物（fork / 导入 / 迁移 / 归档恢复的产物即新会话文件，非第二副本）
  ['packages/runtime/src/services/session/session-fork.ts', 'fork 产物 = 新 pi 会话文件本体'],
  ['packages/runtime/src/services/session/import-source-zcode.ts', '导入产物 = 新 pi 会话文件本体'],
  ['packages/runtime/src/infra/pi/session-file-utils.ts', '导入变换产物（tmp + rename）= pi 会话文件本体'],
  ['packages/runtime/src/infra/pi/session-file-streaming.ts', '会话文件格式迁移（tmp-migrate + rename）= pi 会话文件本体'],
  ['packages/runtime/src/services/archive/archive-service.ts', '会话归档 / 恢复（归档格式 ↔ 会话文件）'],
  ['packages/runtime/src/services/archive/archive-paths.ts', '归档 ledger'],
  ['packages/runtime/src/services/archive/archive-self-heal.ts', '归档自愈'],
  ['packages/runtime/src/services/archive/archive-fixture.ts', '归档测试 fixture 构造'],
  // 附件 / sidecar / 生命周期元数据（api.md「存储」节登记的文件副作用与派生索引）
  ['packages/runtime/src/services/session/attachment-store.ts', '附件二进制 + 附件索引（文件副作用，不进日志）'],
  ['packages/runtime/src/services/session/turn-index-store.ts', 'turns.json sidecar（既有存储不变项）'],
  ['packages/runtime/src/services/session/runtime-checkpoint.ts', '会话生命周期 checkpoint（元数据，非正文）'],
  // 通用工具与配置 / 状态存储
  ['packages/runtime/src/utils/fs-utils.ts', '原子写工具（tmp + rename）'],
  ['packages/runtime/src/services/quota-cache.ts', 'quota 缓存'],
  ['packages/runtime/src/services/quota-service.ts', 'quota 密钥文件'],
  ['packages/runtime/src/services/network-proxy-config.ts', '代理统计'],
  ['packages/runtime/src/services/rename-session-config.ts', '改名标记文件'],
  ['packages/runtime/src/services/extension-service.ts', '扩展 pkg.json 标记'],
  ['packages/runtime/src/services/extension-startup-config.ts', '扩展启动配置'],
  ['packages/runtime/src/services/tts-service.ts', 'tts 密钥文件'],
  ['packages/runtime/src/services/provider-extras-store.ts', 'provider extras'],
  ['packages/runtime/src/services/provider-instances-store.ts', 'provider-instances.json 实例凭据缓存（provider-instances 设计，非会话事实）'],
  ['packages/runtime/src/services/usage/usage-ledger-store.ts', '用量账本 ledger.jsonl / cursors.json（usage.getAnalysis 数据源，非会话事实）'],
  ['packages/runtime/src/services/provider-catalog-refresh.ts', 'provider catalog'],
  ['packages/runtime/src/services/remote-config/remote-config-fetch.ts', 'remote config'],
  ['packages/runtime/src/services/auth/auth-storage.ts', 'auth 存储'],
  ['packages/runtime/src/services/worktree/worktree-service.ts', 'worktree git 配置'],
  ['packages/runtime/src/services/canvas/canvas-service.ts', 'canvas 事件 JSONL（canvas 域）'],
  // update 域（升级下载/元信息/错误日志/pi 平台包缓存，均为运维与安装产物，非会话事实）
  ['packages/runtime/src/services/update/download/atomic-write-json.ts', '升级元信息原子写工具（tmp + rename，落盘内容 = 调用方传入的配置/状态 JSON）'],
  ['packages/runtime/src/services/update/download/download-asset.ts', '安装包二进制下载落盘（.downloading / 断点续传临时文件，非会话事实）'],
  ['packages/runtime/src/services/update/download/error-log.ts', '升级错误日志 JSONL（运维诊断）'],
  ['packages/runtime/src/services/update/pi/pi-runtime-cache.ts', 'pi 平台包下载缓存（安装产物，非会话事实）'],
  // design 域产物与评论存储（artifact / comment 波次；内容均非 entry / 消息正文）
  ['packages/runtime/src/services/artifact/providers/file-artifact-provider.ts', 'design 产物源 artifacts 树写点（artifact 文件 + manifest 元数据，tmp+rename）'],
  ['packages/runtime/src/services/comment/adapters/design/store.ts', 'design 评论私有存储 comments.json（评论线程数据，tmp+rename，0600）'],
])

function checkSingleFactSink() {
  console.log('\n[6] 会话事实唯一持久化落点（runtime 零事实正文第二持久化写点）')
  if (!filelogApi.includes('会话事实的唯一持久化落点 = pi 会话文件')) {
    fail('api.md「runtime 进程内存状态」缺唯一持久化落点声明',
      '在 docs/chat-log-filelog/api.md 存储节声明：会话事实的唯一持久化落点 = pi 会话文件，读缓冲与缓存均为内存读状态不落盘')
  } else {
    ok('api.md 唯一持久化落点声明在场')
  }

  // fs 写调用（写意向）：append*/write*/createWriteStream，或 openSync 非 'r'/'rs' 模式；
  // O_RDONLY 常量形态（fsConstants.O_RDONLY | fsConstants.O_NONBLOCK，tail-reader 常规文件
  // 守卫的读意向打开）与 'r'/'rs' 同义，不算写点；注释行不参与判定（历史包袱注释里有 openSync('wx') 字样）。
  const writeRe = /\b(appendFileSync|writeFileSync|appendFile|writeFile|createWriteStream)\(|\bopenSync\((?![^)]*['"](r|rs)['"])(?![^)]*O_RDONLY)/
  const offenders = []
  const sessionAppends = []
  const appendRe = /\b(appendFileSync|appendFile)\(|\bopenSync\([^)]*['"]a['"]/
  let scanned = 0
  const codeOf = (abs) => readFileSync(abs, 'utf8').split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
  for (const root of SINGLE_SINK_SCAN_ROOTS) {
    const absRoot = join(repoRoot, root)
    if (!statSync(absRoot).isDirectory()) continue
    for (const { abs, rel } of sourceFiles(absRoot, root)) {
      if (/\.test\.|\.spec\./.test(rel)) continue
      scanned += 1
      const code = codeOf(abs)
      if (writeRe.test(code)) {
        if (!SINGLE_SINK_ROSTER.has(rel)) offenders.push(rel) // PRUNE-B6-1-SINGLE-SINK
      }
      if (SINGLE_SINK_SESSION_DOMAIN.some((dir) => rel.startsWith(`${dir}/`)) && appendRe.test(code)) {
        sessionAppends.push(rel)
      }
    }
  }
  if (offenders.length > 0) {
    fail(`runtime 任务根出现未登记的落盘写点：${offenders.slice(0, 5).join('; ')}`,
      '在 SINGLE_SINK_ROSTER 登记非事实理由（内容含 entry / 消息正文即违反 G2，须改设计而不是登记）')
  } else {
    ok(`落盘写点全部在非事实 sink 底册（扫描 ${scanned} 个文件，底册 ${SINGLE_SINK_ROSTER.size} 项）`)
  }
  if (sessionAppends.length > 0) {
    fail(`会话域出现 append 模式写点（对既有文件追加 = 第二日志本体）：${sessionAppends.slice(0, 5).join('; ')}`,
      '会话域禁止 append pi 会话文件或其副本；写点改走 pi 平台接口或产物文件路径')
  } else {
    ok('会话域（services/session + infra/pi）零 append 模式写点')
  }
}

// ── 附加契约：delta_batch 与 tool_call_update 独立 hint（filelog api.md 帧表） ──
function checkBatchHintContract() {
  console.log('\n[contract] delta_batch 与 tool_call_update 独立 hint')
  const batchRow = filelogApi.split('\n').find((l) => l.includes('`message.delta_batch` |')) ?? ''
  if (!batchRow.includes('{ sessionId, seq?, deltas?, progress?, timestamp? }')) {
    fail('filelog api.md delta_batch 帧字段漂移', '帧 = { sessionId, seq?, deltas?, progress?, timestamp? }；seq 是传输簿记（D-24），timestamp 是出站盖章（thinking-time-fix）')
  } else if (batchRow.includes('records?') || batchRow.includes('epoch')) {
    fail('filelog api.md delta_batch 仍声明退役载荷（records / epoch）', '删除该字段声明，与 shared protocol 对齐')
  } else {
    ok('delta_batch = sessionId / seq? / deltas? / progress? / timestamp?（出站盖章）；tool_call_update 独立 hint')
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const displayOnly = process.argv.includes('--display-surface')
  checkEntryTypeCompleteness()
  checkNoticeFrameCompleteness()
  checkBatchHintContract()
  checkSingleFactSink()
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
