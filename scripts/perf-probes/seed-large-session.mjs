#!/usr/bin/env node
/**
 * 大历史会话预置（T7 / T11 等需要 ≥600 消息会话的真机探针前置）。
 *
 * 为什么需要本脚本：探针只消费「已存在的会话」，而 dev 实例默认只有空会话；600 消息
 * 历史无法靠 faux 流式逐轮灌满（每轮都要等主 loop 收尾，百轮级不可行）。本脚本直接
 * 按 pi session JSONL 磁盘格式写一个合法会话文件（header + model_change + 交替
 * user/assistant message 链），runtime 的 session 扫描器（scanPiSessions，1s TTL）
 * 会把它当既有会话列出，GUI 打开即走「磁盘历史恢复」路径——这与真实历史会话的
 * 读取形态一致（不是注入 store 的假数据）。
 *
 * 关键纪律：只在**未被任何 pi 进程打开**的新文件上写（pi 首次 flush 前的文件由 pi 创建，
 * 外部预置必须用新 sessionId + 新文件名，避免 EEXIST/并发 append 冲突）。
 *
 * 用法：
 *   node scripts/perf-probes/seed-large-session.mjs --repo . [--messages 600] [--label 名称]
 * 输出：SEEDED_SESSION <sid> <file>
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseFlags, resolveDevInstance } from './lib/harness.mjs'

const flags = parseFlags()
if (flags.help || flags.h) {
  console.log('用法：node scripts/perf-probes/seed-large-session.mjs --repo <worktree根> [--messages 600] [--label <名称>]')
  process.exit(0)
}
const repo = path.resolve(String(flags.repo ?? ''))
if (!repo) { console.error('缺 --repo'); process.exit(2) }
const totalMessages = Number(flags.messages ?? 600)
const label = String(flags.label ?? `probe-large-${totalMessages}`)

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
const lines = []
const header = { type: 'session', version: 3, id: sid, timestamp: iso(now), cwd }
lines.push(JSON.stringify(header))

let parentId = null
const modelChangeId = randomUUID().slice(0, 8)
lines.push(JSON.stringify({
  type: 'model_change',
  id: modelChangeId,
  parentId: null,
  timestamp: iso(now),
  provider: 'faux',
  modelId: 'faux-1',
}))
parentId = modelChangeId

// 交替 user/assistant：每轮 assistant 文本固定长度（历史负载面 = 引用恒等，不测内容语义）。
const body = '历史负载段落：用于验证增量投影与引用稳定性判定。'
for (let i = 0; i < totalMessages; i++) {
  const id = randomUUID().slice(0, 8)
  const isUser = i % 2 === 0
  const text = isUser ? `历史提问 #${i}：请给出结论。` : `历史回复 #${i}：${body.repeat(6)}`
  const message = isUser
    ? { role: 'user', content: [{ type: 'text', text }], timestamp: now + i }
    : {
        role: 'assistant',
        content: [{ type: 'text', text }],
        timestamp: now + i,
        stopReason: 'stop',
        usage: {
          input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        provider: 'faux',
        model: 'faux-1',
      }
  lines.push(JSON.stringify({ type: 'message', id, parentId, timestamp: iso(now + i), message }))
  parentId = id
}

// 侧栏名 = 最后一条 session_info.name（pi 语义）：写一条放在消息链之前，历史恢复即带名。
const infoId = randomUUID().slice(0, 8)
lines.splice(2, 0, JSON.stringify({
  type: 'session_info',
  id: infoId,
  parentId: modelChangeId,
  timestamp: iso(now),
  name: label,
}))
// 消息链 parentId 保持「model_change → session_info → 首条消息」的事实顺序。
const firstParent = infoId
const body0 = lines[3]
if (body0) {
  const parsed = JSON.parse(body0)
  if (parsed.type === 'message') {
    parsed.parentId = firstParent
    lines[3] = JSON.stringify(parsed)
  }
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
fs.utimesSync(filePath, stat.atime, new Date(now + totalMessages))

console.log(`SEEDED_SESSION ${sid} ${filePath} messages=${totalMessages} label=${label}`)
console.log(`[seed] dataDir=${inst.dataDir}`)
