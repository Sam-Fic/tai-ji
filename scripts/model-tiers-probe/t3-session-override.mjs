// T3：会话覆盖取代关系（真机）。
// 会话 A 写覆盖表（fast → mock-deep:low，与全局不同），会话 B 不写；A 与 B 各发
// 消息 → A 的注入段按 A 表、B 按全局默认表；改全局默认表 → A 不受影响、B 下一条
// 消息见新表；删 A 覆盖文件 → A 回落默认表。
// 预期 contains：RESULT fail=0 / A_SOURCE=session / B_SOURCE=global / A_UNAFFECTED_BY_GLOBAL=1 / A_AFTER_CLEAR=global
import { Probe, createMockLlm, setupDirs, startPi, rmRf, writeSessionTiers, deleteSessionTiers } from './harness.mjs'

const probe = new Probe()
let dirs, mock, piA, piB

const GLOBAL_V1 = [
  { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
  { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
]
const A_OVERRIDE = [
  { id: 'fast', model: 'mockllm/mock-deep', thinkingLevel: 'low' },
  { id: 'deep', model: 'mockllm/mock-fast', thinkingLevel: 'low' },
]
const GLOBAL_V2 = [
  { id: 'fast', model: 'mockllm/mock-main', thinkingLevel: 'low' },
  { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'xhigh' },
]

async function cleanup() {
  await piA?.close()
  await piB?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

/** 最新一条主进程请求里 fast 条目的「model:thinkingLevel」（无段/无条目 → null）。 */
function fastRowLatest() {
  const req = [...mock.requests].reverse().find((r) => r.model === 'mock-main')
  if (!req) return null
  const base = req.system.slice(Math.max(0, req.system.indexOf('<available_model_tiers>')))
  const m = /<tier><id>fast<\/id><model>([^<]+)<\/model>(?:<thinkingLevel>([^<]+)<\/thinkingLevel>)?/.exec(base)
  return m ? `${m[1]}${m[2] ? `:${m[2]}` : ''}` : null
}

async function main() {
  // 本 case 无派发——全部请求 text 兜底（main 计划为空 → 超出即 'done' text）。
  mock = await createMockLlm({})
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers(GLOBAL_V1)
  piA = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 't3a' })
  piB = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 't3b' })

  // ① A 首条消息（仅为让 pi 会话文件落盘拿 sessionId）
  await piA.promptDialog('a1')
  const sidA = await piA.findSessionId()

  // ② 写 A 覆盖表（探针自任写方——runtime 写服务不在主干范围）
  writeSessionTiers(dirs.dataDir, sidA, A_OVERRIDE)

  // ③ B 首条消息：B 段 = 全局 v1（B_SOURCE=global）
  await piB.promptDialog('b1')
  const bFast = fastRowLatest()
  probe.assert('B_SOURCE', bFast === 'mockllm/mock-fast:medium', `B_SOURCE=global fastRow=${JSON.stringify(bFast)}`)

  // ④ A 第二条消息：A 段 = A 覆盖表（A_SOURCE=session）
  await piA.promptDialog('a2')
  const aFast = fastRowLatest()
  probe.assert('A_SOURCE', aFast === 'mockllm/mock-deep:low', `A_SOURCE=session fastRow=${JSON.stringify(aFast)}`)

  // ⑤ 改全局默认表
  dirs.writeGlobalTiers(GLOBAL_V2)

  // ⑥ A 第三条消息：A 不受影响（A_UNAFFECTED_BY_GLOBAL=1）
  await piA.promptDialog('a3')
  const aFast3 = fastRowLatest()
  probe.assert(
    'A_UNAFFECTED_BY_GLOBAL',
    aFast3 === 'mockllm/mock-deep:low',
    `A_UNAFFECTED_BY_GLOBAL=1 fastRow=${JSON.stringify(aFast3)}`,
  )

  // ⑦ B 第二条消息：B 见新全局表
  await piB.promptDialog('b2')
  const bFast2 = fastRowLatest()
  probe.assert('B_SOURCE_V2', bFast2 === 'mockllm/mock-main:low', `B_SOURCE=global fastRow=${JSON.stringify(bFast2)}`)

  // ⑧ 删 A 覆盖文件 → A 回落默认表（A_AFTER_CLEAR=global）
  deleteSessionTiers(dirs.dataDir, sidA)
  await piA.promptDialog('a4')
  const aFast4 = fastRowLatest()
  probe.assert(
    'A_AFTER_CLEAR',
    aFast4 === 'mockllm/mock-main:low',
    `A_AFTER_CLEAR=global fastRow=${JSON.stringify(aFast4)}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[t3] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
