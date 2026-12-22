/**
 * workflow 断连恢复语义 E2E（A2，workflow-next 域重做终态对齐 E2E-SKILLRELOAD-04）。
 *
 * faux LLM 层（L2.5，零 token）。场景：观察者 WS 断开期间 run 在途完成并落 run log
 * → 重连 `session.subscribe` → 主动拉取恢复 + GUI 收敛。
 *
 * 断连的实现载体：spec 自备 WS 客户端（`openListenWs`：auth + `session.subscribe`）
 * 扮演断连观察者——关闭它与关闭一个真实订阅者的协议效果相同。不强制 renderer 侧断网；
 * renderer 全程在线，其 GUI 收敛以托盘 workflow 呼吸点摘除为可见断言锚。
 *
 * 通过标准（对齐现行 workflow-next 契约，不依赖旧增量帧或 stateSnapshot last-value）：
 * - 断连窗口真实：关闭观察者 WS 时 run 在 `session.workflowNextList` 中为 running、
 *   托盘呼吸点在场、run log 文件存在且尚无 `run.settled`；
 * - 断连期间 run 完成：只读 run log 文件（`<dataDir>/ext-sessions/<sid>/workflow/runs/<runId>.jsonl`）
 *   直至出现 `run.settled` 且 `outcome==='completed'`（无需任何 WS 观察者在线）；
 * - GUI 收敛：run 完成后托盘 workflow `tray-widget-pulse` 计数归零（≤30s）；
 * - 重连主动拉取：`session.subscribe` 成功后，`session.workflowNextList` 返回该 run
 *   `status==='completed'` 且 ops 四键 `allowed` 全 false（终态无变更出边）；
 * - 事件流权威：`session.workflowNextEvents` 连续两次拉取一致，首事件 `seq===1` 且
 *   `type==='run.created'`，`seq` 从 1 严格连续，`run.settled` 恰 1 条；
 * - 负向：全程监听帧（断连前 + 重连后窗口）没有任何 `type==='session.workflowUpdate'` 帧。
 */
import { test, expect, type Page } from '@playwright/test'
import {
  launchRealApp,
  waitForRuntime,
  wsRoundTrip,
  openListenWs,
  waitForExtensionsReady,
  type WsFrame,
} from './fixtures/launch-app-real'
// 轨道判据共享（launch-app-real.ts assertRealRendererBundle 同源导出）：mock/real 两轨共用
// apps/electron/renderer/dist，MOCK_BUNDLE_MARKER 是「当前产物是 mock 构建」的判据
import { RENDERER_DIST_ASSETS, MOCK_BUNDLE_MARKER } from './fixtures/launch-app'
import fs from 'node:fs'
import path from 'node:path'
import {
  FAUX_TPS,
  SUB_MODEL_A,
  SUBAGENT_STREAM_CHARS,
  makeTempDir,
  makeSurvivalProbeSource,
  mainDispatchSteps,
  survivorSteps,
  writeUserWorkflowScripts,
} from './fixtures/skill-reload-real-helpers'
import { selectSessionInSidebar } from './fixtures/overlay-refactor-real-helpers'

const SESSION_LABEL = 'wf-disconnect-recovery'
const POLL_INTERVAL_MS = 500
const RUN_RUNNING_TIMEOUT_MS = 60_000
const RUN_SETTLED_TIMEOUT_MS = 180_000

interface RunSummaryView {
  runId: string
  status: string
  ops?: Record<string, { allowed?: boolean }>
}

interface RunLogEventView {
  seq: number
  type: string
  outcome?: string
}

/**
 * 轨道自保护：mock bundle 在场时本 faux 真实 app 层不适用，返回 skip 理由（null = 不 skip）。
 * 判据与 fixtures/launch-app-real.ts 的 assertRealRendererBundle 同源（MOCK_BUNDLE_MARKER）。
 */
function mockBundleSkipReason(): string | null {
  if (!fs.existsSync(RENDERER_DIST_ASSETS)) return null
  const mockAsset = fs
    .readdirSync(RENDERER_DIST_ASSETS)
    .filter((f) => f.endsWith('.js'))
    .find((f) => fs.readFileSync(path.join(RENDERER_DIST_ASSETS, f), 'utf8').includes(MOCK_BUNDLE_MARKER))
  if (!mockAsset) return null
  return (
    `轨道自保护：当前 renderer 产物是 mock bundle（assets/${mockAsset} 含 mock fixture 标记），` +
    '本 faux 真实 app 层需 real bundle——rebuild with: VITE_E2E=true pnpm run build:e2e（不传 VITE_MOCK）后再跑'
  )
}

function makeStreamText(tag: string): string {
  const unit = `${tag} disconnect probe stream line. `
  return unit.repeat(Math.ceil(SUBAGENT_STREAM_CHARS / unit.length))
}

let rpcSeq = 0

async function listRuns(port: number, sessionId: string): Promise<RunSummaryView[]> {
  const id = `a2-list-${++rpcSeq}`
  const reply = await wsRoundTrip(
    port,
    { type: 'session.workflowNextList', id, payload: { sessionId } },
    id,
  )
  return (reply.payload?.runs ?? []) as RunSummaryView[]
}

/** 轮询 workflowNextList 直到出现 running 的 run，返回其 runId。 */
async function pollRunningRunId(port: number, sessionId: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const runs = await listRuns(port, sessionId)
    const running = runs.find((r) => r.status === 'running')
    if (running) return running.runId
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
  }
  return ''
}

function runLogFileOf(dataDir: string, sessionId: string, runId: string): string {
  return path.join(dataDir, 'ext-sessions', sessionId, 'workflow', 'runs', `${runId}.jsonl`)
}

/** 只读 run log 文件为事件数组（追加期容忍末行未写完；文件不存在返回 null）。 */
function readRunLogFile(file: string): RunLogEventView[] | null {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '')
    const events: RunLogEventView[] = []
    for (let i = 0; i < lines.length; i++) {
      try {
        events.push(JSON.parse(lines[i]) as RunLogEventView)
      } catch {
        if (i === lines.length - 1) break // 末行正在追加，下一轮重读
        return null
      }
    }
    return events
  } catch {
    return null
  }
}

/** 断连期间只读 run log 轮询直到出现 run.settled 且 outcome='completed'。 */
async function waitForRunLogCompleted(file: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const events = readRunLogFile(file)
    const settled = events?.filter((e) => e.type === 'run.settled') ?? []
    if (settled.length > 0 && settled[0]?.outcome === 'completed') return true
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
  }
  return false
}

async function fetchRunEvents(port: number, sessionId: string, runId: string): Promise<RunLogEventView[]> {
  const id = `a2-events-${++rpcSeq}`
  const reply = await wsRoundTrip(
    port,
    { type: 'session.workflowNextEvents', id, payload: { sessionId, runId } },
    id,
  )
  const payload = reply.payload as { events?: RunLogEventView[]; error?: { code: string; message: string } } | undefined
  if (payload?.error) throw new Error(`workflowNextEvents 错误：${payload.error.code} — ${payload.error.message}`)
  if (!Array.isArray(payload?.events)) throw new Error('workflowNextEvents 回执缺 events 数组')
  return payload.events
}

/** 失败取证（appCleanup 之前调用）：logs 拷到固定路径，规避后续清理丢失现场。 */
function collectFailureArtifacts(dataDir: string): void {
  const keep = `/tmp/a2-failed-${Date.now()}`
  try {
    fs.mkdirSync(keep, { recursive: true })
    fs.cpSync(path.join(dataDir, 'logs'), path.join(keep, 'logs'), { recursive: true })
    fs.cpSync(path.join(dataDir, 'agent', 'logs'), path.join(keep, 'agent-logs'), { recursive: true })
    console.log(`[A2] 失败取证：logs -> ${keep}（dataDir=${dataDir}）`)
  } catch (e) {
    console.log(`[A2] 失败取证拷贝失败：${e}（dataDir=${dataDir}）`)
  }
}

/** 通过后的临时目录清理（mkdtemp 自建自删红线）。 */
function removeTempDirs(projectDir: string, dataDir: string): void {
  fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}

test('A2: WS 断开期间 run 完成 → 重连 session.subscribe + workflowNextList/Events 拉取恢复 + GUI 收敛', async () => {
  test.setTimeout(300_000)
  // 轨道自保护门：置于 mkdtemp 之前，skip 不留临时目录
  const bundleSkip = mockBundleSkipReason()
  test.skip(bundleSkip !== null, bundleSkip ?? '')
  // 前缀须短：<dataDir>/run/subagent-<pid>.sock 受 macOS UDS 路径 104B 上限约束
  const projectDir = makeTempDir('taiji-wf-disc-proj-')
  const dataDir = makeTempDir('taiji-wf-disc-data-')
  let listen1: { ws: import('ws').default; events: WsFrame[] } | null = null
  let listen2: { ws: import('ws').default; events: WsFrame[] } | null = null
  let appCleanup: (() => Promise<void>) | null = null
  let reachedEnd = false
  try {
    const probeName = 'disconnect-recovery-probe'
    const [probePath] = writeUserWorkflowScripts(dataDir, [
      { name: probeName, source: makeSurvivalProbeSource(probeName, SUB_MODEL_A, 'disconnect recovery probe') },
    ])
    const { page, cleanup } = await launchRealApp({
      dataDir,
      faux: {
        responses: {
          'faux/faux-1': mainDispatchSteps([probePath], 'workflow 已在后台启动。'),
          ...survivorSteps(SUB_MODEL_A, makeStreamText('D')),
        },
        tps: FAUX_TPS,
      },
    })
    appCleanup = cleanup

    await expect(page).toHaveTitle(/太极/)
    const port = await waitForRuntime(dataDir, 30_000)
    expect(port).toBeGreaterThan(0)
    const resolved = await waitForExtensionsReady(dataDir)
    if (resolved === 0) console.log('[warn] extensions not ready within timeout, continue anyway')

    const createReply = await wsRoundTrip(port, {
      type: 'session.create',
      id: 'a2-create',
      payload: { cwd: projectDir, label: SESSION_LABEL },
    }, 'a2-create')
    expect(createReply.type).toBe('session.created')
    const session = createReply.payload.session as { id: string }
    const sessionId = session.id

    await selectSessionInSidebar(page, SESSION_LABEL)
    // 先 listen 再发 prompt；该订阅 WS 随后作为「断连观察者」关闭
    listen1 = await openListenWs(port, sessionId)
    await wsRoundTrip(port, {
      type: 'message.send',
      id: 'a2-send',
      payload: { sessionId, content: '运行断连恢复探针脚本。' },
    }, 'a2-send', 30_000)

    // ── run 在途确认：workflowNextList running + 托盘呼吸点 + run log 无 run.settled ──
    const workflowBtn = page.locator('[data-testid="tray-widget-button"][data-widget-key="workflow"]')
    await expect(workflowBtn.getByTestId('tray-widget-pulse')).toBeVisible({ timeout: 60_000 })
    const runId = await pollRunningRunId(port, sessionId, RUN_RUNNING_TIMEOUT_MS)
    expect(runId, 'workflowNextList 应返回 status=running 的 runId').not.toBe('')

    const logFile = runLogFileOf(dataDir, sessionId, runId)
    await expect.poll(() => fs.existsSync(logFile), { timeout: 30_000 }).toBe(true)
    const eventsAtDisconnect = readRunLogFile(logFile) ?? []
    expect(
      eventsAtDisconnect.filter((e) => e.type === 'run.settled'),
      '断连时 run log 应尚无 run.settled（run 仍在途，断连窗口真实）',
    ).toHaveLength(0)

    // ── 断连：关闭观察者 WS 并等 close 事件确认已断开（非盲等）──
    const ws1 = listen1.ws
    const closed1 = new Promise<void>((resolve) => ws1.once('close', () => resolve()))
    ws1.close()
    await closed1
    console.log(`[A2] 观察者 WS 已断连（runId=${runId}，run 在途中）`)

    // ── 断连期间 run 完成：只读 run log 文件直至 run.settled outcome=completed ──
    const completedOffline = await waitForRunLogCompleted(logFile, RUN_SETTLED_TIMEOUT_MS)
    expect(completedOffline, '断连期间 run 应在 run log 落 run.settled outcome=completed').toBe(true)
    expect(ws1.readyState, '完成落盘时观察者 WS 应仍处于关闭态').toBe(3) // WebSocket.CLOSED

    // ── GUI 收敛（用户可见）：run 完成后托盘呼吸点摘除（≤30s）──
    await expect(
      workflowBtn.getByTestId('tray-widget-pulse'),
      'GUI 收敛：run 完成后托盘 workflow 呼吸点应摘除',
    ).toHaveCount(0, { timeout: 30_000 })

    // ── 重连 session.subscribe + 主动拉取 workflowNextList / workflowNextEvents ──
    const subReply = await wsRoundTrip(port, {
      type: 'session.subscribe',
      id: 'a2-resubscribe',
      payload: { sessionId },
    }, 'a2-resubscribe')
    expect(subReply.type, '重连 session.subscribe 应成功返回同名 reply').toBe('session.subscribe')
    // 常驻重连监听 WS（自带 session.subscribe）覆盖后续拉取窗口，采集推送帧做负向断言
    listen2 = await openListenWs(port, sessionId)

    const runsAfter = await listRuns(port, sessionId)
    const wfRun = runsAfter.find((r) => r.runId === runId)
    expect(wfRun, '重连后 workflowNextList 应含该 run').toBeTruthy()
    expect(wfRun!.status).toBe('completed')
    for (const key of ['stop', 'resume', 'discard', 'setModel']) {
      expect(wfRun!.ops?.[key]?.allowed, `终态 run ops.${key}.allowed 应为 false`).toBe(false)
    }

    const firstEvents = await fetchRunEvents(port, sessionId, runId)
    const secondEvents = await fetchRunEvents(port, sessionId, runId)
    expect(firstEvents.length, 'workflowNextEvents 事件流应非空').toBeGreaterThan(0)
    expect(firstEvents[0].seq).toBe(1)
    expect(firstEvents[0].type).toBe('run.created')
    for (let i = 0; i < firstEvents.length; i++) {
      expect(firstEvents[i].seq, `事件流第 ${i} 项 seq 应从 1 严格连续`).toBe(i + 1)
    }
    const settledEvents = firstEvents.filter((e) => e.type === 'run.settled')
    expect(settledEvents, 'run.settled 应恰 1 条').toHaveLength(1)
    expect(settledEvents[0].outcome).toBe('completed')
    expect(secondEvents, '连续两次 workflowNextEvents 拉取结果应一致').toEqual(firstEvents)

    // 负向：断连前 + 重连后拉取窗口内均不应出现任何 session.workflowUpdate 帧
    const legacyFrames = [...listen1.events, ...listen2.events].filter(
      (f: WsFrame) => f.type === 'session.workflowUpdate',
    )
    expect(legacyFrames, '不应再收到旧域 session.workflowUpdate 帧').toHaveLength(0)

    console.log('[A2] 通过：断连期间 run log completed / GUI 呼吸点归零 / 重连主动拉取终态与完整事件流 / 无旧增量帧')
    reachedEnd = true
  } finally {
    if (!reachedEnd) collectFailureArtifacts(dataDir)
    listen1?.ws.close()
    listen2?.ws.close()
    if (appCleanup) await appCleanup()
    if (reachedEnd) removeTempDirs(projectDir, dataDir)
  }
})
