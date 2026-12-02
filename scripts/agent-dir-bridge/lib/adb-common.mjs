/**
 * adb-common.mjs —— agent-dir-bridge scenario 族共享夹具（参照 pinst-common.mjs 形态）。
 *
 * 提供：探针目录生成（mkdtemp 自建 + agent .md frontmatter 写入）、
 * <available_subagents> 段抽取（mock-http messages 全量留档面）、
 * 设置页写侧 RPC 封装（config.setAgentDirs 整体覆盖语义）、
 * 协议连接首帧 config.agentDirs 读取（「追加」语义的基线来源）、
 * 全局广播条件等待（config.agents / config.agentDirs）。
 *
 * 契约锚（acceptance §3 说明，D2 定稿 2026-12-03）：
 * - config.setAgentDirs 是整体覆盖（无追加 RPC），广播 payload 是派生视图、
 *   reply 回显原始入参 → 「追加」= 首帧 dirs 原样 + 新项一起发送
 * - mock-http requests[].model 是裸 id（mock-1），system prompt 落 messages[0]
 * - <location> = scanDirectory 的 resolve(dirPath, name)（realpath 只作去重键，不改写）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

/** 写一个探针 agent 目录：mkdtemp 自建 + <name>.md（frontmatter name/description）。
 *  dirSuffix 可含空格（R-2：路径含空格验证 JSON env 拼接无分隔符歧义）。
 *  返回 { dir, mdPath }。调用方负责 rmSync 清理。 */
export function makeProbeAgentDir(label, agentName, description) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`))
  const mdPath = path.join(dir, `${agentName}.md`)
  fs.writeFileSync(
    mdPath,
    `---\nname: ${agentName}\ndescription: "${description}"\n---\n\n${agentName} probe body.\n`,
  )
  return { dir, mdPath }
}

/** 建临时 git 仓（T2 项目维度 fixture），内建 <relDir>/<agentName>.md。
 *  返回 { repo, agentsDir, mdPath }。调用方负责 rmSync 清理。 */
export function makeProbeGitRepo(label, relDir, agentName, description) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`))
  execFileSync('git', ['init', '-q', repo], { timeout: 15_000 })
  const agentsDir = path.join(repo, relDir)
  fs.mkdirSync(agentsDir, { recursive: true })
  const mdPath = path.join(agentsDir, `${agentName}.md`)
  fs.writeFileSync(
    mdPath,
    `---\nname: ${agentName}\ndescription: "${description}"\n---\n\n${agentName} probe body.\n`,
  )
  return { repo, agentsDir, mdPath }
}

/** 从请求 messages（JSON 序列化后）抽取 <available_subagents> 段全文；无段返回 null。
 *  system prompt 落 messages[0]（role=system，无顶层 system 字段——C6 定案）。 */
export function extractSubagentsBlock(messages) {
  const text = JSON.stringify(messages)
  const m = text.match(/<available_subagents>[\s\S]*?<\/available_subagents>/)
  return m ? m[0] : null
}

/** 取指定模型（裸 id）首个 200 请求且 stepIndex=0（主回合首调用，零竞争论证同
 *  memory-scope-isolation）。返回 undefined = 未找到（调用方断言失败并 attach 诊断）。 */
export function firstMainRequest(instance, model) {
  return instance.mockLlm.requests.find((r) => r.model === model && r.status === 200 && r.stepIndex === 0)
}

/** 协议连接首帧 config.agentDirs 的 dirs（设置页「追加」语义的基线来源）。
 *  初始推送在 auth 后 since=0 即有（message-broker 初始推送）；不在场时条件轮询等待。 */
export async function firstFrameAgentDirs(protocol, { timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const evt = protocol.events.find((e) => e.type === 'config.agentDirs')
    if (evt && Array.isArray(evt.payload?.dirs)) return evt.payload.dirs
    if (Date.now() >= deadline) {
      throw new Error('firstFrameAgentDirs：20s 内未观测到初始 config.agentDirs 推送（连接异常或契约变更）')
    }
    await new Promise((r) => setTimeout(r, 300))
  }
}

/** 设置页写侧通道：config.setAgentDirs（整体覆盖语义，与设置页同一 runtime handler）。
 *  reply 回显原始入参（config.agentDirs）。 */
export async function setAgentDirs(protocol, dirs) {
  return protocol.call('config.setAgentDirs', { dirs }, { timeoutMs: 60_000 })
}

/** 等 config.agents 广播满足谓词（payload.agents 数组含指定 name 或不含）。 */
export async function waitForAgentBroadcast(protocol, predicate, { since = 0, timeoutMs = 30_000 } = {}) {
  return protocol.waitFor((e) => {
    if (e.type !== 'config.agents') return false
    const agents = e.payload?.agents ?? e.payload?.list ?? []
    return predicate(agents)
  }, { since, timeoutMs })
}

/** 磁盘 discovery.json 的 agent 段（C 通道核对写侧受理）。 */
export const discoveryFilePath = (dataDir) => path.join(dataDir, 'agent', 'discovery.json')

export function readDiscoveryAgentSection(dataDir) {
  const p = discoveryFilePath(dataDir)
  if (!fs.existsSync(p)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
    return raw.agent ?? null
  } catch {
    return null
  }
}

/** 单 turn 会话：create（cwd + modelOverride）→ subscribe → send → waitTurnEnd。 */
export async function singleTurnSession(protocol, ev, { cwd, label, model, text, stepName, provider = 'mockllm' }) {
  const created = await protocol.call(
    'session.create',
    { cwd, label, modelOverride: `${provider}/${model}` },
    { timeoutMs: 120_000 },
  )
  const sid = created.session?.id
  ev.assert(`B: 会话建立（${label}，cwd=${path.basename(cwd)}）`, Boolean(sid) && created.session?.cwd === cwd, {
    channel: 'B',
    expected: `sid 非空且 cwd=${cwd}`,
    actual: `sid=${sid} cwd=${created.session?.cwd}`,
  })
  await protocol.subscribe(sid)
  const since = protocol.events.length
  await protocol.send(sid, text)
  const end = await protocol.waitTurnEnd(sid, { since, timeoutMs: 180_000 })
  ev.assert(`B: ${label} turn 正常完成`, end.type === 'message.complete' && end.ok, {
    channel: 'B',
    expected: 'message.complete + stopReason≠error',
    actual: `${end.type} stopReason=${end.payload?.stopReason ?? 'n/a'}`,
  })
  ev.step({ step: stepName, exitCode: end.ok ? 0 : 1, stats: { sessionId: sid, model, type: end.type } })
  return { sid, end }
}

/** 证据三件套：runtime 日志尾部 + 探针目录列表 + 抽出的段全文 attach。 */
export function attachEvidence(ev, { dataDir, probeDir, block, tag }) {
  try {
    const logsDir = path.join(dataDir, 'logs')
    const logFiles = fs.existsSync(logsDir)
      ? fs.readdirSync(logsDir).filter((f) => f.startsWith('runtime-')).sort()
      : []
    const latest = logFiles.at(-1)
    const tail = latest
      ? fs.readFileSync(path.join(logsDir, latest), 'utf8').split('\n').slice(-40).join('\n')
      : '(runtime 日志文件未找到)'
    ev.attach(`${tag}-runtime-log-tail`, tail)
  } catch (e) {
    ev.attach(`${tag}-runtime-log-tail`, `(读取失败: ${e instanceof Error ? e.message : String(e)})`)
  }
  const listing = fs.existsSync(probeDir)
    ? fs.readdirSync(probeDir).map((f) => `  ${f}`).join('\n')
    : '(探针目录不存在)'
  ev.attach(`${tag}-probe-dir-listing`, `${probeDir}\n${listing}`)
  ev.attach(`${tag}-available-subagents-block`, block ?? '(段未抽出)')
}
