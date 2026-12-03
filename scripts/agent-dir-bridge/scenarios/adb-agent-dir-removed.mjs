/**
 * T3 adb-agent-dir-removed —— 目标 A 反向·移除目录后新会话不再列出（agent-dir-bridge trunk T3）。
 *
 * 装配同 T1，但 session A / B 分配不同 mock 模型（同模型两 session 共享游标——C3 定案：
 * B 首轮会拿到 A 的第二条 step）。探针目录为自定义绝对目录（非 preset 成员——preset
 * enabled:false 不进 discovery.json 但 core 硬编码槽照扫，移除 preset 对清单无效）。
 *
 * 步骤：写探针目录 → 新建 session A 断言清单含探针（复现正向）→ setAgentDirs 回写
 * 首帧原列表（整体覆盖=移除）→ 等 config.agents 广播不含探针 → 新建 session B 断言段
 * 不含探针且清单未整体塌陷（仍含内置 agent 条目）。不做 session A 热更新断言（notProvable）。
 */
import fs from 'node:fs'

import {
  attachEvidence,
  extractSubagentsBlock,
  firstFrameAgentDirs,
  firstMainRequest,
  makeProbeAgentDir,
  setAgentDirs,
  singleTurnSession,
  waitForAgentBroadcast,
} from '../lib/adb-common.mjs'

const PROVIDER = 'mockllm'
const MODEL_A = 'mock-a'
const MODEL_B = 'mock-b'
const AGENT_NAME = 'adb-probe-global'

export const meta = {
  id: 'adb-agent-dir-removed',
  priority: 'P0',
  title: 'T3 目标A反向·移除目录：回写首帧原列表（整体覆盖）→ 新会话清单不再含探针且未塌陷',
  covers: ['session.create', 'chat.send', 'chat.wait'],
  requires: ['mock-http'],
  llm: {
    responses: {
      [MODEL_A]: [{ text: 'adb-t3-a-ok', stopReason: 'stop' }],
      [MODEL_B]: [{ text: 'adb-t3-b-ok', stopReason: 'stop' }],
    },
    mainModel: MODEL_A,
    subModel: MODEL_A,
    models: [MODEL_A, MODEL_B],
  },
  estimateSec: 300,
  provable: [
    'U3：设置页移除扫描目录 → 新开会话清单不再列出该目录下的子代理（无残留、无跨会话缓存）',
    '正向复现前提：移除前 session A 清单含探针',
    '清单未整体塌陷：session B 段仍含内置 agent 条目（<agent> 形态非空段）',
  ],
  notProvable: ['session A 运行中热更新（L-A8 notProvable：新会话档位裁决，不承诺不断言）'],
}

export async function run(ctx) {
  const { protocol, ev, log, dataDir, instance } = ctx
  const gotchas = [
    'session A/B 必须不同 mock 模型——同模型共享队列游标（mock-llm.mjs），B 首轮会拿到 A 的第二条 step',
    '探针目录为自定义绝对目录：preset 成员移除对清单无效（core 硬编码槽照扫）',
    '回写用连接首帧 dirs 原列表（派生视图含 preset enabled:false 项，回灌安全——partitionByScope 跳过 enabled:false）',
  ]

  const probe = makeProbeAgentDir('adb-t3 probe dir', AGENT_NAME, 'agent-dir-bridge T3 移除反向探针')
  ev.step({ step: 'probe.setup', exitCode: 0, stats: { probeDir: probe.dir, mdPath: probe.mdPath } })

  try {
    // ── 1. 添加目录（同 T1） ────────────────────────────────────────
    const firstFrameDirs = await firstFrameAgentDirs(protocol)
    // since 在 setAgentDirs 之前捕获（reply 后取会排除目标广播帧——trunk 首跑实证）
    const sinceAdd = protocol.events.length
    const added = [...firstFrameDirs, { path: probe.dir, enabled: true, scope: 'global' }]
    await setAgentDirs(protocol, added)
    await waitForAgentBroadcast(protocol, (agents) => agents.some((a) => a.name === AGENT_NAME || a.id === AGENT_NAME), {
      since: sinceAdd,
      timeoutMs: 30_000,
    })
    ev.assert('B: 添加目录后设置页广播含探针', true, { channel: 'B', expected: '含探针', actual: '已含' })

    // ── 2. session A：清单含探针（复现正向） ────────────────────────
    const a = await singleTurnSession(protocol, ev, {
      cwd: '/tmp',
      label: 'T3 session A（正向）',
      model: MODEL_A,
      text: '列出可用的子代理',
      stepName: 'turn.sessionA',
    })
    const reqA = firstMainRequest(instance, MODEL_A)
    ev.assert('B: session A mock 请求留档', Boolean(reqA), { channel: 'B', expected: '留档', actual: `total=${instance.mockLlm.requests.length}` })
    if (!reqA) throw new Error('session A mock 主请求未留档')
    const blockA = extractSubagentsBlock(reqA.messages)
    ev.assert('正向复现: session A 段含探针 agent', Boolean(blockA && blockA.includes(`<name>${AGENT_NAME}</name>`)), {
      channel: 'B',
      expected: `<name>${AGENT_NAME}</name>`,
      actual: blockA ? '含' : '段缺失或不含',
    })

    // ── 3. 移除：回写首帧原列表（整体覆盖） ────────────────────────
    // since 在回写（移除）之前捕获——同款时序：移除的广播在 reply resolve 前已入 events
    const sinceRemove = protocol.events.length
    const reply = await setAgentDirs(protocol, firstFrameDirs)
    ev.assert('B: 回写首帧原列表受理', Array.isArray(reply?.dirs), {
      channel: 'B',
      expected: 'reply dirs 为首帧原列表',
      actual: `len=${reply?.dirs?.length ?? 'n/a'} 探针在场=${(reply?.dirs ?? []).some((d) => d.path === probe.dir)}`,
    })
    await waitForAgentBroadcast(protocol, (agents) => !agents.some((a) => a.name === AGENT_NAME || a.id === AGENT_NAME), {
      since: sinceRemove,
      timeoutMs: 30_000,
    })
    ev.assert('B: 移除后 config.agents 广播不含探针', true, { channel: 'B', expected: '不含探针', actual: '已不含' })

    // ── 4. session B：清单不含探针且未塌陷 ─────────────────────────
    const b = await singleTurnSession(protocol, ev, {
      cwd: '/tmp',
      label: 'T3 session B（反向）',
      model: MODEL_B,
      text: '列出可用的子代理',
      stepName: 'turn.sessionB',
    })
    const reqB = firstMainRequest(instance, MODEL_B)
    ev.assert('B: session B mock 请求留档', Boolean(reqB), { channel: 'B', expected: '留档', actual: `total=${instance.mockLlm.requests.length}` })
    if (!reqB) throw new Error('session B mock 主请求未留档')
    const blockB = extractSubagentsBlock(reqB.messages)
    ev.assert('U3: session B 段不含探针 agent（新会话生效，无残留/无跨会话缓存）', Boolean(blockB) && !blockB.includes(AGENT_NAME), {
      channel: 'B',
      expected: '段不含 adb-probe-global',
      actual: blockB ? (blockB.includes(AGENT_NAME) ? '仍含（残留）' : '不含') : 'null',
    })
    const intact = Boolean(blockB && blockB.includes('<agent>') && blockB.includes('<location>'))
    ev.assert('清单未整体塌陷: session B 段仍含内置 agent 条目', intact, {
      channel: 'B',
      expected: '段含 <agent> 条目',
      actual: blockB ? `agent 条目数=${(blockB.match(/<agent>/g) ?? []).length}` : 'null',
    })
    ev.step({ step: 'evidence.block', exitCode: intact ? 0 : 1, stats: { sessionA: a.sid, sessionB: b.sid } })

    attachEvidence(ev, { dataDir, probeDir: probe.dir, block: blockB, tag: 't3' })
    log(`T3 完成 A=${a.sid} B=${b.sid}`)
  } finally {
    fs.rmSync(probe.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    ev.step({ step: 'probe.cleanup', exitCode: 0, stats: { removed: !fs.existsSync(probe.dir) } })
  }
}
