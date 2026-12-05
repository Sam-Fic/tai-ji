/**
 * T2 adb-agent-dir-project-relative —— 目标 A 正向·项目相对目录（agent-dir-bridge trunk T2）。
 *
 * 装配同 T1（mock-http）。覆盖「项目维度」半边与相对路径解析基准：
 * 临时 git 仓内建 probe-agents/adb-probe-project.md，设置页写侧新增 {path:'probe-agents',
 * scope:'project'}（相对路径，写侧不做存在性检查）→ 会话 cwd=临时仓根（workspaceRoot 与
 * cwd 同目录，「按 cwd 解析」与「按 workspaceRoot 解析」两种实现都成立）→ 抽段断言含
 * 探针且 location 为临时仓内绝对路径。
 *
 * 基线（L-A3 定稿）：相对路径下 config.agents 广播不可见（loadAgents 按 runtime 进程
 * cwd 解析、_projectRoot 未用——设置页假阴性），故本 case 不以「设置页可见」作基线，
 * 以 config.agentDirs 广播含 probe-agents（写侧受理）为基线。A-2 在 spawn 期按 session
 * cwd resolve 为绝对路径，天然绕开该假阴性。
 */
import fs from 'node:fs'

import {
  attachEvidence,
  extractSubagentsBlock,
  firstFrameAgentDirs,
  firstMainRequest,
  makeProbeGitRepo,
  readDiscoveryAgentSection,
  setAgentDirs,
  singleTurnSession,
} from '../lib/adb-common.mjs'

const MODEL = 'mock-1'
const AGENT_NAME = 'adb-probe-project'
const REL_DIR = 'probe-agents'

export const meta = {
  id: 'adb-agent-dir-project-relative',
  priority: 'P0',
  title: 'T2 目标A正向·项目相对目录：project scope 相对路径按 session cwd resolve → 新会话清单含探针',
  covers: ['session.create', 'chat.send', 'chat.wait'],
  requires: ['mock-http'],
  llm: {
    responses: { [MODEL]: [{ text: 'adb-t2-ok', stopReason: 'stop' }] },
    mainModel: MODEL,
    subModel: MODEL,
    models: [MODEL],
  },
  estimateSec: 240,
  provable: [
    'U2：设置页添加项目扫描目录（相对会话目录路径）→ 以该项目目录为 cwd 新开会话，清单含该目录下的子代理',
    'C：写侧受理相对路径（discovery.json agent.projectPaths 原值 probe-agents；写侧不做存在性检查）',
    'C：注入链按 session cwd resolve 为临时仓内绝对路径（<location> 落临时仓内）',
  ],
  notProvable: [
    '设置页对相对路径目录的 agent 可见性（L-A3 定稿：loadAgents 按 runtime 进程 cwd 解析，假阴性——不在本 case 断言面）',
  ],
}

/** 写侧受理：setAgentDirs 相对路径项 + 广播基线 + discovery.json projectPaths 原值。 */
async function writeAndAssertAcceptance(protocol, ev, dataDir) {
  const firstFrameDirs = await firstFrameAgentDirs(protocol)
  // 写侧受理基线：config.agentDirs 广播含 probe-agents（含 preset enabled:false 项的派生视图）。
  // since 在 setAgentDirs 之前捕获（reply 与广播是两个 ws 帧，reply 后取会排除目标帧——T1 同款）。
  const since = protocol.events.length
  const newDirs = [...firstFrameDirs, { path: REL_DIR, enabled: true, scope: 'project' }]
  const reply = await setAgentDirs(protocol, newDirs)
  ev.assert('B: config.setAgentDirs 受理相对路径（reply 回显原值）', Array.isArray(reply?.dirs) && reply.dirs.some((d) => d.path === REL_DIR && d.scope === 'project'), {
    channel: 'B',
    expected: `dirs 含 {path:${REL_DIR}, scope:project}`,
    actual: `dirs=${JSON.stringify((reply?.dirs ?? []).filter((d) => d.path === REL_DIR))}`,
  })

  // 写侧受理基线：config.agentDirs 广播含 probe-agents（含 preset enabled:false 项的派生视图）
  const dirsEvt = await protocol.waitFor(
    (e) => e.type === 'config.agentDirs' && (e.payload?.dirs ?? []).some((d) => d.path === REL_DIR),
    { since, timeoutMs: 30_000 },
  )
  ev.assert('B: 写侧受理基线（config.agentDirs 广播含 probe-agents）', Boolean(dirsEvt), {
    channel: 'B',
    expected: '广播 dirs 含 probe-agents',
    actual: dirsEvt ? '已含' : '30s 未观测到',
  })

  // C 通道：discovery.json projectPaths 原值
  const discovery = readDiscoveryAgentSection(dataDir)
  ev.assert('C: discovery.json agent.projectPaths 含相对路径原值', (discovery?.projectPaths ?? []).includes(REL_DIR), {
    channel: 'C',
    expected: `projectPaths 含 ${REL_DIR}`,
    actual: `projectPaths=${JSON.stringify(discovery?.projectPaths ?? [])}`,
  })
}

/** 会话一轮（cwd=临时仓根），返回 mock 主请求（未留档即抛出）。 */
async function turnAndCaptureRequest(protocol, ev, instance, repo) {
  const { sid } = await singleTurnSession(protocol, ev, {
    cwd: repo,
    label: 'T2 项目会话',
    model: MODEL,
    text: '列出你现在可用的子代理',
    stepName: 'turn.main',
  })
  const req = firstMainRequest(instance, MODEL)
  ev.assert('B: mock 请求留档（裸 id 首个 200 stepIndex=0）', Boolean(req), {
    channel: 'B',
    expected: 'requests 含 model=mock-1 & status=200 & stepIndex=0',
    actual: `total=${instance.mockLlm.requests.length}`,
  })
  if (!req) throw new Error('mock 主请求未留档')
  return { req, sid }
}

/** 注入段断言：段存在 + 探针 name + 临时仓内绝对路径 location。 */
function assertSubagentsBlock(ev, block, probe, sid) {
  ev.assert('B: <available_subagents> 段存在', Boolean(block), {
    channel: 'B',
    expected: '段存在',
    actual: block ? `len=${block.length}` : 'null',
  })
  const hasName = Boolean(block && block.includes(`<name>${AGENT_NAME}</name>`))
  ev.assert('U2: 段含探针 agent name（相对路径按 session cwd resolve 后进扫描）', hasName, {
    channel: 'B',
    expected: `<name>${AGENT_NAME}</name>`,
    actual: block?.slice(0, 600) ?? 'null',
  })
  const hasLocation = Boolean(block && block.includes(`<location>${probe.mdPath}</location>`))
  ev.assert('U2: <location> 为临时仓内绝对路径（spawn 期 resolve 成绝对，绕开 runtime cwd 错位）', hasLocation, {
    channel: 'B',
    expected: `<location>${probe.mdPath}</location>`,
    actual: hasLocation ? '含' : (block?.match(/<location>[^<]*probe[^<]*<\/location>/)?.[0] ?? '无探针 location'),
  })
  ev.step({ step: 'evidence.block', exitCode: hasName && hasLocation ? 0 : 1, stats: { sessionId: sid } })
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir, instance } = ctx
  // 注意事项：相对路径写侧不做存在性检查（partitionByScope 豁免）——受理基线 =
  // config.agentDirs 广播含 probe-agents；L-A3：相对路径下 config.agents 广播不可见
  //（设置页假阴性），本 case 不做该基线断言。

  // ── 1. 临时 git 仓 + probe-agents/adb-probe-project.md ──────────
  const probe = makeProbeGitRepo('adb-t2-repo', REL_DIR, AGENT_NAME, 'agent-dir-bridge T2 项目相对目录探针')
  ev.step({
    step: 'probe.setup',
    exitCode: 0,
    stats: { repo: probe.repo, relDir: REL_DIR, mdPath: probe.mdPath },
  })

  try {
    // ── 2. 设置页写侧：首帧 dirs 原样 + 相对路径新项（project scope） ──
    await writeAndAssertAcceptance(protocol, ev, dataDir)

    // ── 3. 会话 cwd=临时仓根，一轮，抽段 ────────────────────────────
    const { req, sid } = await turnAndCaptureRequest(protocol, ev, instance, probe.repo)
    const block = extractSubagentsBlock(req.messages)
    assertSubagentsBlock(ev, block, probe, sid)

    attachEvidence(ev, { dataDir, probeDir: probe.agentsDir, block, tag: 't2' })
    log(`T2 完成 sid=${sid}`)
  } finally {
    fs.rmSync(probe.repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    ev.step({ step: 'probe.cleanup', exitCode: 0, stats: { removed: !fs.existsSync(probe.repo) } })
  }
}
