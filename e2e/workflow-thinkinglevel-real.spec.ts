/**
 * Workflow agent() thinkingLevel REAL E2E —— 真实 runtime + pi 子进程 + faux LLM 演员
 * （L2.5 迁组，2026-09-15）。
 *
 * 验证目标：workflow script 里 agent({ model, thinkingLevel: "high" }) 的
 * thinkingLevel 端到端真实生效。观测表面（run log 事件流 + pi 子进程 session JSONL）：
 *
 * - TC1: `step.started`（kind='agent'）事件的 `model` 字段 = { provider:'faux',
 *        modelId:'faux-1-reasoning', thinkingLevel:'high' }——RPC `session.workflowNextEvents`
 *        与 run log 文件（`<dataDir>/ext-sessions/<sid>/workflow/runs/<runId>.jsonl`）双读对账
 * - TC2: 子进程 session JSONL 的 `thinking_level_change` / `model_change` entry ——
 *        pi 收到 --model provider/id:high 后真实落盘的状态（核心，确定性）
 * - TC3: run 视图 status='completed' + run log 恰一条 `run.settled` 且 outcome='completed'
 *        + 子进程 JSONL assistant 消息含 PROBE-OK（faux 演员跑完产出，凭证无关）
 *
 * 单实例共享：test.describe.serial + beforeAll 只启动一次真实 app、只派发一次探针 run，
 * 轮询 `session.workflowNextList` 到 completed 后一次拉齐 RPC 事件 / run log / 子进程
 * session 文件；TC1–TC3 只做轻量断言（afterAll 统一关 app、等 runtime 退出并清临时目录）。
 *
 * 关键认知（pi 子进程 JSONL 落盘格式）：
 * pi 以 --model provider/id:high 启动子进程时，启动即写两个 entry：
 *   {"type":"model_change","provider":"...","modelId":"..."}
 *   {"type":"thinking_level_change","thinkingLevel":"high"}
 * 断言查独立字段 thinkingLevel:"high"（禁止 grep ":high" 后缀）与行下标顺序。
 */
import { test, expect } from '@playwright/test'
import {
  launchRealApp,
  waitForRuntime,
  waitForExtensionsReady,
  wsRoundTrip,
  openListenWs,
  readRuntimeLogs,
  readPiLogs,
  type FauxStep,
} from './fixtures/launch-app-real'
import { cleanupOverlayApp } from './fixtures/overlay-refactor-real-helpers'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SAMPLE_PROJECT = path.join(REPO_ROOT, 'e2e', 'fixtures', 'sample-project')

/** 探针脚本名（与 fixture script 的 meta.name 一致） */
const PROBE_SCRIPT = 'thinkinglevel-probe'
/** 探针脚本请求的 model（faux reasoning 演员，档位含 high） */
const PROBE_PROVIDER = 'faux'
const PROBE_MODEL_ID = 'faux-1-reasoning'
/** 主对话 prompt（faux 队列步骤 1 直接 toolCall workflow_run，prompt 仅作 user 消息入 session） */
const PROBE_PROMPT = `请调用 workflow_run 工具运行 ${PROBE_SCRIPT} 脚本。`

const RUN_COMPLETED_TIMEOUT_MS = 90_000
const POLL_INTERVAL_MS = 500
const SUB_FILE_TIMEOUT_MS = 15_000

interface RunSummaryView {
  runId: string
  status: string
}

interface WorkflowEventView {
  seq: number
  type: string
  kind?: string
  model?: { provider?: string; modelId?: string; thinkingLevel?: string }
  outcome?: string
}

interface SessionJsonlEntry {
  type?: string
  provider?: string
  modelId?: string
  thinkingLevel?: string
  message?: { role?: string; content?: unknown }
}

interface SharedProbeContext {
  page: import('@playwright/test').Page
  port: number
  dataDir: string
  cleanup: () => Promise<void>
  listenWs: import('ws').default
  sessionId: string
  mainSessionFile: string | null
  runId: string
  rpcEvents: WorkflowEventView[]
  logEvents: WorkflowEventView[]
  subagentSessionFile: string
}

/**
 * model-keyed faux 响应脚本（faux-llm-ext loadScript 对象形态）：
 * - faux/faux-1（主进程）：workflow_run toolCall（绝对路径 name）→ 收尾文本
 * - faux/faux-1-reasoning（agent() 子进程，按 --model 选队）：PROBE-OK 文本
 */
function buildFauxScript(probePath: string): Record<string, FauxStep[]> {
  return {
    'faux/faux-1': [
      { toolCalls: [{ name: 'workflow_run', args: { name: probePath } }] },
      { text: 'workflow 已完成。' },
    ],
    [`${PROBE_PROVIDER}/${PROBE_MODEL_ID}`]: [
      { text: 'PROBE-OK' },
    ],
  }
}

/**
 * 预置 dataDir：workflow 探针脚本复制到 user 级 `<dataDir>/agent/workflows/`。
 * sample-project 祖先有 .bare 会致 project 级扫描根漂移，user 级是唯一可靠发现路径。
 */
function makePresetDataDir(): { dataDir: string; probePath: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-real-workflow-'))
  const probeSrc = path.join(SAMPLE_PROJECT, '.pi', 'workflows', `${PROBE_SCRIPT}.js`)
  if (!fs.existsSync(probeSrc)) throw new Error(`探针脚本 fixture 缺失: ${probeSrc}`)
  const userWorkflowsDir = path.join(dataDir, 'agent', 'workflows')
  fs.mkdirSync(userWorkflowsDir, { recursive: true })
  const probePath = path.join(userWorkflowsDir, `${PROBE_SCRIPT}.js`)
  fs.copyFileSync(probeSrc, probePath)
  return { dataDir, probePath }
}

/** 通过 WS 创建 session（真实进程层无需原生目录 dialog）。 */
async function createSession(port: number): Promise<{ sessionId: string; sessionFile?: string }> {
  const createReply = await wsRoundTrip(port, {
    type: 'session.create',
    id: 'wf-real-create',
    payload: { cwd: SAMPLE_PROJECT, label: 'wf-real-sample' },
  }, 'wf-real-create')
  expect(createReply.type).toBe('session.created')
  const session = createReply.payload.session as { id: string; sessionFile?: string }
  return { sessionId: session.id, sessionFile: session.sessionFile }
}

let rpcSeq = 0

/** session.workflowNextList RPC 拉取 run 视图数组。 */
async function listRuns(port: number, sessionId: string): Promise<RunSummaryView[]> {
  const id = `wf-tl-list-${++rpcSeq}`
  const reply = await wsRoundTrip(
    port,
    { type: 'session.workflowNextList', id, payload: { sessionId } },
    id,
  )
  return (reply.payload?.runs ?? []) as RunSummaryView[]
}

/** session.workflowNextEvents RPC 拉取 run 事件流（payload.events；结构化错误臂显式抛错）。 */
async function fetchRunEvents(port: number, sessionId: string, runId: string): Promise<WorkflowEventView[]> {
  const id = `wf-tl-events-${++rpcSeq}`
  const reply = await wsRoundTrip(
    port,
    { type: 'session.workflowNextEvents', id, payload: { sessionId, runId } },
    id,
  )
  const payload = reply.payload as { events?: WorkflowEventView[]; error?: { code: string; message: string } } | undefined
  if (payload?.error) {
    throw new Error(`workflowNextEvents 返回错误：${payload.error.code} — ${payload.error.message}`)
  }
  if (!Array.isArray(payload?.events)) {
    throw new Error(`workflowNextEvents 回执缺 events 数组：${JSON.stringify(reply.payload)}`)
  }
  return payload.events
}

function runLogFileOf(dataDir: string, sessionId: string, runId: string): string {
  return path.join(dataDir, 'ext-sessions', sessionId, 'workflow', 'runs', `${runId}.jsonl`)
}

/** 读 run log JSONL（不可读返回 null；事件行严格解析，残缺尾行跳过供追加期轮询）。 */
function readRunLogFile(file: string, allowPartialTail = false): WorkflowEventView[] | null {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const lines = raw.split('\n').filter((l) => l.trim() !== '')
    const out: WorkflowEventView[] = []
    for (let i = 0; i < lines.length; i++) {
      try {
        out.push(JSON.parse(lines[i]) as WorkflowEventView)
      } catch (err) {
        if (allowPartialTail && i === lines.length - 1) break
        throw err
      }
    }
    return out
  } catch {
    return null
  }
}

/** 递归扫描 dataDir 下所有 `.jsonl` 文件（排除 .finalized），mtime 新→旧。 */
function findAllJsonlFiles(dataDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        walk(p)
      } else if (e.isFile() && e.name.endsWith('.jsonl') && !e.name.endsWith('.finalized')) {
        out.push(p)
      }
    }
  }
  walk(dataDir)
  return out.sort((a, b) => {
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs } catch { return 0 }
  })
}

/** 读 pi session JSONL 为 entry 数组（不可读返回 null）。 */
function readSessionEntries(file: string): SessionJsonlEntry[] | null {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim()
    if (raw === '') return null
    return raw.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as SessionJsonlEntry)
  } catch {
    return null
  }
}

/**
 * 在 `<dataDir>` 下递归定位本子代理 session `.jsonl`：排除主 session 文件，按内容含
 * `type==='model_change'` 且 `modelId==='faux-1-reasoning'` 判定（run log 无 model_change
 * 事件类型，不会误命中）。
 */
function findProbeSubagentSessionFile(dataDir: string, mainSessionFile: string | null): string | null {
  const mainResolved = mainSessionFile ? path.resolve(mainSessionFile) : null
  for (const file of findAllJsonlFiles(dataDir)) {
    if (mainResolved !== null && path.resolve(file) === mainResolved) continue
    const entries = readSessionEntries(file)
    if (entries === null) continue
    if (entries.some((e) => e.type === 'model_change' && e.modelId === PROBE_MODEL_ID)) return file
  }
  return null
}

/** 失败诊断落盘（链路断裂时写 /tmp/<tc>-diag.json）。 */
function writeDiag(tc: string, dataDir: string, extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(`/tmp/${tc}-diag.json`, JSON.stringify({
    jsonlFiles: findAllJsonlFiles(dataDir).slice(0, 20).map((f) => path.basename(f)),
    runtimeLogsTail: readRuntimeLogs(dataDir).slice(-3000),
    piLogsTail: readPiLogs(dataDir).slice(-2000),
    ...extra,
  }, null, 2))
}

// ── 共享探针上下文（单实例单 run，三用例串行只读消费） ─────────────────────

let shared: SharedProbeContext | null = null

test.describe.serial('workflow agent() thinkingLevel 端到端', () => {
  test.beforeAll(async () => {
    test.setTimeout(240_000)
    const { dataDir, probePath } = makePresetDataDir()
    const { page, cleanup } = await launchRealApp({
      dataDir,
      faux: { responses: buildFauxScript(probePath) },
    })
    let port = 0
    let listenWs: import('ws').default | null = null
    try {
      await expect(page).toHaveTitle(/太极/)
      port = await waitForRuntime(dataDir, 30_000)
      expect(port).toBeGreaterThan(0)
      await waitForExtensionsReady(dataDir)

      const { sessionId, sessionFile } = await createSession(port)
      // 先开监听 WS（订阅 session 事件分区）再发 prompt，与真实进程层既有范式一致
      const listen = await openListenWs(port, sessionId)
      listenWs = listen.ws

      await wsRoundTrip(port, {
        type: 'message.send',
        id: 'wf-tl-send',
        payload: { sessionId, content: PROBE_PROMPT },
      }, 'wf-tl-send', 30_000)

      // 轮询 session.workflowNextList 直到探针 run completed（失败/取消立即报错带诊断）
      const deadline = Date.now() + RUN_COMPLETED_TIMEOUT_MS
      let completedRunId = ''
      while (Date.now() < deadline && completedRunId === '') {
        const runs = await listRuns(port, sessionId)
        const completed = runs.find((r) => r.status === 'completed')
        if (completed) {
          completedRunId = completed.runId
          break
        }
        const failed = runs.find((r) => r.status === 'failed' || r.status === 'cancelled')
        if (failed) {
          throw new Error(`探针 run 提前进入非预期状态 ${failed.status}（runId=${failed.runId}）`)
        }
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
      }
      if (completedRunId === '') {
        writeDiag('tc-probe', dataDir, { stage: 'wait-completed', runs: await listRuns(port, sessionId) })
        throw new Error('workflow 未在 90s 内 completed——未落盘见 /tmp/tc-probe-diag.json')
      }

      const rpcEvents = await fetchRunEvents(port, sessionId, completedRunId)
      const logEvents = readRunLogFile(runLogFileOf(dataDir, sessionId, completedRunId))
      expect(logEvents, 'run log 文件应存在且每行均为合法 JSON').toBeTruthy()
      expect(rpcEvents.length, 'workflowNextEvents 事件流应非空').toBeGreaterThan(0)
      expect(logEvents, 'run log 文件事件数应与 workflowNextEvents 一致').toHaveLength(rpcEvents.length)

      // 定位子进程 session JSONL（内容含 model_change faux-1-reasoning）
      const subDeadline = Date.now() + SUB_FILE_TIMEOUT_MS
      let subagentSessionFile: string | null = null
      while (subagentSessionFile === null && Date.now() < subDeadline) {
        subagentSessionFile = findProbeSubagentSessionFile(dataDir, sessionFile ?? null)
        if (subagentSessionFile === null) await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
      }
      if (subagentSessionFile === null) {
        writeDiag('tc-probe', dataDir, { stage: 'locate-subagent-file', runId: completedRunId })
      }
      expect(subagentSessionFile, '应按 model_change faux-1-reasoning 找到子进程 session JSONL').toBeTruthy()

      shared = {
        page,
        port,
        dataDir,
        cleanup,
        listenWs,
        sessionId,
        mainSessionFile: sessionFile ?? null,
        runId: completedRunId,
        rpcEvents,
        logEvents: logEvents!,
        subagentSessionFile: subagentSessionFile!,
      }
    } catch (err) {
      listenWs?.close()
      await cleanup()
      if (!process.env.PLAYWRIGHT_DEBUG_KEEP_DATA) {
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
      throw err
    }
  })

  test.afterAll(async () => {
    if (!shared) return
    await cleanupOverlayApp(
      { page: shared.page, port: shared.port, dataDir: shared.dataDir, cleanup: shared.cleanup },
      [() => shared?.listenWs.close()],
      shared.dataDir,
    )
    shared = null
  })

  // ── TC1: 脚本请求值落 run log step.started.model（确定性） ─────────────────────

  test('TC1: run log step.started 事件 model 含 thinkingLevel=high 与 faux-1-reasoning（脚本请求值 → run log 落账）', () => {
    const ctx = shared!
    for (const [source, events] of [['workflowNextEvents RPC', ctx.rpcEvents], ['run log 文件', ctx.logEvents]] as const) {
      const started = events.find((e) => e.type === 'step.started' && e.kind === 'agent')
      expect(started, `${source} 应含 kind=agent 的 step.started 事件`).toBeTruthy()
      expect(started!.model?.provider, `${source} step.started.model.provider`).toBe(PROBE_PROVIDER)
      expect(started!.model?.modelId, `${source} step.started.model.modelId`).toBe(PROBE_MODEL_ID)
      expect(started!.model?.thinkingLevel, `${source} step.started.model.thinkingLevel`).toBe('high')
    }
    console.log(`[TC1] 请求值验证通过: runId=${ctx.runId}, model=${PROBE_PROVIDER}/${PROBE_MODEL_ID}, thinkingLevel=high`)
  })

  // ── TC2: pi 真实生效值（核心，确定性） ─────────────────────────────────────────

  test('TC2: 子进程 JSONL 含 thinking_level_change high + model_change 且顺序正确（pi 真实生效）', () => {
    const ctx = shared!
    const entries = readSessionEntries(ctx.subagentSessionFile)
    expect(entries, '子进程 session 文件应可解析').toBeTruthy()

    const tlEntries = entries!.filter((e) => e.type === 'thinking_level_change')
    const mcEntries = entries!.filter((e) => e.type === 'model_change')
    expect(tlEntries.length, '子进程 JSONL 应含 thinking_level_change entry').toBeGreaterThan(0)
    expect(tlEntries.some((e) => e.thinkingLevel === 'high'), 'thinking_level_change 应含 thinkingLevel="high"').toBe(true)
    expect(mcEntries.length, '子进程 JSONL 应含 model_change entry').toBeGreaterThan(0)
    expect(mcEntries[0].provider, 'model_change.provider 应为 faux').toBe(PROBE_PROVIDER)
    expect(mcEntries[0].modelId, 'model_change.modelId 应为 faux-1-reasoning').toBe(PROBE_MODEL_ID)

    // 顺序契约：model_change 行下标 < thinking_level_change 行下标
    const mcIdx = entries!.findIndex((e) => e.type === 'model_change' && e.modelId === PROBE_MODEL_ID)
    const tlIdx = entries!.findIndex((e) => e.type === 'thinking_level_change')
    expect(mcIdx, '应定位到 faux-1-reasoning 的 model_change 行').toBeGreaterThanOrEqual(0)
    expect(tlIdx, '应定位到 thinking_level_change 行').toBeGreaterThanOrEqual(0)
    expect(mcIdx, 'model_change 应先于 thinking_level_change 落盘').toBeLessThan(tlIdx)
    console.log(`[TC2] pi 真实生效值验证通过: ${path.basename(ctx.subagentSessionFile)} (mcIdx=${mcIdx}, tlIdx=${tlIdx})`)
  })

  // ── TC3: 完整跑通（completed + run.settled + faux 演员产出） ─────────────────────

  test('TC3: run completed + run.settled 恰一条 outcome=completed + 子进程 JSONL assistant 含 PROBE-OK', async () => {
    const ctx = shared!
    // 核心断言 1：workflowNextList 该 run status === 'completed'
    const runs = await listRuns(ctx.port, ctx.sessionId)
    const runView = runs.find((r) => r.runId === ctx.runId)
    expect(runView, 'workflowNextList 应含目标 runId').toBeTruthy()
    expect(runView!.status).toBe('completed')

    // 核心断言 2：run log 恰一条 run.settled 且 outcome='completed'（磁盘与 RPC 双核对）
    const diskEvents = readRunLogFile(runLogFileOf(ctx.dataDir, ctx.sessionId, ctx.runId))
    expect(diskEvents, 'run log 文件应完整可读').toBeTruthy()
    const diskSettled = diskEvents!.filter((e) => e.type === 'run.settled')
    expect(diskSettled, 'run log 应恰一条 run.settled').toHaveLength(1)
    expect(diskSettled[0].outcome).toBe('completed')
    const rpcSettled = ctx.rpcEvents.filter((e) => e.type === 'run.settled')
    expect(rpcSettled, 'workflowNextEvents 应恰一条 run.settled').toHaveLength(1)
    expect(rpcSettled[0].outcome).toBe('completed')

    // 核心断言 3：子进程 JSONL 有 assistant 消息且文本含 PROBE-OK
    const entries = readSessionEntries(ctx.subagentSessionFile)
    expect(entries, '子进程 session 文件应可解析').toBeTruthy()
    const assistantMsgs = entries!.filter((e) => e.type === 'message' && e.message?.role === 'assistant')
    expect(assistantMsgs.length, '子进程 JSONL 应有 assistant 消息').toBeGreaterThan(0)
    const allText = assistantMsgs.map((e) => JSON.stringify(e.message?.content ?? '')).join(' ')
    expect(allText.includes('PROBE-OK'), '子进程 assistant 文本应含 PROBE-OK（faux 演员产出）').toBe(true)
    console.log(`[TC3] workflow 完整跑通: runId=${ctx.runId}, outcome=completed, assistant 消息=${assistantMsgs.length} 条`)
  })
})
