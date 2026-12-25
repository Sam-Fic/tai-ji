/**
 * overlay 工作区真实进程层 E2E —— T1 / T3 / T4 / T5 / T6 / B5 / B15 七 case。
 *
 * 装配形态：launchRealApp（真实 Electron + runtime + pi 子进程 + faux LLM 演员，零 token），
 * workflow run 经 workflow_run 通道起跑新域脚本（单步 agent 探针，脚本契约含 name/prompt
 * 与 StepOutcomeEnvelope 检查），scheduler 经 dataDir store 预置 + restore，canvas 经 WS
 * canvas.mutate 播种。workflow 列表/详情/操作条均读新域 wf-next-* 视图面与
 * session.workflowNextList / workflowAction 数据通道。
 *
 * 状态覆盖分界：列表 empty/error/loading 三态、详情加载态等确定性分支由组件测试
 * （workflow-next-panes 等）承载；本 spec 承载真机集成面（两层 tab 壳与跨会话隔离、
 * 新域操作条 ops 序列、scheduler 写锚定、画布三态与自动唤起、样式与最小窗）。
 *
 * 运行（真实进程层，空载串行）：
 *   前置：VITE_E2E=true pnpm run build:e2e（real renderer bundle）
 *   npx playwright test e2e/overlay-refactor-real.spec.ts --grep "T1 " --reporter=list
 */
import { test, expect, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import {
  launchOverlayApp,
  startProbeRun,
  createSessionOnly,
  selectSessionInSidebar,
  waitForWorkflowRecords,
  openOverlayViaTrayRow,
  openCanvasViaTrayRow,
  selectOverlaySegment,
  seedCanvas,
  canvasMutate,
  listCanvasIds,
  expectComputedStyle,
  cleanupOverlayApp,
  makeSpecTempDir,
  WF_LIST_TAB_KEY,
  killDataDirPiProcesses,
} from './fixtures/overlay-refactor-real-helpers'
import {
  FAUX_TPS,
  SUB_MODEL_A,
  REASONING_MODEL,
  OVERLAY_STREAM_DEFAULT_CHARS,
  overlayStreamText,
  writeOverlaySingleScript,
} from './fixtures/overlay-refactor-workflow-fixtures'
import { mainDispatchSteps } from './fixtures/skill-reload-real-helpers'

test.setTimeout(300_000)

// ── 共用装配 ─────────────────────────────────────────────────────────────────

interface RunHandle { // oe-exempt:20261217:test:真机夹具单一形态 run 句柄视图（形态差异经 fixture 参数覆盖，非待扩展接口）
  sessionId: string
  projectDir: string
  closeListen: () => void
}

type AppHandle = Awaited<ReturnType<typeof launchOverlayApp>>

/**
 * 快终局探针 run 装配：单步脚本（模型槽队首 = 短应答）× N run（主队列按会话重放派发）。
 * faux 队列按 pi 进程播种、每子进程只消费自己队列的队首（faux-llm-ext 语义），故短应答
 * 队首让所有 run 的单步调用即时完成——T1/T6 的 tab/样式断言不依赖 running 态。
 * 需要 running 态的用例用 launchWithPinnedRun（长流队首演员）。
 */
async function launchWithProbeRuns(opts: {
  runningCount: number
  label: string
}): Promise<{ app: AppHandle; runs: RunHandle[]; scriptPath: string }> {
  const dataDir = makeSpecTempDir('taiji-overlay-spec-')
  const singlePath = writeOverlaySingleScript(dataDir, 'overlay-single-probe', SUB_MODEL_A)
  const dispatch = mainDispatchSteps(
    Array.from({ length: opts.runningCount }, () => singlePath),
    '探针已在后台启动。',
  )
  const app = await launchOverlayApp(
    { 'faux/faux-1': dispatch, [SUB_MODEL_A]: [{ text: 'ok.' }] },
    { dataDir, tps: FAUX_TPS },
  )
  const runs: RunHandle[] = [await startProbeRun(app.page, app.port, singlePath, opts.label)]
  for (const run of runs) await waitForWorkflowRecords(app.port, run.sessionId)
  return { app, runs, scriptPath: singlePath }
}

/**
 * 长流钉住装配（单脚本单 run，run 在途跨断言窗）：模型槽队首 = 长流（默认 4000 chars
 * ≈100s @ FAUX_TPS=10），单步调用持续流式 → run 全程 running（T3 在途操作序列用）。
 */
async function launchWithPinnedRun(opts: {
  label: string
  scriptName?: string
  subModel?: string
  streamChars?: number
}): Promise<{ app: AppHandle; run: RunHandle }> {
  const dataDir = makeSpecTempDir('taiji-overlay-spec-')
  const subModel = opts.subModel ?? SUB_MODEL_A
  const scriptPath = writeOverlaySingleScript(dataDir, opts.scriptName ?? 'overlay-single-probe', subModel)
  const app = await launchOverlayApp(
    {
      'faux/faux-1': mainDispatchSteps([scriptPath], '探针已在后台启动。'),
      [subModel]: [{ text: overlayStreamText(opts.streamChars ?? OVERLAY_STREAM_DEFAULT_CHARS) }],
    },
    { dataDir, tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, scriptPath, opts.label)
  await waitForWorkflowRecords(app.port, run.sessionId)
  return { app, run }
}

// ── L2 tab 操作 helper ─────────────────────────────────────────────────────────────

/**
 * 列表行定位选择器：行 testid 前缀与行内子锚（-status/-elapsed）同前缀，
 * 裸前缀选择器会把子锚计入行集；行 Button 独持 data-status 属性，以「前缀 + 有 data-status」
 * 收敛到行集合（子锚无该属性，结构性排除）。
 */
const LIST_ROW_SELECTOR = '[data-testid^="wf-next-row-"][data-status]'

/**
 * 画布列表行定位选择器：行 testid（`canvas-list-row-<canvasId>`）与行内子锚
 * （`-row-phase`/`-row-mustfix`）同前缀，裸前缀每行计 3 元素；排除固定子锚名。
 */
const CANVAS_ROW_SELECTOR =
  '[data-testid^="canvas-list-row-"]:not([data-testid="canvas-list-row-phase"]):not([data-testid="canvas-list-row-mustfix"])'

/** 打开目标 run 详情：固定列表行点击（core openRunTab） */
async function openRunDetailFromList(page: Page, runId: string): Promise<void> {
  await page.getByTestId(`wf-next-row-${runId}`).click()
  await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
}

/** 关闭激活 L2 tab（独立关闭钮；键随当前激活 tab 动态取，关闭钮随 tab 消失收敛） */
async function closeActiveL2Tab(page: Page): Promise<void> {
  const active = page.locator('[data-testid^="overlay-l2-tab-"][aria-selected="true"]')
  const testid = (await active.getAttribute('data-testid')) ?? ''
  const closeBtn = page.locator(`[data-testid="overlay-l2-tab-close-${testid.replace('overlay-l2-tab-', '')}"]`)
  await closeBtn.click()
  await expect(closeBtn).toHaveCount(0, { timeout: 10_000 })
}

// ── T1: 两层 tab 结构 / 关闭回退 / 跨会话重建 / 焦点回 composer ──────────────

test('T1 两层 tab（L1 四段唯一关闭钮、L2 固定列表+run 详情 tab）、关闭回退、跨会话重建、焦点回 composer', async () => {
  // 主会话 3 run（列表多行 + run tab 左邻回退）；对照会话在跨会话腿前起动（避免其
  // selectSessionInSidebar 改变焦点，引出时列表仅入口 run 一行）
  const { app, runs, scriptPath } = await launchWithProbeRuns({ runningCount: 3, label: 'overlay-t1' })
  const { page } = app
  try {
    // 入口链：托盘行点击 → 浮层打开并定位该 run（L2 run tab 激活）
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })

    // L1 四段 + 唯一关闭钮（44px 栏；role=tablist）
    await expect(page.getByTestId('overlay-l1-tablist')).toHaveRole('tablist')
    await expect(page.getByTestId('overlay-l1-workflow')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('overlay-l1-scheduler')).toBeVisible()
    await expect(page.getByTestId('overlay-l1-canvas')).toBeVisible()
    await expect(page.getByTestId('overlay-l1-artifact')).toBeVisible()
    await expect(page.getByTestId('overlay-close')).toHaveCount(1)

    // L2：固定列表 tab（不可关闭）+ 入口 run tab（状态点 + 激活态）
    const fixedTab = page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`)
    const activeRunTab = page.locator('[data-testid^="overlay-l2-tab-run:"]')
    await expect(fixedTab).toBeVisible()
    await expect(fixedTab.locator('[data-testid^="overlay-l2-tab-close-"]')).toHaveCount(0)
    await expect(activeRunTab).toHaveCount(1)
    await expect(activeRunTab).toHaveAttribute('aria-selected', 'true')
    await expect(activeRunTab.locator('[data-testid="overlay-l2-tab-dot"]')).toBeVisible()

    // 从列表打开一个非入口 run → 双 run tab（按 runId 排除入口已开的 run）；
    // 关闭激活 tab 落左邻；关最后一张回固定列表。
    const entryTestid = (await activeRunTab.getAttribute('data-testid')) ?? ''
    const entryRunId = entryTestid.replace('overlay-l2-tab-run:', '')
    await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
    await expect(page.getByTestId('wf-next-list')).toBeVisible()
    const otherRow = page
      .locator(`${LIST_ROW_SELECTOR}:not([data-testid="wf-next-row-${entryRunId}"])`)
      .first()
    await expect(otherRow).toBeVisible({ timeout: 20_000 })
    const openedRunId = ((await otherRow.getAttribute('data-testid')) ?? '').replace('wf-next-row-', '')
    await openRunDetailFromList(page, openedRunId)
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(2)
    await closeActiveL2Tab(page)
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(1)
    await closeActiveL2Tab(page)
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(0)
    await expect(fixedTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('wf-next-list')).toBeVisible()

    // 未选 run tab = 列表形态（详情不挂载）
    await expect(page.getByTestId('wf-next-detail')).toHaveCount(0)

    // Esc 关浮层 → 焦点回 composer
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    await expect(page.getByTestId('composer-box')).toBeVisible()
    const focusedInComposer = await page.evaluate(() => {
      const el = document.activeElement
      return el !== null && el.closest('[data-testid="composer-box"]') !== null
    })
    expect(focusedInComposer, '关闭浮层焦点回 composer').toBe(true)

    // 重开（同入口）→ 按入口重建：详情 tab 重新激活（用户关闭的 tab 集不复活）
    const reopened = await openOverlayViaTrayRow(page)
    await expect(reopened.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(1)

    // 跨会话入口重建 workspace：对照会话 B（自有 run）→ 切到 B 经入口打开 → 仅 B 一张 run tab
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    const other = await startProbeRun(page, app.port, scriptPath, 'overlay-t1-2')
    runs.push(other)
    await waitForWorkflowRecords(app.port, other.sessionId)
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(1)
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), ...runs.map((r) => r.projectDir))
  }
})

// ── T3: workflow-next 操作条 ops 驱动序列（running → interrupted → cancelled） ──

test('T3 操作条 ops 驱动：running 可用操作 → stop 中断 → discard 取消 → 终态操作全隐', async () => {
  const { app, run } = await launchWithPinnedRun({
    label: 'overlay-t3',
    subModel: SUB_MODEL_A,
    streamChars: OVERLAY_STREAM_DEFAULT_CHARS,
  })
  const { page } = app
  try {
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('wf-next-detail-name')).toBeVisible()

    // running：stop / discard / setModel 可见，resume 计数 0
    await expect(page.getByTestId('wf-next-op-stop')).toBeVisible()
    await expect(page.getByTestId('wf-next-op-discard')).toBeVisible()
    await expect(page.getByTestId('wf-next-op-setModel')).toBeVisible()
    await expect(page.getByTestId('wf-next-op-resume')).toHaveCount(0)

    // stop → interrupted（非终态：op 变为 resume/discard/setModel 可用）
    await page.getByTestId('wf-next-op-stop').click()
    await expect(page.getByTestId('wf-next-op-resume')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('wf-next-op-stop')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-interrupted-reason')).toBeVisible()
    await expect(page.getByTestId('wf-next-detail-status')).toContainText('已中断')
    await expect(page.getByTestId('wf-next-op-discard')).toBeVisible()
    await expect(page.getByTestId('wf-next-op-setModel')).toBeVisible()

    // discard → cancelled 终态：四个操作钮全不渲染，操作条内零残留子控件（空容器 0 高度）
    await page.getByTestId('wf-next-op-discard').click()
    await expect(page.getByTestId('wf-next-detail-status')).toContainText('已取消', { timeout: 20_000 })
    await expect(page.getByTestId('wf-next-op-stop')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-op-resume')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-op-discard')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-op-setModel')).toHaveCount(0)
    await expect(page.getByTestId('wf-next-action-bar')).toBeEmpty()
  } finally {
    await cleanupOverlayApp(app, [run.closeListen], run.projectDir, app.dataDir)
  }
})

// ── T4: 定时任务列表渲染 + 跨会话写锚定 + 无效果本地 notice + accepted 重拉 + 51 条拒绝 ──

test('T4 scheduler 任务列表渲染、跨会话写锚定、无效果本地 notice、accepted 清 notice 重拉、第 51 条拒绝', async () => {
  const dataDir = makeSpecTempDir('taiji-overlay-sched-')
  const projectDirs: string[] = []
  // 数据到达通道裁决（第 9-16 轮归因收束）：scheduler 的 modal 分区树（浮层/快捷面板
  // ViewHost）只在 session_start（pi spawn）装配时推送，运行时任务变更只更新 header
  // badge/widget、不重推树——「创建后才开浮层」「浮层开着时创建」「二次 launch restore」
  // 三形态实测后仅 restore 可达（launch2 形态已被单段 + kill pi 取代：双段第二实例曾因
  // requestSingleInstanceLock 按 userData 加锁引发 quit 链清理 runtime 的静默死亡，main.ts
  // 无锁分支已截断启动块 + fixture 每实例独立 --user-data-dir）。构造 = 单段 launch：
  // 50 任务由 A 引导轮一帧 50 个 schedule 工具调用创建（插件写通道内存+盘一致）；「第 51
  // 条」拒绝在原 pi 上下文完成（帧 5，分片 50 满）；之后 kill 本 dataDir 的 pi（模拟意外
  // 退出）→ 各腿会话切换走产品 restore 链（respawn → session_start → 盘读 50 → 装配推送
  // → 浮层 50 行）。A rename 轮消费 text 帧 → 改名成功 → 行名 '调度完成'（确定性锚）。B 用 SUB 模型槽分流独立纯 text 队列（行名 = rename 名
  // '已收到'，分片零任务 → 空态）。「恢复」toggle 是插件命令不消耗 LLM 帧；restore 代 pi
  // 队列重新播种从帧 1 起，「第 51 条」message.send 轮 = resume 代首轮 = 消费帧 1
  //（schedule → MAX_TASKS=50 满 → Task limit reached 拒绝，证据落监听窗口内）
  const scheduleStep = (prompt: string) => ({
    toolCalls: [{ name: 'schedule', args: { prompt, schedule: '5m' } }],
  })
  const app = await launchOverlayApp({
    'faux/faux-1': [
      {
        toolCalls: Array.from({ length: 50 }, (_, i) => ({
          name: 'schedule',
          args: { prompt: `计划任务${i + 1}`, schedule: '5m' },
        })),
      },
      { text: '收到。' },
      { text: '调度完成。' },
      { text: '明白。' },
      // 帧 5 = 「第 51 条」message.send 轮（原 pi 分片 50 满 → Task limit reached 拒绝；
      // 必须在 kill 之前——restore/fork 派生新 session id → 新分片为空，拒绝语义消失）
      scheduleStep('第五十一个任务'),
      { text: '完成。' },
    ],
    'faux/faux-1-c': [{ text: '收到。' }, { text: '已收到。' }, { text: '了解。' }],
  }, { dataDir })
  // A 显式 modelOverride：restore spawn 的 argv 必须带 --model（faux ext 的 model-keyed
  // 脚本在无 --model argv 时装载期抛错 → pi exit 1 → restore 失败）
  const a = await createSessionOnly(app.port, 'overlay-sched-a', undefined, 'faux/faux-1')
  projectDirs.push(a.projectDir)
  await seedCanvas(app.port, a.sessionId, 'T4 浮层入口画布', 't4entry')
  // B 会话提前建（SUB 模型槽 → 独立纯 text 队列；分片零任务 → B 腿空态）
  const b = await createSessionOnly(app.port, 'overlay-sched-b', undefined, 'faux/faux-1-c')
  projectDirs.push(b.projectDir)
  await seedCanvas(app.port, b.sessionId, 'T4 B 画布', 't4b')
  const listenCloses: Array<() => void> = []
  try {
    // 事件监听挂载（「第 51 条」拒绝事件的证据窗口——必须在写轮之前）
    const { openListenWs, wsRoundTrip: sendRoundTrip } = await import('./fixtures/launch-app-real')
    const { ws, events } = await openListenWs(app.port, a.sessionId)
    listenCloses.push(() => ws.close())

    // 第 51 条任务由 faux schedule 工具调用被拒（Task limit reached）——必须在 kill 之前：
    // restore/fork 派生新 session id → 新分片为空，50 满的拒绝语义消失（第 16 轮实证）
    await sendRoundTrip(
      app.port,
      { type: 'message.send', id: 't4-create-51', payload: { sessionId: a.sessionId, content: '创建一个定时任务。' } },
      't4-create-51',
      30_000,
    )
    // 拒绝证据 = pi 会话树日志（pi-*.jsonl 是 pi stdout RPC 帧落盘，工具结果含拒绝文本；
    // ws 事件流的 message_end 只有元数据不带内容）
    const piLogsDir = path.join(dataDir, 'ext-sessions', a.sessionId, 'logs')
    const deadline = Date.now() + 60_000
    let rejected = false
    while (Date.now() < deadline && !rejected) {
      await new Promise((r) => setTimeout(r, 800))
      try {
        for (const f of fs.readdirSync(piLogsDir).filter((f) => f.startsWith('pi-') && f.endsWith('.jsonl'))) {
          // 拒绝文案双语（scheduler i18n：zh '任务数已达上限（{max}）...' / en 'Task limit reached...'）
          const content = fs.readFileSync(path.join(piLogsDir, f), 'utf-8')
          if (content.includes('Task limit reached') || content.includes('任务数已达上限')) {
            rejected = true
            break
          }
        }
      } catch {
        // logs 目录未建——继续轮询
      }
    }
    expect(rejected, '第 51 条任务被拒（Task limit reached）').toBe(true)
    listenCloses.push(() => ws.close())

    // kill 本 dataDir 全部 pi（模拟意外退出）：此后各腿会话切换走产品 restore 链（respawn
    // pi → session_start → 盘读分片 → 装配推送——浮层 50 行的数据到达通道）。B 的 pi 同被
    // 杀（B 腿切换同样走 restore，空分片 → 空态不受影响）
    const killed = killDataDirPiProcesses(dataDir)
    expect(killed, '至少杀掉一个本 dataDir 的 pi 进程').toBeGreaterThanOrEqual(1)

    // A 会话激活：侧栏行点击（renderer 主导切换）→ pi 已 kill → switch 走 restore 链
    //（respawn + session_start 装配推送）。行名锚 = rename 名（帧 3 text '调度完成。'
    // 前缀，rename 写盘）。项目组默认折叠，必须走 helper 的展开循环
    await selectSessionInSidebar(app.page, '调度完成')

    // 浮层入口：画布托盘行 → 浮层（canvas L1 详情，workspace 归属 = A）→ 切 scheduler L1
    // → 任务列表 ViewHost 渲染（restore 的 session_start 装配推送）：上限 50 行集（每行
    // 一棵单行 list-tree）；行内动作条 testid = gui-action-bar-item-t:<task-id>:<action>
    const overlay = await openCanvasViaTrayRow(app.page, 'T4 浮层入口画布')
    await selectOverlaySegment(app.page, 'scheduler')
    const viewHost = overlay.getByTestId('view-host')
    await expect(app.page.getByTestId('scheduler-pane')).toBeVisible()
    await expect(viewHost).toBeVisible({ timeout: 15_000 })
    const listTrees = viewHost.getByTestId('gui-list-tree')
    await expect(listTrees.first()).toBeVisible({ timeout: 30_000 })
    await expect(listTrees).toHaveCount(50, { timeout: 20_000 })

    // 无效果本地确定性反馈链（任务 id 创建前未知 → 运行时从行内动作条 testid 读回）：
    // 任取一行 → toggle 停用（accepted 写）→「立即执行」该停用任务 → 即时本地 notice、
    // 不发命令 → toggle 恢复（accepted 写）→ 清 notice + 触发一次重拉（行集仍在）。
    // composer 密度状态机布局抖动（ResizeObserver loop）下单击可能落空——各点击以
    // 目标状态为收敛判据重试（断言语义不变）
    const noticeLine = viewHost.getByTestId('ansi-text')
    const firstToggle = viewHost
      .locator('[data-testid^="gui-action-bar-item-t:"][data-testid$=":toggle"]')
      .first()
    await expect(firstToggle).toBeVisible({ timeout: 15_000 })
    const taskToggleTestid = (await firstToggle.getAttribute('data-testid')) as string
    const taskId = taskToggleTestid.split(':')[1]
    const taskRun = viewHost.locator(`[data-testid="gui-action-bar-item-t:${taskId}:run"]`)
    const taskToggle = viewHost.locator(`[data-testid="gui-action-bar-item-t:${taskId}:toggle"]`)

    // ① toggle 停用（accepted 写，无本地 notice）——以 stats 行「停用 1」为收敛判据
    // 重试点击（布局抖动下单击可能落空；落空则任务仍启用，run 会变成 effectful 执行）
    for (let attempt = 0; attempt < 4; attempt++) {
      await taskToggle.click()
      try {
        await expect(viewHost).toContainText('停用1', { timeout: 4_000 })
        break
      } catch {
        continue
      }
    }
    await expect(viewHost).toContainText('停用1', { timeout: 5_000 })

    // ② run 停用任务 → 即时本地 notice（无效果任务的确定性反馈，不发命令）
    for (let attempt = 0; attempt < 3; attempt++) {
      await taskRun.click()
      try {
        await expect(noticeLine).toBeVisible({ timeout: 6_000 })
        break
      } catch {
        continue
      }
    }
    await expect(noticeLine).toBeVisible({ timeout: 5_000 })

    // ③ toggle 恢复（accepted）→ 清 notice + 触发一次重拉（行集仍在）
    for (let attempt = 0; attempt < 3; attempt++) {
      await taskToggle.click()
      try {
        await expect(noticeLine).not.toBeVisible({ timeout: 6_000 })
        break
      } catch {
        continue
      }
    }
    await expect(noticeLine).not.toBeVisible({ timeout: 5_000 })
    // 恢复落盘收敛：stats 行还原「停用 0」（重拉后的行集与统计一致）
    await expect(viewHost).toContainText('停用0', { timeout: 10_000 })
    await expect(listTrees.first()).toBeVisible()

    // 跨会话写锚定：B 在本腿创建（活列表路径——restore 扫描仅 A 单会话，多会话 restore
    // 触发侧栏行渲染缺失；B 分片零任务 → 空态）
    await app.page.keyboard.press('Escape')
    await expect(overlay).toHaveCount(0)
    const b = await createSessionOnly(app.port, 'overlay-sched-b', undefined, 'faux/faux-1-c')
    projectDirs.push(b.projectDir)
    await seedCanvas(app.port, b.sessionId, 'T4 B 画布', 't4b')
    // B 激活：行名 = rename 名（SUB 队列帧 2 = '已收到。'）
    await selectSessionInSidebar(app.page, '已收到')
    const bOverlay = await openCanvasViaTrayRow(app.page, 'T4 B 画布')
    // workspace 归属断言：canvas L1 详情 = B 画布（入口行名过滤的闭环确认）
    await expect(bOverlay.getByTestId('canvas-detail')).toContainText('T4 B 画布', { timeout: 15_000 })
    await selectOverlaySegment(app.page, 'scheduler')
    const bViewHost = bOverlay.getByTestId('view-host')
    await expect(bViewHost).toContainText('共0', { timeout: 15_000 })
    await expect(bViewHost).toContainText('本会话还没有定时任务', { timeout: 15_000 })

    // 回 A：焦点切 A → 画布托盘行入口重建 workspace（归属 A）→ 列表还原（per-session
    // 分区），写命令只作用于 A
    await app.page.keyboard.press('Escape')
    await expect(bOverlay).toHaveCount(0)
    await selectSessionInSidebar(app.page, '调度完成')
    const aOverlay = await openCanvasViaTrayRow(app.page, 'T4 浮层入口画布')
    await selectOverlaySegment(app.page, 'scheduler')
    const aListTrees = aOverlay.getByTestId('gui-list-tree')
    await expect(aListTrees.first()).toBeVisible({ timeout: 15_000 })
    await expect(aListTrees).toHaveCount(50, { timeout: 15_000 })

  } finally {
    await cleanupOverlayApp(app, listenCloses, ...projectDirs, dataDir)
  }
})

// ── T5: 画布列表三态派生 / CanvasPane 直挂 / 收敛门禁 / 刷新 ─────────────────

test('T5 画布列表三态派生与待修复计数、CanvasPane 直挂三 tab、not_converged 落导出 tab、canvas.updated 刷新', async () => {
  const app = await launchOverlayApp({})
  try {
    const owner = await createSessionOnly(app.port, 'overlay-canvas-owner')
    await selectSessionInSidebar(app.page, 'overlay-canvas-owner')

    // 播种两张：默认生长中 + review-request 后审查中（仅 in-progress 算审查中——B13 单源）
    await seedCanvas(app.port, owner.sessionId, '画布一生长中形态', 't5a')
    const ids = await listCanvasIds(app.port, owner.sessionId)
    expect(ids.length).toBe(1)
    await seedCanvas(app.port, owner.sessionId, '画布二审查中形态', 't5b')
    const idsAfter = await listCanvasIds(app.port, owner.sessionId)
    expect(idsAfter.length).toBe(2)
    await canvasMutate(app.port, owner.sessionId, 'review-request', { canvasId: idsAfter[1] }, 't5rev')

    // 播种触发画布自动唤起（B15 边界①同通道）→ 先关掉这层，再走托盘画布行入口
    //（入口③语义保持：openCanvasTab 由行点击驱动）
    await expect(app.page.getByTestId('overlay-root')).toBeVisible({ timeout: 20_000 })
    await app.page.keyboard.press('Escape')
    await expect(app.page.getByTestId('overlay-root')).toHaveCount(0)

    // 入口③：托盘画布行 → openCanvasTab（画布详情 tab 激活）
    const overlay = await openCanvasViaTrayRow(app.page)
    await expect(overlay.getByTestId('canvas-detail')).toBeVisible({ timeout: 15_000 })

    // 关详情 tab 回固定列表（cv:list）→ 列表页三态派生
    await closeActiveL2Tab(app.page)
    const list = app.page.getByTestId('canvas-list')
    await expect(list).toBeVisible({ timeout: 15_000 })
    await expect(list.getByTestId('canvas-list-rows').locator(CANVAS_ROW_SELECTOR)).toHaveCount(2)
    // 三态派生：两行阶段徽标（生长中 + 审查中各一——仅 in-progress 算审查中）
    await expect(list.getByTestId('canvas-list-row-phase')).toHaveCount(2)
    // 待修复计数 = openMustFix（两张均无 must-fix → 计数徽标不渲染，归零不虚亮）
    await expect(list.getByTestId('canvas-list-row-mustfix')).toHaveCount(0)

    // 进入详情直接挂 CanvasPane（三 tab、9 类 op 对话框、审查报告、导出）
    await list.locator('[data-testid^="canvas-list-row-"]').first().click()
    await expect(app.page.getByTestId('canvas-pane')).toBeVisible({ timeout: 15_000 })
    await expect(app.page.getByTestId('canvas-detail-tabs')).toBeVisible()
    await expect(app.page.getByTestId('canvas-detail-tab-detail')).toBeVisible()
    await expect(app.page.getByTestId('canvas-detail-tab-review')).toBeVisible()
    await expect(app.page.getByTestId('canvas-detail-tab-export')).toBeVisible()

    // op 对话框抽验（编辑形态）：先点选画布上的问题节点——详情面板随选中渲染，
    // 操作链（选定/编辑/判据/评论/派发）按节点类型条件渲染
    await app.page.getByTestId('canvas-node-question').click()
    await expect(app.page.getByTestId('canvas-detail-actions')).toBeVisible({ timeout: 15_000 })
    await app.page.getByTestId('canvas-action-edit').click()
    await expect(app.page.getByTestId('canvas-op-dialog')).toBeVisible()
    await app.page.getByTestId('canvas-op-cancel').click()
    await app.page.getByTestId('canvas-detail-tab-review').click()
    await expect(app.page.getByTestId('canvas-review-panel')).toBeVisible()

    // 确认收敛走 runtime 判定 not_converged → 拒绝呈现在导出面板（不本地写 converged）。
    // [宿主裁决登记] 验收词「只落导出 tab」的自动切 tab 在禁改路径（CanvasDetailPanel
    // tab 为本地态、无 rejection watcher）——spec 侧点导出 tab 表达同一断言语义
    //（rejection 透传到 CanvasExportPanel 呈现），自动切换留作禁改路径的后续实现项
    await app.page.getByTestId('canvas-converge-action').click()
    await app.page.getByTestId('canvas-detail-tab-export').click()
    await expect(app.page.getByTestId('canvas-export-panel')).toBeVisible({ timeout: 15_000 })
    await expect(app.page.getByTestId('canvas-export-rejection')).toBeVisible()
    await expect(app.page.getByTestId('canvas-phase-badge')).not.toHaveAttribute('data-phase', 'converged')

    // canvas.updated 后列表/详情刷新：对另一张画布 review-request → 广播失效重拉；
    // 浮层保持打开，切固定列表 tab（cv:list）看刷新后的行集与阶段徽标
    await canvasMutate(app.port, owner.sessionId, 'review-request', { canvasId: ids[0] }, 't5upd')
    await app.page.locator('[data-testid="overlay-l2-tab-cv:list"]').click()
    await expect(app.page.getByTestId('canvas-list')).toBeVisible({ timeout: 15_000 })
    await expect(app.page.getByTestId('canvas-list-row-phase')).toHaveCount(2)
  } finally {
    await cleanupOverlayApp(app, [])
  }
})

// ── T6: 样式基准 / 键盘 / reduced-motion / 最小窗 840 ────────────────────────

test('T6 demo-v2.html 样式基准、方向键与焦点、CanvasPane 内部三 tab 键盘 roving 与字号、Esc 分层、reduced-motion 瞬切、最小窗 840', async () => {
  const { app, runs } = await launchWithProbeRuns({ runningCount: 1, label: 'overlay-t6' })
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })

    // 样式基准（L1/L2 共享抽屉布局 token）：L1 bar --panel-head-h 44 / 段钮 32 /
    // L2 条 --itab-strip-h 44（ItabStrip md）/ 项 30 / 浮层关闭钮 28（--ctl-h-sm）
    await expectComputedStyle(page.getByTestId('overlay-l1-bar'), 'height', '44px')
    await expectComputedStyle(page.getByTestId('overlay-l2-bar'), 'height', '44px')
    await expectComputedStyle(page.getByTestId('overlay-l1-workflow'), 'height', '32px')
    await expectComputedStyle(page.locator('[data-testid^="overlay-l2-tab-"]').first(), 'height', '30px')
    await expectComputedStyle(page.getByTestId('overlay-close'), 'width', '28px')
    await expectComputedStyle(page.getByTestId('overlay-close'), 'height', '28px')
    // 字号 token：L1 段钮 text-sm(13)，L2 tab 随 ItabStrip mono text-xs(12)
    await expectComputedStyle(page.getByTestId('overlay-l1-workflow'), 'font-size', '13px')
    await expectComputedStyle(page.locator('[data-testid^="overlay-l2-tab-"]').first(), 'font-size', '12px')

    // 方向键 roving：L1 段钮 ArrowRight = 段切换 + 焦点随迁；Home 回首
    await page.getByTestId('overlay-l1-workflow').focus()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId('overlay-l1-scheduler')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    const focusedTestid = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')
    expect(focusedTestid).toBe('overlay-l1-scheduler')
    await page.keyboard.press('Home')
    await expect(page.getByTestId('overlay-l1-workflow')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    // L2 tablist 独立方向键（固定列表 ↔ 实例 tab）；关闭钮为 tab 兄弟独立按钮
    await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).focus()
    await page.keyboard.press('End')
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('overlay-close')).toBeVisible()

    // CanvasPane 内部三 tab（F30 用户裁决补齐，同浮层 tab 契约）：先播种一张画布
    //（overlay 开在 workflow L1 → shouldAutoOpenCanvas 边界③不自动唤起，不干扰上文断言），
    // 经 L1 canvas 段 → 列表行进入详情
    await seedCanvas(app.port, runs[0].sessionId, 'T6 内部三 tab 键盘与字号', 't6a')
    await selectOverlaySegment(page, 'canvas')
    const canvasList = page.getByTestId('canvas-list')
    await expect(canvasList).toBeVisible({ timeout: 15_000 })
    await canvasList.locator(CANVAS_ROW_SELECTOR).first().click()
    await expect(page.getByTestId('canvas-pane')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('canvas-detail-tabs')).toBeVisible()

    // 内部字号（G2 口径）：CanvasPane 根内不出现 10–11px 计算字号——正文/tab/列表 13px、
    // 元数据/徽标/小注 12px 起（间距/图形尺寸不在扫描面，只扫 font-size）
    const smallFonts = await page.getByTestId('canvas-pane').evaluate((root) => {
      const bad: string[] = []
      for (const el of Array.from(root.querySelectorAll('*'))) {
        const fs = getComputedStyle(el).fontSize
        if (fs === '10px' || fs === '11px') {
          bad.push(`${el.tagName.toLowerCase()}[data-testid=${el.getAttribute('data-testid') ?? ''}] ${fs}`)
        }
      }
      return bad
    })
    expect(smallFonts, `CanvasPane 内不得出现 10–11px 计算字号（G2：正文/tab 13px、元数据 12px）: ${smallFonts.join('; ')}`).toEqual([])

    // tab 语义：role=tab + aria-selected + aria-controls ↔ tabpanel id/role/aria-labelledby 双向闭合
    const detailTab = page.getByTestId('canvas-detail-tab-detail')
    const reviewTab = page.getByTestId('canvas-detail-tab-review')
    const exportTab = page.getByTestId('canvas-detail-tab-export')
    const tabPanelPairs = [
      [detailTab, 'canvas-detail-tab-detail', 'canvas-detail-panel-detail'],
      [reviewTab, 'canvas-detail-tab-review', 'canvas-detail-panel-review'],
      [exportTab, 'canvas-detail-tab-export', 'canvas-detail-panel-export'],
    ] as const
    for (const [tab, tabId, panelId] of tabPanelPairs) {
      await expect(tab).toHaveAttribute('role', 'tab')
      await expect(tab).toHaveAttribute('id', tabId)
      await expect(tab).toHaveAttribute('aria-controls', panelId)
      const panel = page.locator(`[id="${panelId}"]`)
      await expect(panel).toHaveAttribute('role', 'tabpanel')
      await expect(panel).toHaveAttribute('aria-labelledby', tabId)
    }
    // roving tabindex：激活位 0 其余 -1（初始激活详情 tab）
    await expect(detailTab).toHaveAttribute('aria-selected', 'true')
    await expect(detailTab).toHaveAttribute('tabindex', '0')
    await expect(reviewTab).toHaveAttribute('tabindex', '-1')
    await expect(exportTab).toHaveAttribute('tabindex', '-1')

    // 键盘 roving：方向键循环 + Home/End，焦点跟随激活位（焦点与 aria-selected 同步收敛）
    await detailTab.focus()
    await page.keyboard.press('ArrowRight')
    await expect(reviewTab).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')).toBe('canvas-detail-tab-review')
    await expect(reviewTab).toHaveAttribute('tabindex', '0')
    await page.keyboard.press('ArrowRight')
    await expect(exportTab).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')).toBe('canvas-detail-tab-export')
    await page.keyboard.press('Home')
    await expect(detailTab).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await page.keyboard.press('End')
    await expect(exportTab).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(exportTab).toHaveAttribute('tabindex', '0')
    await expect(detailTab).toHaveAttribute('tabindex', '-1')

    // Esc 分层（浮层级）：无弹层在场 → Esc 直接关浮层 + 焦点回 composer
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    await expect(page.getByTestId('composer-box')).toBeVisible()

    // reduced-motion：瞬切无过渡（style.css 全局双通道兜底——设计裁决为 0.01ms 非零，
    // 保留 transition 事件触发；逐段断言全部 ≤0.01ms 即瞬切终态）
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
    const l2TabTransition = await page
      .locator('[data-testid^="overlay-l2-tab-"]')
      .first()
      .evaluate((el) => {
        const cs = getComputedStyle(el)
        return { property: cs.transitionProperty, duration: cs.transitionDuration }
      })
    // reduced-motion 双通道（style.css）：位移/动画类归零瞬切；颜色类白名单保留
    // --duration-fast（0.12s，辅助理解反馈不砍）——瞬切语义 = 无布局属性过渡
    const layoutProps = l2TabTransition.property
      .split(',')
      .map((p) => p.trim())
      .filter((p) => ['width', 'height', 'transform', 'margin', 'padding', 'top', 'left', 'right', 'bottom'].includes(p))
    expect(layoutProps, `reduced-motion 无布局属性过渡（实际 ${l2TabTransition.property}）`).toEqual([])

    // 最小窗 840：重开进详情 → 详情与步骤区可见且无横向溢出
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    await openOverlayViaTrayRow(page)
    await page.setViewportSize({ width: 840, height: 900 })
    const minDetail = page.getByTestId('wf-next-detail')
    await expect(minDetail).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('wf-next-detail-steps')).toBeVisible()
    const detailOverflow = await minDetail.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    expect(detailOverflow, '最小窗 840 详情容器无横向溢出').toBe(false)
    const docOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    )
    expect(docOverflow, '最小窗 840 文档无横向溢出').toBe(true)
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), ...runs.map((r) => r.projectDir))
  }
})

// ── B5: workflow-next 列表行集 / completed+running 并存 / 行点击开或激活 tab / 关闭回退 ──

test('B5 列表行集与状态、completed 与 running 并存、行点击幂等开 tab、同名脚本行、关闭回退列表', async () => {
  // 单会话双 run（模型槽队首语义）：quick 短应答快 completed；long 长流 4000 chars（≈100s）
  // 钉在 running。两脚本 meta name 同为 overlay-single-probe（同名行展示事实来源）。
  const dataDir = makeSpecTempDir('taiji-overlay-b5-')
  const quickPath = writeOverlaySingleScript(dataDir, 'overlay-single-probe', SUB_MODEL_A)
  const longPath = writeOverlaySingleScript(dataDir, 'overlay-single-long-probe', REASONING_MODEL)
  const app = await launchOverlayApp(
    {
      'faux/faux-1': mainDispatchSteps([quickPath, longPath], '探针已在后台启动。'),
      [SUB_MODEL_A]: [{ text: 'ok.' }],
      [REASONING_MODEL]: [{ text: overlayStreamText(OVERLAY_STREAM_DEFAULT_CHARS) }],
    },
    { dataDir, tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, quickPath, 'overlay-b5')
  await waitForWorkflowRecords(app.port, run.sessionId)
  const { page } = app
  try {
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
    // 关掉入口 run tab 回固定列表（当前零 run tab，后续回退断言干净）
    await closeActiveL2Tab(page)
    const list = page.getByTestId('wf-next-list')
    await expect(list).toBeVisible()

    // 行集：两个 run 行（data-status 收敛行元素），completed 与 running 各 1（completed 终态吸收，
    // 其后再断 running=1 即证明两者同屏并存）
    const rows = list.locator(LIST_ROW_SELECTOR)
    await expect(rows).toHaveCount(2, { timeout: 20_000 })
    const completedRows = list.locator(`${LIST_ROW_SELECTOR}[data-status="completed"]`)
    const runningRows = list.locator(`${LIST_ROW_SELECTOR}[data-status="running"]`)
    await expect(completedRows).toHaveCount(1, { timeout: 20_000 })
    await expect(runningRows).toHaveCount(1, { timeout: 20_000 })
    await expect(completedRows).toHaveCount(1)

    const rowTestids = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') ?? ''))
    expect(new Set(rowTestids).size, '同名脚本双 run 行 testid 按 runId 互异').toBe(2)
    for (const text of await rows.allTextContents()) {
      expect(text, '列表行展示同名 workflowName（不替换为 slug）').toContain('overlay-single-probe')
    }
    await expect(list.getByTestId('wf-next-row-status')).toHaveCount(2)
    await expect(list.getByTestId('wf-next-row-elapsed')).toHaveCount(2)
    await expect(runningRows.first().getByTestId('wf-next-row-status')).toBeVisible()
    await expect(runningRows.first().getByTestId('wf-next-row-elapsed')).toBeVisible()

    // 点击 completed 行开详情 → 回固定列表再点同一行：幂等激活已有 tab，不新增 L2 run tab
    const targetId = ((await completedRows.first().getAttribute('data-testid')) ?? '').replace('wf-next-row-', '')
    expect(targetId).not.toBe('')
    await completedRows.first().click()
    await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
    const targetTab = page.locator(`[data-testid="overlay-l2-tab-run:${targetId}"]`)
    await expect(targetTab).toHaveCount(1)
    const tabsAfterFirst = await page.locator('[data-testid^="overlay-l2-tab-run:"]').count()

    await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
    await expect(list).toBeVisible()
    await page.getByTestId(`wf-next-row-${targetId}`).click()
    await expect(page.getByTestId('wf-next-detail')).toBeVisible({ timeout: 15_000 })
    expect(await page.locator('[data-testid^="overlay-l2-tab-run:"]').count()).toBe(tabsAfterFirst)
    await expect(targetTab).toHaveCount(1)

    // 关闭激活 run tab → 回固定列表（当前唯一 run tab，左邻回退即 wf:list）
    await closeActiveL2Tab(page)
    await expect(list).toBeVisible()
    await expect(page.getByTestId('wf-next-detail')).toHaveCount(0)
  } finally {
    await cleanupOverlayApp(app, [run.closeListen], run.projectDir, dataDir)
  }
})

// ── B15: 画布自动唤起四边界与 closedByUser ───────────────────────────────────

test('B15 画布自动唤起四边界（归属会话/未开激活/已在画布/其它内容不抢焦点）与 closedByUser 打标', async () => {
  const app = await launchOverlayApp({})
  try {
    const owner = await createSessionOnly(app.port, 'overlay-b15-owner')
    await selectSessionInSidebar(app.page, 'overlay-b15-owner')

    // 边界①：浮层未开 + 归属会话 CanvasCreated → 打开并激活画布 L1（详情直挂）
    await seedCanvas(app.port, owner.sessionId, 'B15 边界一画布', 'b15a')
    const overlay = app.page.getByTestId('overlay-root')
    await expect(overlay).toBeVisible({ timeout: 20_000 })
    await expect(app.page.getByTestId('overlay-l1-canvas')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 })
    await expect(app.page.getByTestId('canvas-detail')).toBeVisible({ timeout: 15_000 })

    // 边界②：已在画布 L1 → 新增画布激活（详情切到新画布——单例换内容）
    await seedCanvas(app.port, owner.sessionId, 'B15 边界二画布', 'b15b')
    await expect(app.page.getByTestId('canvas-detail')).toContainText('B15 边界二画布', { timeout: 20_000 })

    // 边界③：在其它内容（scheduler 段）→ CanvasCreated 不抢焦点
    await selectOverlaySegment(app.page, 'scheduler')
    await expect(app.page.getByTestId('scheduler-pane')).toBeVisible()
    await seedCanvas(app.port, owner.sessionId, 'B15 边界三画布', 'b15c')
    await new Promise((r) => setTimeout(r, 3_000))
    await expect(app.page.getByTestId('overlay-l1-scheduler')).toHaveAttribute('aria-selected', 'true')

    // 广播无 name 标题占位后补名：关详情回列表（画布实例 tab 有多个——关闭回退=左邻，
    // 循环关到只剩固定列表 tab 才落列表页），行集最终呈现 statement 派生名
    await selectOverlaySegment(app.page, 'canvas')
    const list = app.page.getByTestId('canvas-list')
    for (let i = 0; i < 6 && !(await list.isVisible()); i++) {
      await closeActiveL2Tab(app.page)
      await app.page.waitForTimeout(300)
    }
    await expect(list).toBeVisible({ timeout: 15_000 })
    await expect(list).toContainText('B15 边界三画布', { timeout: 20_000 })

    // closedByUser：用户点 L1 行右侧关闭钮关整层 → 再播 CanvasCreated 不再自动唤起
    await app.page.getByTestId('overlay-close').click()
    await expect(overlay).toHaveCount(0)
    await seedCanvas(app.port, owner.sessionId, 'B15 打标后画布', 'b15d')
    await new Promise((r) => setTimeout(r, 3_000))
    await expect(overlay).toHaveCount(0)

    // 切会话不打标：新会话的画布创建照常唤起（归属会话判定，与 closedByUser 无关）
    const other = await createSessionOnly(app.port, 'overlay-b15-other')
    await selectSessionInSidebar(app.page, 'overlay-b15-other')
    await seedCanvas(app.port, other.sessionId, 'B15 其他会话画布', 'b15e')
    await expect(app.page.getByTestId('overlay-l1-canvas')).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 })
  } finally {
    await cleanupOverlayApp(app, [])
  }
})
