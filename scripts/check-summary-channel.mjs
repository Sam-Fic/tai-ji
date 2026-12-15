#!/usr/bin/env node
// scripts/check-summary-channel.mjs
//
// E 程序「会话摘要投影 + 增量通道」静态防线（规则本体在代码单源，本脚本把违例变红）：
//
//   ① bus 误入检查（F11 删除裁定 + E5）：session.summary / session.removed /
//      config.archivesMeta 三类型不经 message-bus（无 seq、无 ring、无 stateSnapshot
//      回放——重连收敛只靠 config.sessions 拉取）。红 = TOPIC_TABLE / STATE_TYPE_KEY_MAP /
//      STATE_NO_KEY_TOPICS 出现任一类型键，或 runtime 源码出现 bus.publish 携带三类型
//      字面量的调用点。规则原文：packages/runtime/src/services/message-bus/message-bus.ts
//      TOPIC_TABLE 头注释 + packages/shared/src/protocol.ts 帧注释。
//
//   ② config.sessions 广播面检查（M1 扩展裁定；S-1 收紧为成员/调用级白名单）：整表广播
//      触发点已全部改走 SessionSummaryPublisher 增量边沿；config.sessions 帧面收敛为
//      「拉取快照」职责。红 = 任意大小写 broadcastSessionList 出现（注入/重挂零豁免），
//      或 type:'config.sessions' 字面量出现在成员级白名单（broker builder 函数体 /
//      handler Extract 类型标注）之外。
//
// 白名单（成员/调用级，每条附理由）：
//   - transport/message-broker.ts：仅 buildSessionListMsg 函数体内允许
//     type:'config.sessions' 字面量（拉取快照 builder，sendInitialState 连接首推共用）。
//   - transport/session-message-handler.ts：仅 Extract<ClientMessage, { type:'config.sessions' }>
//     类型标注形态（handleConfigSessions reply 拉取快照组装点签名）。
//   任意大小写 broadcastSessionList（含 legacyBroadcastSessionList 注入复活）零豁免——
//   整表广播已退役（publisher 可选注入成员已删），重挂即红。
//
// 运行：node scripts/check-summary-channel.mjs
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

/** 三类型（wire SSOT = packages/shared/src/protocol.ts）。 */
const FORBIDDEN_BUS_TYPES = ['session.summary', 'session.removed', 'config.archivesMeta']

/** 递归收集 .ts 文件（跳过 node_modules / dist / test / __tests__）。 */
function collectTsFiles(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist' || name === 'test-results') continue
    const full = join(dir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (name === '__tests__') continue
      collectTsFiles(full, out)
    } else if (name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

/** 剥注释（行注释 + 块注释 + 字符串内容保守保留——字面量形态按原文判定）。 */
function stripComments(src) {
  let out = ''
  let i = 0
  let inBlock = false
  let inLine = false
  let quote = null
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 2; out += ' ' } else i += 1
      continue
    }
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch }
      i += 1
      continue
    }
    if (quote !== null) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = null
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '*') { inBlock = true; i += 2; out += ' '; continue }
    if (ch === '/' && next === '/') { inLine = true; i += 2; continue }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    out += ch
    i += 1
  }
  return out
}

const errors = []

// ── ① bus 误入 ──────────────────────────────────────────────────────

const busPath = join(ROOT, 'packages/runtime/src/services/message-bus/message-bus.ts')
if (statSync(busPath).isFile()) {
  const src = stripComments(readFileSync(busPath, 'utf8'))
  for (const type of FORBIDDEN_BUS_TYPES) {
    // 键形态（'session.summary':）在 TOPIC_TABLE / STATE_TYPE_KEY_MAP 中出现 = 红。
    if (src.includes(`'${type}':`)) {
      errors.push(`[bus-误入] message-bus.ts 出现 '${type}': 键（TOPIC_TABLE/STATE_TYPE_KEY_MAP 零登记裁定，design F11/E5）`)
    }
  }
} else {
  errors.push('[bus-误入] message-bus.ts 不存在（路径漂移？）')
}

// bus.publish 携带三类型字面量的调用点（runtime 源码面；publish 调用形态
// `publish(<sid>, { type: 'session.summary' ... })`——对象与 type 可能跨行，先粗匹配
// `type: '<type>'` 出现位置，再回溯所在语句是否 publish 链）。
const runtimeSrcDir = join(ROOT, 'packages/runtime/src')
const runtimeFiles = collectTsFiles(runtimeSrcDir)
const PUBLISHER_FILE_SUFFIX = join('services', 'session', 'session-summary-publisher.ts')
for (const file of runtimeFiles) {
  const rel = relative(ROOT, file)
  const src = stripComments(readFileSync(file, 'utf8'))
  for (const type of FORBIDDEN_BUS_TYPES) {
    const needle = `type: '${type}'`
    let idx = src.indexOf(needle)
    while (idx !== -1) {
      // 回溯语句头：最近的 publish( 调用（200 字符窗内）且非 reply/broadcast 原语。
      const window = src.slice(Math.max(0, idx - 200), idx)
      const isBusPublish = /\.publish\(/.test(window) && !/broadcast\(/.test(window.split(/\.publish\(/).pop())
      if (isBusPublish && !rel.endsWith(PUBLISHER_FILE_SUFFIX)) {
        errors.push(`[bus-误入] ${rel} 疑似 bus.publish 携带 '${type}'（F11：增量帧不经 bus，重连收敛只靠 config.sessions 拉取）`)
      }
      idx = src.indexOf(needle, idx + 1)
    }
  }
}

// ── ② config.sessions 广播面（成员/调用级白名单——文件级豁免是缺陷形态：broker 内
//    重挂整表广播方法不红） ────────────────────────────────────

/** 成员级白名单目标文件（行内容谓词判定，非文件级豁免）。 */
const BROKER_FILE = 'packages/runtime/src/transport/message-broker.ts'
const HANDLER_REPLY_FILE = 'packages/runtime/src/transport/session-message-handler.ts'

/** 提取函数体行号集合（brace 计数；签名行含 signatureNeedle 起算，balance 归零收口）。 */
function functionBodyLines(lines, signatureNeedle) {
  const body = new Set()
  const start = lines.findIndex((l) => l.includes(signatureNeedle))
  if (start === -1) return body
  let balance = 0
  for (let i = start; i < lines.length; i++) {
    body.add(i)
    for (const ch of lines[i]) {
      if (ch === '{') balance += 1
      else if (ch === '}') balance -= 1
    }
    if (balance === 0 && i > start) break
  }
  return body
}

const scanRoots = [join(ROOT, 'packages/runtime/src'), join(ROOT, 'packages/shared/src')]
const scanned = new Set()
for (const root of scanRoots) {
  for (const file of collectTsFiles(root)) {
    const rel = relative(ROOT, file)
    if (scanned.has(rel)) continue
    scanned.add(rel)
    const src = stripComments(readFileSync(file, 'utf8'))
    const lines = src.split('\n')
    const relNorm = rel.split(sep).join('/')

    const brokerBuilderLines = relNorm === BROKER_FILE ? functionBodyLines(lines, 'buildSessionListMsg') : new Set()

    const checkHit = (needle, label, allow) => {
      lines.forEach((line, i) => {
        if (!line.includes(needle)) return
        if (allow && allow(i, line)) return
        errors.push(`[广播面] ${relNorm}:${i + 1} 出现 ${label}（触发点已全量改走 SessionSummaryPublisher；成员级白名单 = broker buildSessionListMsg 拉取快照 builder + handler Extract 类型标注，整表广播重挂零豁免）`)
      })
    }

    // 任意大小写 broadcastSessionList（含 legacyBroadcastSessionList 注入复活）零豁免
    checkHit('broadcastSessionList', 'broadcastSessionList 调用点')
    checkHit('BroadcastSessionList', 'legacyBroadcastSessionList/整表广播成员出现')
    // type:'config.sessions' 字面量：仅 broker builder 函数体内 + handler Extract 类型标注形态
    checkHit(`type: 'config.sessions'`, "broker 携 type:'config.sessions' 调用点", (i, line) => {
      if (brokerBuilderLines.has(i)) return true
      if (relNorm === HANDLER_REPLY_FILE) return line.includes("Extract<ClientMessage, { type: 'config.sessions' }>")
      return false
    })
  }
}

if (errors.length > 0) {
  console.error('[check-summary-channel] FAIL:')
  for (const e of errors) console.error('  - ' + e)
  process.exit(1)
}
console.log('[check-summary-channel] OK（bus 误入零命中；config.sessions 广播面 ⊆ 成员级白名单）')
