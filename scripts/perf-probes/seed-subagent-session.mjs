#!/usr/bin/env node
/**
 * T14 大历史会话预置（subagent 维度）：写一个主 session JSONL，尾部含 --count 条
 * subagent_start 派发块（toolCall + toolResult + v2 registered/settled 两条 custom
 * entry，形态逐字对齐真实落盘——样本取自 prod 会话实测），并为每条记录写一个 sub
 * 会话 JSONL（<dataDir>/ext-sessions/<rootSid>/subagents/sessions/，getSubagentHistory
 * 的路径穿越白名单域），保证 drawer 打开时对话流拉取非空。
 *
 * 用法：node scripts/perf-probes/seed-subagent-session.mjs --repo . [--count 30]
 * 输出：SEEDED_SUBAGENT_SESSION <sid> <file>
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseFlags, resolveDevInstance } from './lib/harness.mjs'

const flags = parseFlags()
if (flags.help || flags.h) {
  console.log('用法：node scripts/perf-probes/seed-subagent-session.mjs --repo <worktree根> [--count 30] [--label <名称>]')
  process.exit(0)
}
const repo = path.resolve(String(flags.repo ?? ''))
const count = Number(flags.count ?? 30)
const label = String(flags.label ?? `t14-subagents-${count}`)

let inst
try { inst = resolveDevInstance(repo, { dataDir: flags['data-dir'], cdpPort: flags['cdp-port'] }) }
catch (e) { console.error(`[seed] 实例参数派生失败：${e.message}`); process.exit(3) }

const cwd = repo
const groupDirName = `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
const groupDir = path.join(inst.dataDir, 'agent', 'sessions', groupDirName)
fs.mkdirSync(groupDir, { recursive: true })

const sid = randomUUID()
const now = Date.now()
const iso = (ms) => new Date(ms).toISOString()
const rid = () => randomUUID().slice(0, 8)
const subSessionsDir = path.join(inst.dataDir, 'ext-sessions', sid, 'subagents', 'sessions')
fs.mkdirSync(subSessionsDir, { recursive: true })

const lines = []
lines.push(JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: iso(now), cwd }))
const modelChangeId = rid()
lines.push(JSON.stringify({ type: 'model_change', id: modelChangeId, parentId: null, timestamp: iso(now), provider: 'faux', modelId: 'faux-1' }))
lines.push(JSON.stringify({ type: 'session_info', id: rid(), parentId: modelChangeId, timestamp: iso(now), name: label }))

let parentId = modelChangeId
// 前置少量普通轮（窗口历史可见 + turn 根挂载）
for (let i = 0; i < 6; i++) {
  const id = rid()
  const isUser = i % 2 === 0
  const message = isUser
    ? { role: 'user', content: [{ type: 'text', text: `前置提问 #${i}` }], timestamp: now + i }
    : { role: 'assistant', content: [{ type: 'text', text: `前置回复 #${i}：铺垫对话流。` }], timestamp: now + i, stopReason: 'stop', provider: 'faux', model: 'faux-1' }
  lines.push(JSON.stringify({ type: 'message', id, parentId, timestamp: iso(now + i), message }))
  parentId = id
}

for (let i = 0; i < count; i++) {
  const saId = `sa-${randomUUID()}`
  const slug = `t14-sub-${i}`
  const task = `Echo the canary word for dispatch ${i}, nothing else.`
  const callId = `call_${rid()}${rid()}`
  const startedAt = now + 100 + i * 1000
  const endedAt = startedAt + 800
  const subPiSid = randomUUID()
  const subFile = path.join(subSessionsDir, `${iso(startedAt).replace(/[:.]/g, '-')}_${subPiSid}.jsonl`)

  // sub 会话 JSONL（user + assistant，drawer 打开拉取非空的保证）
  // 首行 identity entry（customType='subagent-identity'）是 subagent-core 磁盘重建的唯一身份源
  // （session-reconstructor.readIdentityHeader → detectIdentity）：缺它时扩展侧 RecordStore
  // 看不见该 record（主 session 的 v2 条目面刻意只对 zcode 放开，pi entry-only 不重物化），
  // 后果 = 托盘 subagent widget 投影为空、抽屉导航按 subagentId 定位不可用。真实子进程由
  // session-lifecycle 写同一形态（IDENTITY_CUSTOM_TYPE），本行逐字对齐其字段集。
  const identity = {
    id: saId,
    agent: 'general-purpose',
    mode: 'background',
    task,
    slug,
    startedAt,
    mainSessionId: sid,
    depth: 0,
  }
  const subLines = [
    JSON.stringify({ type: 'session', version: 3, id: subPiSid, timestamp: iso(startedAt), cwd }),
    JSON.stringify({ type: 'model_change', id: rid(), parentId: null, timestamp: iso(startedAt), provider: 'faux', modelId: 'faux-1' }),
    JSON.stringify({ type: 'custom', customType: 'subagent-identity', id: rid(), parentId: null, timestamp: iso(startedAt), data: identity }),
    JSON.stringify({ type: 'message', id: rid(), parentId: null, timestamp: iso(startedAt), message: { role: 'user', content: [{ type: 'text', text: task }], timestamp: startedAt } }),
    JSON.stringify({ type: 'message', id: rid(), parentId: null, timestamp: iso(endedAt), message: { role: 'assistant', content: [{ type: 'text', text: `T14_CANARY_${i}` }], timestamp: endedAt, stopReason: 'stop', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, provider: 'faux', model: 'faux-1' } }),
  ]
  fs.writeFileSync(subFile, subLines.join('\n') + '\n')

  // 主会话：assistant 短文本（打断连续工具串，阻断过程卡聚合——聚合会把 30 个派发
  // 块收进一张 "工具 ×N" 折叠卡，子代理行锚点消失）
  const textId = rid()
  lines.push(JSON.stringify({
    type: 'message', id: textId, parentId, timestamp: iso(startedAt - 200),
    message: { role: 'assistant', content: [{ type: 'text', text: `派发子任务 #${i}。` }], timestamp: startedAt - 200, stopReason: 'stop', provider: 'faux', model: 'faux-1' },
  }))
  // 主会话：assistant toolCall
  const callEntryId = rid()
  lines.push(JSON.stringify({
    type: 'message', id: callEntryId, parentId, timestamp: iso(startedAt),
    message: { role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'subagent_start', arguments: { fork: false, slug, task, model: 'faux/faux-1' } }], timestamp: startedAt, stopReason: 'toolUse', provider: 'faux', model: 'faux-1' },
  }))
  // 主会话：toolResult（subagentId 从这里取）
  const resultEntryId = rid()
  const output = { action: 'start', subagentId: saId, sessionFile: subFile, slug, model: 'faux/faux-1' }
  lines.push(JSON.stringify({
    type: 'message', id: resultEntryId, parentId: callEntryId, timestamp: iso(startedAt + 50),
    message: {
      role: 'toolResult', toolCallId: callId, toolName: 'subagent_start',
      content: [{ type: 'text', text: JSON.stringify(output) }, { type: 'text', text: '' }],
      details: { ...output }, isError: false, durationMs: 36, timestamp: startedAt + 50,
    },
  }))
  // v2 注册条目
  lines.push(JSON.stringify({
    type: 'custom', customType: 'subagent-record', id: rid(), parentId: resultEntryId, timestamp: iso(startedAt + 60),
    data: { v: 2, kind: 'registered', id: saId, agent: 'general-purpose', task, slug, origin: 'tool', mainSessionId: sid, depth: 0, startedAt },
  }))
  // v2 终态条目（idle + stopReason，status 两态词表）
  lines.push(JSON.stringify({
    type: 'custom', customType: 'subagent-record', id: rid(), parentId: resultEntryId, timestamp: iso(endedAt + 10),
    data: {
      v: 2, kind: 'settled', id: saId, status: 'idle', stopReason: 'completed', outcome: 'completed',
      endedAt, turns: 1, totalTokens: 15, model: 'faux/faux-1', modelSource: 'explicit', thinkingLevel: 'off',
      engineHandle: { sessionRef: { subagentId: saId, sessionId: subPiSid, sessionFile: subFile }, poolKey: 'shared' },
      sessionFile: subFile, result: `T14_CANARY_${i}`,
    },
  }))
  parentId = textId
}

// 幂等：同 label 的既有 seed 产物先删（验收命令列每次串联 seed，不删会堆积同 label 会话，
// --label 定位取首个匹配可能落到旧会话上；只删本脚本写的 seed 产物——文件名含 label 的 seed 标记）
for (const f of fs.readdirSync(groupDir)) {
  if (!f.endsWith('.jsonl')) continue
  const full = path.join(groupDir, f)
  let head = ''
  try { head = fs.readFileSync(full, 'utf8').split('\n').slice(0, 4).join('\n') } catch { continue }
  if (head.includes(`"label":"${label}"`) || head.includes(`"name":"${label}"`)) {
    fs.rmSync(full, { force: true })
    fs.rmSync(`${full}.meta.json`, { force: true })
  }
}
const fileName = `${iso(now).replace(/[:.]/g, '-')}_${sid}.jsonl`
const filePath = path.join(groupDir, fileName)
fs.writeFileSync(filePath, lines.join('\n') + '\n')
const stat = fs.statSync(filePath)
fs.utimesSync(filePath, stat.atime, new Date(now + count * 1000 + 6000))

console.log(`SEEDED_SUBAGENT_SESSION ${sid} ${filePath} records=${count}`)
