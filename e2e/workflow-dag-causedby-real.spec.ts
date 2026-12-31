// workflow 静态蓝图 DAG（动静结合）真实进程层 E2E：
// ① fork-join：effect → Promise.all([agent X, agent Y]) → agent 汇合——静态拓扑画出
//    分叉与汇合（并行组汇流总线 ×N 徽章存在），实例经 dispatchChain 精确挂接。
// ② 循环内多次调用同一调用点：静态骨架单节点多实例（不撑爆宽度）。
// ③ 老 run 无 dispatchChain（篡改落盘 journal 删字段）→ phase+名称 legacy 匹配仍出 DAG；
//    方言不可解析 run（静态蓝图缺席）→ 段控隐藏、回落列表、无伪可点 DAG 项。
import { test, expect, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { wsRoundTrip, type FauxStep } from './fixtures/launch-app-real'
import {
  launchOverlayApp,
  startProbeRun,
  openOverlayViaTrayRow,
  cleanupOverlayApp,
  makeSpecTempDir,
  WF_LIST_TAB_KEY,
  type OverlayAppHandle,
} from './fixtures/overlay-refactor-real-helpers'

type ProbeRunHandle = Awaited<ReturnType<typeof startProbeRun>>

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * E2E pi 宿主是否产出 dispatchChain：launchOverlayApp 启动真实 Electron + runtime，pi 子进程
 * 由 findPiExecutable 解析——dev 模式命中 apps/electron/resources/pi/pi-darwin-arm64 等上游
 * Bun 编译二进制（Bun/JSC 帧列非线性，启动探针按契约禁用捕获 → step 恒无 dispatchChain，走
 * legacy 名称挂接，见 dag/dispatch-frames.ts）；仅当回退到 PATH 的 Node pi 脚本（V8 宿主）
 * 时才恒产 dispatchChain。测试按此确定性能力分支硬断言，不用 undefined toEqual undefined。
 */
function computeExpectDispatchChain(): boolean {
  const resourcesPiDir = path.join(REPO_ROOT, 'apps/electron/resources/pi')
  const binPrefix = process.platform === 'darwin' ? 'pi-darwin-' : process.platform === 'linux' ? 'pi-linux-' : ''
  if (binPrefix !== '' && fs.existsSync(resourcesPiDir)) {
    const hasBunPiBinary = fs.readdirSync(resourcesPiDir).some((f) =>
      f.startsWith(binPrefix) && fs.statSync(path.join(resourcesPiDir, f)).isFile())
    if (hasBunPiBinary) return false
  }
  return true
}

const EXPECT_DISPATCH_CHAIN = computeExpectDispatchChain()
const HOST_ATTACH_LABEL = EXPECT_DISPATCH_CHAIN ? 'V8 宿主 dispatchChain 挂接' : 'Bun pi 宿主无 dispatchChain 走 legacy 挂接'

/** 场景公共清理：按已初始化句柄逐项回收（startProbeRun/launch 中途抛错也不漏 Electron 与临时目录）。 */
async function cleanupScenarioResources(
  app: OverlayAppHandle | undefined,
  run: ProbeRunHandle | undefined,
  dataDir: string,
): Promise<void> {
  if (app !== undefined) {
    await cleanupOverlayApp(app, run ? [run.closeListen] : [], ...(run ? [run.projectDir, dataDir] : [dataDir]))
    return
  }
  if (run) {
    run.closeListen()
    if (!process.env.PLAYWRIGHT_DEBUG_KEEP_DATA) fs.rmSync(run.projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
  if (!process.env.PLAYWRIGHT_DEBUG_KEEP_DATA) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
import { mainDispatchSteps, writeUserWorkflowScripts } from './fixtures/skill-reload-real-helpers'

test.setTimeout(240_000)

const SCRIPT_NAME = 'dag-causedby-probe'
/** run completed 等待预算（3 步 faux 短回复 + 逐步 pi spawn） */
const RUN_COMPLETED_TIMEOUT_MS = 100_000
/** RPC 条件轮询间隔（disconnect-recovery 同族口径） */
const WORKFLOW_POLL_MS = 500

/** 验收截图目录（模块顶层快照）：同 worker 串行下先跑的 right-drawer spec 会用
 * stripHostEnv 原地删除全部 TAIJI_* env，test body 里再读 process.env 已被剥——
 * spec 文件加载先于任何 test 执行，顶层快照不受同 worker 前序用例影响。 */
const SHOT_DIR = process.env.TAIJI_E2E_SHOT_DIR ?? ''

interface RunStepRpcView { // oe-exempt:20261230:test:跨进程序列化边界视图（runtime session.workflowNextList 回复形状描述，单实现常态，非待扩展接口）
  stepIndex?: number
  kind?: string
  name?: string
  phase?: string
  dispatchChain?: Array<{ line?: number; column?: number }>
}

interface RunRpcView { // oe-exempt:20261230:test:跨进程序列化边界视图（runtime session.workflowNextList 回复形状描述，单实现常态，非待扩展接口）
  runId?: string
  status?: string
  steps?: RunStepRpcView[]
  dag?: { nodes?: Array<{ id?: string; kind?: string; line?: number; col?: number }>; edges?: unknown[] }
}

let rpcSeq = 0

async function listRuns(port: number, sessionId: string): Promise<RunRpcView[]> {
  const id = `dag-list-${++rpcSeq}`
  const reply = await wsRoundTrip(port, { type: 'session.workflowNextList', id, payload: { sessionId } }, id, 30_000)
  return (reply.payload?.runs ?? []) as RunRpcView[]
}

/** 等 run completed（failed/cancelled/interrupted 提前抛错带终态诊断，不空等超时） */
async function waitForRunCompleted(port: number, sessionId: string, timeoutMs: number): Promise<RunRpcView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const runs = await listRuns(port, sessionId)
    const finished = runs.find((r) => r.status === 'completed')
    if (finished) return finished
    const dead = runs.find((r) => r.status === 'failed' || r.status === 'cancelled' || r.status === 'interrupted')
    if (dead) {
      throw new Error(`run 提前终局 status=${dead.status}（期望 completed）：${JSON.stringify(dead).slice(0, 400)}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`run 未在 ${timeoutMs}ms 内 completed（末态 ${JSON.stringify(runs).slice(0, 400)}）`)
    }
    await new Promise((r) => setTimeout(r, WORKFLOW_POLL_MS))
  }
}

/** dispatchChain 宿主能力确定性断言：V8 宿主恒带非空合法帧链；Bun/JSC pi 二进制宿主帧列
 * 探针不通过恒不带 dispatchChain（走 legacy 名称匹配，实例小卡 DOM 断言验证 legacy 挂接生效）。 */
function assertDispatchChainCapability(steps: RunStepRpcView[]): void {
  if (!EXPECT_DISPATCH_CHAIN) {
    expect(steps.every((s) => s.dispatchChain === undefined), 'Bun pi 宿主 dispatchChain 按契约恒缺席').toBe(true)
    return
  }
  for (const step of steps) {
    const chain = step.dispatchChain
    expect(Array.isArray(chain) && chain.length > 0, `V8 宿主 step ${step.stepIndex} 必带非空 dispatchChain`).toBe(true)
    expect(chain?.[0]?.line ?? 0).toBeGreaterThan(0)
    expect(chain?.[0]?.column ?? 0).toBeGreaterThan(0)
  }
}

/** 实例小卡可见性断言（effect 实例同样渲染——按下标集合）。 */
async function expectInstanceCardsVisible(page: Page, indexes: readonly number[]): Promise<void> {
  for (const index of indexes) {
    await expect(page.getByTestId(`wf-dag-instance-${index}`)).toBeVisible({ timeout: 10_000 })
  }
}

/** 托盘 → 固定列表 tab → runId 行点击 → 详情（runId 精确定位，不依赖「最近 run」启发） */
async function openRunDetailFromList(page: Page, runId: string): Promise<void> {
  await openOverlayViaTrayRow(page)
  await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
  await expect(page.getByTestId('wf-next-list')).toBeVisible({ timeout: 15_000 })
  const row = page.getByTestId(`wf-next-row-${runId}`)
  await expect(row).toBeVisible({ timeout: 30_000 })
  await row.click()
  await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
}

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SHOT_DIR) return
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, name) })
}

/** 画布局部截图：先「适应窗口」（fit-both 全图入视口、居中）再截 wf-next-dag 元素。 */
async function screenshotCanvas(page: Page, name: string): Promise<void> {
  if (!SHOT_DIR) return
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  await page.getByTestId('wf-next-dag-fit').click()
  await page.getByTestId('wf-next-dag').screenshot({ path: path.join(SHOT_DIR, name) })
}

// ── 场景 ① 脚本：effect 种子 → Promise.all 分叉 → agent 汇合（faux 三槽位演员）──

function forkJoinScript(): string {
  // 三 phase：seed(effect) → fanout(Promise.all 分叉) → merge(汇总)——静态蓝图应为
  // 3 个 phase 列从左到右 + 分叉/汇合各一条汇流总线（解析器单测已钉此产物）。
  return [
    '/* @pi-meta',
    `name: ${SCRIPT_NAME}`,
    'description: fork-join 静态蓝图 DAG 探针',
    "phases: ['seed', 'fanout', 'merge']",
    '*/',
    '',
    "phase('seed');",
    '',
    "const seed = await effect('time.now', {});",
    "if (!seed.ok) throw new Error(seed.error.code + ': ' + seed.error.message);",
    "phase('fanout');",
    'const [c, d] = await Promise.all([',
    `  agent({ prompt: "Reply with: CHARLIE-OK", model: "faux/faux-1-b", name: "charlie" }),`,
    `  agent({ prompt: "Reply with: DELTA-OK", model: "faux/faux-1-c", name: "delta" }),`,
    ']);',
    "if (!c.ok) throw new Error(c.error.code + ': ' + c.error.message);",
    "if (!d.ok) throw new Error(d.error.code + ': ' + d.error.message);",
    "phase('merge');",
    `const merged = await agent({ prompt: c.value + " / " + d.value, model: "faux/faux-1-reasoning", name: "merger" });`,
    'return [seed.value, c.value, d.value, merged.value];',
    '',
  ].join('\n')
}

function forkJoinFauxResponses(scriptPath: string): Record<string, FauxStep[]> {
  return {
    'faux/faux-1': mainDispatchSteps([scriptPath], '探针已在后台启动。'),
    'faux/faux-1-b': [{ text: 'CHARLIE-OK' }],
    'faux/faux-1-c': [{ text: 'DELTA-OK' }],
    'faux/faux-1-reasoning': [{ text: 'MERGER-OK' }],
  }
}

// ── 场景 ② 脚本：循环内同一调用点 3 次派发（同队列演员逐个消费）──

function loopScript(): string {
  return [
    '/* @pi-meta',
    `name: ${SCRIPT_NAME}`,
    'description: 循环同调用点 DAG 探针',
    "phases: ['loop']",
    '*/',
    '',
    "phase('loop');",
    '',
    "const items = ['a', 'b', 'c'];",
    'for (const item of items) {',
    `  const r = await agent({ prompt: "Reply with: WORKER-OK", model: "faux/faux-1-b", name: "worker" });`,
    "  if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);",
    '}',
    "return 'loop-done';",
    '',
  ].join('\n')
}

function loopFauxResponses(scriptPath: string): Record<string, FauxStep[]> {
  return {
    'faux/faux-1': mainDispatchSteps([scriptPath], '探针已在后台启动。'),
    'faux/faux-1-b': [{ text: 'WORKER-OK' }, { text: 'WORKER-OK' }, { text: 'WORKER-OK' }],
  }
}

// ── 场景 ③ 脚本：方言不可解析（agent 作值传递——运行时合法、静态蓝图缺席）──

function unsupportedScript(): string {
  return [
    '/* @pi-meta',
    `name: ${SCRIPT_NAME}`,
    'description: 方言不可解析 DAG 探针',
    "phases: ['ug']",
    '*/',
    '',
    "phase('ug');",
    '',
    'const dyn = agent;',
    `const r = await dyn({ prompt: "Reply with: DYN-OK", model: "faux/faux-1-b", name: "dyn-step" });`,
    "if (!r.ok) throw new Error(r.error.code + ': ' + r.error.message);",
    'return r.value;',
    '',
  ].join('\n')
}

function unsupportedFauxResponses(scriptPath: string): Record<string, FauxStep[]> {
  return {
    'faux/faux-1': mainDispatchSteps([scriptPath], '探针已在后台启动。'),
    'faux/faux-1-b': [{ text: 'DYN-OK' }],
  }
}

// ── 老 run 构造：逐行 JSON 重写、删除 step.started 的 dispatchChain 与 causedBy 字段
//（行数与 seq 不变，两字段均为 run-log-store 契约 optional——即合法老 run）。──

function stripRuntimeFactsFromRunLog(file: string): number {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  let stripped = 0
  const rewritten = lines.map((line) => {
    if (line.trim() === '') return line
    const event = JSON.parse(line) as Record<string, unknown>
    if (event.type === 'step.started') {
      delete event.dispatchChain
      delete event.causedBy
      stripped += 1
      return JSON.stringify(event)
    }
    return line
  })
  fs.writeFileSync(file, rewritten.join('\n'))
  return stripped
}

/** run journal 落盘路径（workflow-disconnect-recovery 同款推导：ext-sessions 树 workflow/runs） */
function runLogFileOf(dataDir: string, sessionId: string, runId: string): string {
  return path.join(dataDir, 'ext-sessions', sessionId, 'workflow', 'runs', `${runId}.jsonl`)
}

test(`WF-DAG ① fork-join：静态拓扑画出分叉与汇合（汇流总线）+ 实例挂接（${HOST_ATTACH_LABEL}）`, async ({ }, testInfo) => {
  const dataDir = makeSpecTempDir('taiji-wf-dag-fj-')
  const [scriptPath] = writeUserWorkflowScripts(dataDir, [{ name: SCRIPT_NAME, source: forkJoinScript() }])
  let appHandle: OverlayAppHandle | undefined
  let runHandle: ProbeRunHandle | undefined
  try {
    const app = await launchOverlayApp(forkJoinFauxResponses(scriptPath), { dataDir })
    appHandle = app
    const run = await startProbeRun(app.page, app.port, scriptPath, 'wf-dag-fj')
    runHandle = run
    const page = app.page
    const finished = await waitForRunCompleted(app.port, run.sessionId, RUN_COMPLETED_TIMEOUT_MS)
    const runId = finished.runId ?? ''
    expect(runId, 'completed run 应带 runId').not.toBe('')

    // RPC 对账：静态蓝图随视图下发（4 节点 = effect 种子 + 2 并行 agent + 汇合 agent；
    // phases = meta 声明序 seed→fanout→merge——与 phase() 字面量一致）
    const dag = finished.dag
    expect(dag, 'completed run 应带静态蓝图').toBeDefined()
    const nodeKinds = (dag?.nodes ?? []).map((n) => n.kind)
    expect(nodeKinds.filter((k) => k === 'agent')).toHaveLength(3)
    expect(nodeKinds.filter((k) => k === 'effect')).toHaveLength(1)
    // 汇合边存在：merger 有两条入边（分叉汇合不再是丢边单边）
    expect((dag?.edges ?? []).length).toBeGreaterThanOrEqual(4)

    // 宿主能力确定性断言：V8 宿主恒带非空合法帧链；Bun/JSC pi 二进制宿主帧列探针不通过
    // 恒不带 dispatchChain（走 legacy 名称匹配，下方实例小卡 DOM 断言验证 legacy 挂接生效）。
    const steps = finished.steps ?? []
    expect(steps).toHaveLength(4)
    assertDispatchChainCapability(steps)

    await openRunDetailFromList(page, runId)

    // 默认视图 = DAG（有静态蓝图），段控 DAG 侧激活
    await expect(page.getByTestId('wf-next-dag')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('wf-next-detail-view-dag')).toHaveAttribute('aria-selected', 'true')

    // 实例小卡 = 4 步全部挂接（effect 实例同样渲染）
    await expectInstanceCardsVisible(page, [0, 1, 2, 3])
    // 并行组汇流总线 ×N 徽章精确 2 枚（分叉 1→N 与汇合 N→1 各一条，DOM 文本 = ×2）
    const busBadges = page.locator('[data-testid^="wf-next-dag-bus-badge-"]')
    await expect(busBadges).toHaveCount(2)
    await expect(busBadges.first()).toBeVisible()
    expect(await busBadges.first().textContent()).toBe('×2')

    // 真几何断言：3 个 phase 分区列从左到右（cluster 根 testid 精确匹配，不混入 -title/-sub）
    const clusterSeed = page.locator('[data-testid="wf-next-dag-cluster-seed"]')
    const clusterFanout = page.locator('[data-testid="wf-next-dag-cluster-fanout"]')
    const clusterMerge = page.locator('[data-testid="wf-next-dag-cluster-merge"]')
    await expect(page.locator('[data-testid^="wf-next-dag-cluster-"]:not([data-testid*="-title"]):not([data-testid*="-sub"])')).toHaveCount(3)
    const boxSeed = await clusterSeed.boundingBox()
    const boxFanout = await clusterFanout.boundingBox()
    const boxMerge = await clusterMerge.boundingBox()
    expect(boxSeed).not.toBeNull()
    expect(boxFanout).not.toBeNull()
    expect(boxMerge).not.toBeNull()
    expect(boxSeed!.x, 'seed 列左缘 < fanout 列左缘').toBeLessThan(boxFanout!.x)
    expect(boxFanout!.x, 'fanout 列左缘 < merge 列左缘').toBeLessThan(boxMerge!.x)

    // charlie/delta 主卡同列纵排（两列间距远大于列内卡宽 → 实例小卡 x 相近、y 不同）
    const boxCharlie = await page.getByTestId('wf-dag-instance-1').boundingBox()
    const boxDelta = await page.getByTestId('wf-dag-instance-2').boundingBox()
    expect(boxCharlie).not.toBeNull()
    expect(boxDelta).not.toBeNull()
    expect(Math.abs(boxCharlie!.x - boxDelta!.x), '同列 x 相近').toBeLessThan(40)
    expect(Math.abs(boxCharlie!.y - boxDelta!.y), '纵排 y 错开').toBeGreaterThan(30)

    // 初始 zoom ≥75%（fit 修复后面板真值；组件单测已验：218 高过渡态 = 75%、
    // 正常面板 ≥520 高 = 100%——fit 数学封顶 1 不缩字；终局块限高后画布拿回高度）
    const zoomText = await page.getByTestId('wf-next-dag-zoom-value').textContent()
    expect(Number.parseInt(zoomText ?? '0', 10), `初始 zoom 应 ≥75%（实际 ${zoomText}）`).toBeGreaterThanOrEqual(75)

    // 选中 charlie 实例 → 上下游闭包边高亮（含分叉与汇合的总线主边）
    await page.getByTestId('wf-dag-instance-1').click()
    expect(await page.locator('[data-testid^="wf-next-dag-edge-"][data-highlighted="true"]').count()).toBeGreaterThan(0)
    await expect(page.locator('[data-testid^="wf-next-dag-node-"][data-selected="true"]')).toHaveCount(1)

    // 点击空白取消选中（动态取 svg bounds 左下内点——写死坐标会随窗口高度越过 svg 命中下方终局块）
    const svgBox = await page.getByTestId('wf-next-dag-svg').boundingBox()
    expect(svgBox).not.toBeNull()
    await page.getByTestId('wf-next-dag-svg').click({ position: { x: 5, y: (svgBox?.height ?? 200) - 10 } })
    await expect(page.locator('[data-testid^="wf-next-dag-node-"][data-selected="true"]')).toHaveCount(0)

    await screenshot(page, `dag-fork-join-${testInfo.workerIndex}.png`)
    await screenshotCanvas(page, 'dag-fork-join-canvas.png')

    // 切列表往返：DAG 卸载、4 行可见；切回 DAG 恢复
    await page.getByTestId('wf-next-detail-view-list').click()
    await expect(page.getByTestId('wf-next-dag')).toHaveCount(0)
    for (const index of [0, 1, 2, 3]) {
      await expect(page.getByTestId(`wf-next-step-${index}`)).toBeVisible()
    }
    await page.getByTestId('wf-next-detail-view-dag').click()
    await expect(page.getByTestId('wf-next-dag')).toBeVisible({ timeout: 10_000 })
  } finally {
    await cleanupScenarioResources(appHandle, runHandle, dataDir)
  }
})

test(`WF-DAG ② 循环同调用点：单节点多实例（不撑爆宽度；${HOST_ATTACH_LABEL}）`, async ({ }, testInfo) => {
  const dataDir = makeSpecTempDir('taiji-wf-dag-loop-')
  const [scriptPath] = writeUserWorkflowScripts(dataDir, [{ name: SCRIPT_NAME, source: loopScript() }])
  let appHandle: OverlayAppHandle | undefined
  let runHandle: ProbeRunHandle | undefined
  try {
    const app = await launchOverlayApp(loopFauxResponses(scriptPath), { dataDir })
    appHandle = app
    const run = await startProbeRun(app.page, app.port, scriptPath, 'wf-dag-loop')
    runHandle = run
    const page = app.page
    const finished = await waitForRunCompleted(app.port, run.sessionId, RUN_COMPLETED_TIMEOUT_MS)
    const runId = finished.runId ?? ''
    expect(runId).not.toBe('')

    // 静态骨架：循环体内调用点是一个节点
    expect((finished.dag?.nodes ?? []).length).toBe(1)

    // 3 次派发共享同一调用点：先按宿主能力确定性断言 chain 存在性（禁止全 undefined 恒等假绿），
    // 再比首帧坐标；Bun 宿主无 chain 时由下方「1 个静态节点下 3 张实例小卡」DOM 断言证明同点归一。
    const steps = finished.steps ?? []
    expect(steps).toHaveLength(3)
    if (EXPECT_DISPATCH_CHAIN) {
      const chains = steps.map((s) => s.dispatchChain)
      expect(chains.every((c) => Array.isArray(c) && c.length > 0)).toBe(true)
      const heads = chains.map((c) => c?.[0])
      expect(heads[0]).toBeDefined()
      expect(heads[0]).toEqual(heads[1])
      expect(heads[1]).toEqual(heads[2])
    } else {
      expect(steps.every((s) => s.dispatchChain === undefined)).toBe(true)
    }

    await openRunDetailFromList(page, runId)
    await expect(page.getByTestId('wf-next-dag')).toBeVisible({ timeout: 15_000 })
    // 单静态节点下 3 张实例小卡
    await expectInstanceCardsVisible(page, [0, 1, 2])
    expect(await page.locator('[data-testid^="wf-next-dag-node-"]').count()).toBeLessThanOrEqual(1)
    await screenshot(page, `dag-loop-${testInfo.workerIndex}.png`)
  } finally {
    await cleanupScenarioResources(appHandle, runHandle, dataDir)
  }
})

test('WF-DAG ③ 老 run 无 dispatchChain：legacy 匹配仍出 DAG；方言不可解析 run 段控隐藏回落列表', async ({ }, testInfo) => {
  // ── A. 老 run：跑一个 fork-join，重启后篡改 journal 删运行时事实字段 ──
  const dataDir = makeSpecTempDir('taiji-wf-dag-legacy-')
  const [scriptPath] = writeUserWorkflowScripts(dataDir, [{ name: SCRIPT_NAME, source: forkJoinScript() }])
  let appHandle: OverlayAppHandle | undefined
  let runHandle: ProbeRunHandle | undefined
  let runId = ''
  let sessionId = ''
  try {
    const app = await launchOverlayApp(forkJoinFauxResponses(scriptPath), { dataDir })
    appHandle = app
    const run = await startProbeRun(app.page, app.port, scriptPath, 'wf-dag-legacy')
    runHandle = run
    sessionId = run.sessionId
    const finished = await waitForRunCompleted(app.port, sessionId, RUN_COMPLETED_TIMEOUT_MS)
    runId = finished.runId ?? ''
    expect(runId).not.toBe('')
  } finally {
    // A 段重启前需保留 dataDir 供重启后扫盘找回 run（runId 为空说明未产出 run，直接全清）
    if (runId === '') {
      await cleanupScenarioResources(appHandle, runHandle, dataDir)
    } else if (appHandle) {
      await cleanupOverlayApp(appHandle, runHandle ? [runHandle.closeListen] : [], ...(runHandle ? [runHandle.projectDir] : []))
    }
  }

  const stripped = stripRuntimeFactsFromRunLog(runLogFileOf(dataDir, sessionId, runId))
  expect(stripped, 'journal 应含 4 条 step.started').toBe(4)

  // 重启：统一数组队列（restore 主 pi argv 无 --model，model-keyed 脚本会装载期抛错）
  let app2Handle: OverlayAppHandle | undefined
  try {
    const app2 = await launchOverlayApp([{ text: '重启后继续。' }], { dataDir })
    app2Handle = app2
    const page = app2.page
    const sidebarItem = page.locator(`[data-session-id="${sessionId}"]`).first()
    await expect(sidebarItem).toBeVisible({ timeout: 30_000 })
    await sidebarItem.click()
    await expect(page.getByTestId('composer-box')).toBeVisible({ timeout: 30_000 })
    const view = (await listRuns(app2.port, sessionId)).find((r) => r.runId === runId)
    expect(view, '重启后 workflowNextList 应能扫盘找回该 run').toBeDefined()
    for (const step of view?.steps ?? []) {
      expect(step.dispatchChain, `step ${step.stepIndex} 不应带 dispatchChain（老 run）`).toBeUndefined()
    }

    await openRunDetailFromList(page, runId)

    // legacy 匹配（phase 等值 + 名称正则）仍出静态骨架 DAG：4 实例全部挂接
    await expect(page.getByTestId('wf-next-dag')).toBeVisible({ timeout: 15_000 })
    for (const index of [0, 1, 2, 3]) {
      await expect(page.getByTestId(`wf-dag-instance-${index}`)).toBeVisible({ timeout: 10_000 })
    }
    await screenshot(page, `dag-legacy-${testInfo.workerIndex}.png`)
    await screenshotCanvas(page, 'dag-legacy-canvas.png')
  } finally {
    if (app2Handle) await cleanupOverlayApp(app2Handle, [], dataDir)
    else if (!process.env.PLAYWRIGHT_DEBUG_KEEP_DATA) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }

  // ── B. 方言不可解析 run：静态蓝图缺席 → 段控隐藏、恒列表 ──
  const ugDataDir = makeSpecTempDir('taiji-wf-dag-ug-')
  const [ugScriptPath] = writeUserWorkflowScripts(ugDataDir, [{ name: `${SCRIPT_NAME}-ug`, source: unsupportedScript() }])
  let ugAppHandle: OverlayAppHandle | undefined
  let ugRunHandle: ProbeRunHandle | undefined
  try {
    const app3 = await launchOverlayApp(unsupportedFauxResponses(ugScriptPath), { dataDir: ugDataDir })
    ugAppHandle = app3
    const ugRun = await startProbeRun(app3.page, app3.port, ugScriptPath, 'wf-dag-ug')
    ugRunHandle = ugRun
    const page = app3.page
    const finished = await waitForRunCompleted(app3.port, ugRun.sessionId, RUN_COMPLETED_TIMEOUT_MS)
    const ugRunId = finished.runId ?? ''
    expect(ugRunId).not.toBe('')
    // 运行时合法（步骤完成）但静态蓝图缺席
    expect(finished.dag).toBeUndefined()
    expect(finished.steps ?? []).toHaveLength(1)

    await openRunDetailFromList(page, ugRunId)
    // 段控整体隐藏（无伪可点 DAG 项），正文恒列表
    await expect(page.getByTestId('wf-next-detail-view-mode')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-detail-view-dag')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-dag')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-step-0')).toBeVisible({ timeout: 10_000 })
    await screenshot(page, `dag-unsupported-${testInfo.workerIndex}.png`)
  } finally {
    await cleanupScenarioResources(ugAppHandle, ugRunHandle, ugDataDir)
  }
})
