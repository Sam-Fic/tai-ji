/**
 * T1 adb-agent-dir-global —— 目标 A 正向·全局绝对目录（agent-dir-bridge trunk T1）。
 *
 * 装配：mock-http（mockllm/mock-1 单步文本回复）。观测面 = instance.mockLlm.requests
 * 全量 messages（system prompt 落 messages[0]，无顶层 system 字段——C6 定案）。
 *
 * 链路：设置页写侧通道新增全局绝对目录 → 等 config.agents 广播含探针（设置页可见
 * 基线，断链复现前提）→ 新建会话（cwd=任务仓根）→ 一轮 → 抽 <available_subagents>
 * 断言含探针 agent（name + 探针 .md 绝对路径 <location>）。
 *
 * 探针目录路径含空格（R-2：验证 JSON env 拼接对含空格路径无歧义）。
 */
import fs from 'node:fs'

import {
  attachEvidence,
  extractSubagentsBlock,
  firstFrameAgentDirs,
  firstMainRequest,
  makeProbeAgentDir,
  readDiscoveryAgentSection,
  setAgentDirs,
  singleTurnSession,
  waitForAgentBroadcast,
} from '../lib/adb-common.mjs'

const MODEL = 'mock-1'
const AGENT_NAME = 'adb-probe-global'

export const meta = {
  id: 'adb-agent-dir-global',
  priority: 'P0',
  title: 'T1 目标A正向·全局绝对目录：设置页新增扫描目录 → 新会话 <available_subagents> 含该目录 agent',
  covers: ['session.create', 'chat.send', 'chat.wait'],
  requires: ['mock-http'],
  llm: {
    responses: { [MODEL]: [{ text: 'adb-t1-ok', stopReason: 'stop' }] },
    mainModel: MODEL,
    subModel: MODEL,
    models: [MODEL],
  },
  estimateSec: 240,
  provable: [
    'U1：设置页添加全局扫描目录 → 新开会话里模型可见清单含该目录下的子代理（name + description + location）',
    '设置页可见基线（config.agents 广播含探针）——断链复现前提',
    'C：写侧受理（discovery.json agent.globalPaths 含探针路径原值）',
    'C：runtime 日志 + 探针目录 + 段全文证据三件套落档',
  ],
  notProvable: ['运行中旧会话热生效（L-A8 notProvable 登记：不承诺、不断言）'],
}

/** 设置页写侧：首帧 dirs 原样 + 新项（全局绝对路径），断言 reply 回显。 */
async function writeGlobalAgentDir(protocol, ev, probe) {
  const firstFrameDirs = await firstFrameAgentDirs(protocol)
  // since 必须在 setAgentDirs 之前捕获：reply 与广播是两个 ws 帧，reply resolve 时
  // 广播帧往往已入 events（trunk 首跑实证）——reply 后取 since 会把目标广播排除在
  // 等待窗口外恒超时。初始推送不含探针（写入发生在本步），不会误匹配。
  const since = protocol.events.length
  const newDirs = [...firstFrameDirs, { path: probe.dir, enabled: true, scope: 'global' }]
  const reply = await setAgentDirs(protocol, newDirs)
  ev.assert('B: config.setAgentDirs reply 回显原始入参（整体覆盖语义受理）', Array.isArray(reply?.dirs) && reply.dirs.at(-1)?.path === probe.dir, {
    channel: 'B',
    expected: `dirs 末项 path=${probe.dir}`,
    actual: `末项=${JSON.stringify(reply?.dirs?.at(-1))}`,
  })
  return since
}

/** 设置页可见基线 + C 通道写侧受理（discovery.json globalPaths 原值）。 */
async function assertBroadcastAndDiscovery(protocol, ev, dataDir, probe, since) {
  await waitForAgentBroadcast(protocol, (agents) => agents.some((a) => a.name === AGENT_NAME || a.id === AGENT_NAME), { since, timeoutMs: 30_000 })
  ev.assert('B: 设置页可见基线（config.agents 广播含探针 agent）', true, {
    channel: 'B',
    expected: `agents 含 ${AGENT_NAME}`,
    actual: '广播已含',
  })
  const discovery = readDiscoveryAgentSection(dataDir)
  const wroteGlobal = (discovery?.globalPaths ?? []).includes(probe.dir)
  ev.assert('C: 写侧受理（discovery.json agent.globalPaths 含探针路径原值）', wroteGlobal, {
    channel: 'C',
    expected: `globalPaths 含 ${probe.dir}`,
    actual: `globalPaths=${JSON.stringify(discovery?.globalPaths ?? [])}`,
  })
}

/** 新会话一轮，返回 mock 主请求（未留档即 blocker 抛出）。 */
async function turnAndCaptureRequest(protocol, ev, instance, repo) {
  const { sid } = await singleTurnSession(protocol, ev, {
    cwd: repo,
    label: 'T1 主会话',
    model: MODEL,
    text: '列出你现在可用的子代理',
    stepName: 'turn.main',
  })
  const req = firstMainRequest(instance, MODEL)
  ev.assert('B: mock 请求留档（裸 id 首个 200 stepIndex=0）', Boolean(req), {
    channel: 'B',
    expected: 'requests 含 model=mock-1 & status=200 & stepIndex=0',
    actual: `total=${instance.mockLlm.requests.length} models=${[...new Set(instance.mockLlm.requests.map((r) => r.model))].join(',')}`,
  })
  if (!req) throw new Error('mock 主请求未留档，无法抽取注入段', { hint: '检查 llm.responses 剧本与 modelOverride' })
  return { req, sid }
}

/** 注入段断言：段存在 + 探针 name + 探针 .md 绝对路径 location。 */
function assertSubagentsBlock(ev, block, probe, sid) {
  ev.assert('B: <available_subagents> 段存在于 system 消息', Boolean(block), {
    channel: 'B',
    expected: '段存在',
    actual: block ? `len=${block.length}` : 'null（messages[0] 无该段）',
  })
  const hasName = Boolean(block && block.includes(`<name>${AGENT_NAME}</name>`))
  ev.assert('U1: 段含探针 agent name', hasName, {
    channel: 'B',
    expected: `<name>${AGENT_NAME}</name>`,
    actual: block?.slice(0, 600) ?? 'null',
  })
  const hasLocation = Boolean(block && block.includes(`<location>${probe.mdPath}</location>`))
  ev.assert('U1: 段含探针 .md 绝对路径 <location>（resolve 不经 realpath 改写，空格路径原样）', hasLocation, {
    channel: 'B',
    expected: `<location>${probe.mdPath}</location>`,
    actual: hasLocation ? '含' : (block?.match(/<location>[^<]*probe[^<]*<\/location>/)?.[0] ?? '无探针 location'),
  })
  ev.step({ step: 'evidence.block', exitCode: hasName && hasLocation ? 0 : 1, stats: { sessionId: sid, blockLen: block?.length ?? 0 } })
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir, instance, repo } = ctx
  // 注意事项：「经设置页添加」= 设置页写侧通道（config.setAgentDirs 与设置页同一 handler），
  // 设置页渲染面不在本运行范围；config.setAgentDirs 是整体覆盖语义——「追加」= 连接首帧
  // config.agentDirs 的 dirs 原样 + 新项一起发送；mock 请求 model 是裸 id（mock-1）——
  // 全形 mockllm/mock-1 恒匹配不到（C1 定案）。

  // ── 1. 探针目录（路径含空格）+ 探针 agent .md ──────────────────
  const probe = makeProbeAgentDir('adb-t1 probe dir', AGENT_NAME, 'agent-dir-bridge T1 全局绝对目录探针')
  ev.step({
    step: 'probe.setup',
    exitCode: 0,
    stats: { probeDir: probe.dir, mdPath: probe.mdPath, spaces: probe.dir.includes(' ') },
  })

  try {
    // ── 2. 设置页写侧：首帧 dirs 原样 + 新项（全局绝对路径） ────────
    const since = await writeGlobalAgentDir(protocol, ev, probe)

    // ── 3. 设置页可见基线 + 写侧受理 ───────────────────────────
    await assertBroadcastAndDiscovery(protocol, ev, dataDir, probe, since)

    // ── 4. 新会话一轮，抽 <available_subagents> ────────────────────
    const { req, sid } = await turnAndCaptureRequest(protocol, ev, instance, repo)

    const block = extractSubagentsBlock(req.messages)
    assertSubagentsBlock(ev, block, probe, sid)

    attachEvidence(ev, { dataDir, probeDir: probe.dir, block, tag: 't1' })
    log(`T1 完成 sid=${sid} blockLen=${block?.length ?? 0}`)
  } finally {
    fs.rmSync(probe.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    ev.step({ step: 'probe.cleanup', exitCode: 0, stats: { removed: !fs.existsSync(probe.dir) } })
  }
}
