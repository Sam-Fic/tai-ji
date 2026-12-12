/**
 * T2 探针专用 helper（_lib.mjs 之外的增量，零修改共享资产）。
 *
 * - startRigWithTps：_lib.startRig 的 tps 节流变体——mock-llm 实例级 content 帧按
 *   字符节流（perCharMs = 1000/(tps*4)），用于制造「成员长时间在途」窗口供 abort
 *   场景命中 running 态。短文本队列（mock-1 / mock-sub）的节流开销为毫秒级。
 * - readJournalById：多 run 并存时按 runId 精读单文件 journal（_lib.readJournal
 *   只取目录第一个文件，两 run 并存后不可用）。
 * - reduceRun / readWorkflowNotifies：断言用途的最小折叠器与通知读取器。
 */
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repo, hostAgentDirOf } from './_lib.mjs'

const { createMockLlm } = await import(join(repo, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'mock-llm.mjs'))

/** 与 _lib.startRig 同款装配（models.json / settings.json / mock 实例），多传 tps。 */
export async function startRigWithTps(dirs, script, tps = 0) {
  const mock = await createMockLlm({ script, name: `wf2-${dirs.tmp.split('/').pop() ?? 'rig'}`, tps })
  // 与 _lib.startRig 同款：models/settings 落 taiji 宿主布局 <dataDir>/agent。
  const agentDir = hostAgentDirOf(dirs)
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'models.json'), `${JSON.stringify({
    providers: { mockllm: { name: 'Mock', api: 'openai-completions', baseUrl: mock.baseUrl, apiKey: 'k',
      models: [
        { id: 'mock-1', name: 'mock-1', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'mock-sub', name: 'mock-sub', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'mock-slow', name: 'mock-slow', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ] } },
  }, null, 2)}\n`)
  writeFileSync(join(agentDir, 'settings.json'), `${JSON.stringify({ defaultProvider: 'mockllm', defaultModel: 'mock-1', retry: { enabled: false } }, null, 2)}\n`)
  const cleanupMock = typeof mock.close === 'function' ? () => mock.close() : () => {}
  return { mock, cleanupMock }
}

/** 按 runId 精读 <runId>.jsonl（严格逐行 parse；文件不存在返回 undefined）。 */
export function readJournalById(runsDir, runId) {
  const path = join(runsDir, `${runId}.jsonl`)
  if (!existsSync(path)) return undefined
  return {
    path,
    runId,
    events: readFileSync(path, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)),
  }
}

/**
 * 断言用途的最小事件流折叠器（对齐 api.md 9 类事件契约的断言子集）：
 * step.started → running；step.settled → 终态（done/failed/cancelled）；
 * run.settled → 原子收敛全部 running 为 cancelled + lifecycle=terminal。
 */
export function reduceRun(events) {
  const steps = new Map()
  let lifecycle = 'created'
  let outcome
  let settledEvent
  for (const e of events) {
    if (e.type === 'run.created') lifecycle = 'running'
    else if (e.type === 'step.started') steps.set(e.stepIndex, { stepIndex: e.stepIndex, status: 'running', name: e.name })
    else if (e.type === 'step.settled') steps.set(e.stepIndex, { stepIndex: e.stepIndex, status: e.outcome, name: e.name ?? steps.get(e.stepIndex)?.name })
    else if (e.type === 'run.interrupted') lifecycle = 'interrupted'
    else if (e.type === 'run.settled') {
      settledEvent = e
      outcome = e.outcome
      lifecycle = 'terminal'
      for (const step of steps.values()) {
        if (step.status === 'running') step.status = 'cancelled'
      }
    }
  }
  return { lifecycle, outcome, settledEvent, steps: [...steps.values()] }
}

/** 主会话（及成员会话）JSONL 中的 workflow-result custom_message 通知列表。 */
export function readWorkflowNotifies(dirs) {
  const out = []
  const files = [];
  (function walk(dir) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (entry.name.endsWith('.jsonl')) files.push(p)
    }
  })(dirs.sessionsDir)
  for (const f of files) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (line.trim() === '' || !line.includes('"workflow-result"')) continue
      try {
        const entry = JSON.parse(line)
        if (entry.type === 'custom_message' && entry.customType === 'workflow-result') out.push(entry)
      } catch { /* 非完整行（EOF 撕裂窗口）跳过 */ }
    }
  }
  return out
}
