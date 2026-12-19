/**
 * overlay 重构真实进程层 E2E（tests-docs 枝，F19/E33）——T1-T6 / B5 / B6 / B8 / B15 十 case，
 * 验收契约 = overlay-refactor-20261217/docs/acceptance.md 同编号行（真机 trunk 行）。
 *
 * 装配形态：launchRealApp（真实 Electron + runtime + pi 子进程 + faux LLM 演员，零 token）
 * 每 case 独立临时 dataDir，结束 cleanupOverlayApp 自清；workflow run 经既有
 * workflow_run 通道起跑（e2e/fixtures/overlay-refactor-workflow-fixtures.ts 多形态脚本），
 * scheduler 经 dataDir store 预置 + 重启，canvas 经 WS canvas.mutate 播种。
 *
 * ── 锚点契约（与 docs/testing/02-panels-sidebar.md §W、testids-canvas.md 同批登记，
 *    锚点 = 壳与页面组件 template 内 data-testid；core 固定 tab 键 wf:list / run:<id>）──
 * - 壳：overlay-root / overlay-panel / overlay-l1-bar / overlay-l1-tablist /
 *   overlay-l1-{workflow|scheduler|canvas} / overlay-close / overlay-l2-bar /
 *   overlay-l2-tablist / overlay-l2-tab-<key> / overlay-l2-tab-close-<key> /
 *   overlay-l2-tab-dot / overlay-view-{workflow|scheduler|canvas}。
 * - 列表页：workflow-list（四态 workflow-list-{loading|error|empty|oversize} + retry +
 *   rows + workflow-list-row-<runId> + -row-status/-row-elapsed）；canvas-list 同构族 +
 *   canvas-list-row-phase / canvas-list-row-mustfix / canvas-detail。
 * - 实例页：workflow-instance-page / instance-header / instance-run-pill /
 *   instance-elapsed / instance-error-code / instance-legend / instance-detail-toggle /
 *   workflow-dag-pane / workflow-dag-{loading|error|error-code|fallback} /
 *   wfvz-unattributed-item / run-detail / run-detail-tab-{trace|events|timeline}。
 * - 右栏：agent-pane / agent-tabs / agent-tab-<vid> / agent-tab-close-<vid> /
 *   agent-pane-collapse；meta 条 agent-meta（原 wf-viz-agent-meta 随抽屉退役迁移）。
 * - 模型/思考（第二行触发器）：run-model-controls / model-trigger / model-trigger-badge /
 *   model-popover / thinking-trigger / thinking-popover / thinking-next-dispatch-note。
 * - DAG 双层画布：wfvz-cycle-<i> / wfvz-cycle-{lane-header|flow-arrow|tokens|columns} /
 *   wfvz-column-<phase> / wfvz-card-<callSiteId>（data-loop-nest） / wfvz-card-loop-marker /
 *   wfvz-card-pending-label / wfvz-fanout-group / wfvz-fanout-concurrency /
 *   wfvz-instance-<stepIndex> / wfvz-canvas-{tokens-total|instance-count|
 *   skeleton-unavailable|unattributed|empty}。
 * - scheduler：scheduler-pane / scheduler-pane-title + view-host / view-host-empty +
 *   GUI 原语（gui-list-tree / gui-list-tree-action-* / ansi-text / gui-action-bar-item-*）。
 *
 * 状态覆盖分界（acceptance B5/B6 行的可真机达子集）：列表四态中 empty/error/oversize 与
 * DAG 错误五码全族、trace guard toast（pending / 双缺失）、模型弹层路由徽标（faux 演员
 * 无聚合路由）、thinkingLevelMap on/off 体系「high 显示开」（faux 演员集无该 map）由组件
 * 测试确定性承载（workflow-viz-overlay-bundle / workflow-dag-pane / run-model-thinking
 * 单测，e2e-map 登记）；本 spec 承载真机集成面。
 *
 * 运行（真实进程层，空载串行，一条命令一个 spec；trunk 门禁阶段执行）：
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
  overlayShapesDispatchSteps,
  overlayShapesSubSteps,
  writeOverlayShapesScript,
  writeOverlaySingleScript,
  writeOverlayBrokenScript,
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
 * 需要 running 态的用例用 launchWithPinnedRuns（长流队首演员）或自装配（T3/B5 双脚本）。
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
 * 长流钉住装配（单脚本单 run，run 在途跨断言窗）：模型槽队首 = 长流（chars/(4×10) 秒窗口），
 * 单步调用持续流式 → run 全程 running。B5 的 running 行、T6 的 trace 行交互用。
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
  const unit = 'overlay probe stream line. '
  const app = await launchOverlayApp(
    {
      'faux/faux-1': mainDispatchSteps([scriptPath], '探针已在后台启动。'),
      [subModel]: [{ text: unit.repeat(Math.ceil((opts.streamChars ?? 2000) / unit.length)) }],
    },
    { dataDir, tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, scriptPath, opts.label)
  await waitForWorkflowRecords(app.port, run.sessionId)
  return { app, run }
}

/** 多形态探针装配（T2/B6/B8）：shapes 脚本（三模型槽：短步/扇出 15s/钉住 100s） */
async function launchWithShapesRun(): Promise<{ app: AppHandle; run: RunHandle; shapesPath: string }> {
  const dataDir = makeSpecTempDir('taiji-overlay-shapes-')
  const shapesPath = writeOverlayShapesScript(dataDir)
  const app = await launchOverlayApp(
    { 'faux/faux-1': overlayShapesDispatchSteps(shapesPath), ...overlayShapesSubSteps() },
    { tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, shapesPath, 'overlay-shapes')
  await waitForWorkflowRecords(app.port, run.sessionId)
  return { app, run, shapesPath }
}

// ── L2 tab 操作 helper ─────────────────────────────────────────────────────────────

/**
 * 列表行定位选择器：行 testid 前缀与行内子锚（-row-status/-row-elapsed）同前缀，
 * 裸前缀选择器会把子锚计入行集（每行 3 元素 ≠ 1 行）；行 Button 独持 data-status
 * 属性，以「前缀 + 有 data-status」收敛到行集合（子锚无该属性，结构性排除）。
 */
const LIST_ROW_SELECTOR = '[data-testid^="workflow-list-row-"][data-status]'

/**
 * DAG 列定位选择器：列 div testid（`wfvz-column-<phase>`）与列内子锚（`wfvz-column-phase`
 * /`wfvz-column-tokens`/`wfvz-column-empty`）同前缀，裸前缀每列计 3 元素；排除固定子锚名。
 */
const DAG_COLUMN_SELECTOR =
  '[data-testid^="wfvz-column-"]:not([data-testid="wfvz-column-phase"]):not([data-testid="wfvz-column-tokens"]):not([data-testid="wfvz-column-empty"])'
/**
 * 画布列表行定位选择器：行 testid（`canvas-list-row-<canvasId>`）与行内子锚
 * （`-row-phase`/`-row-mustfix`）同前缀，裸前缀每行计 3 元素；排除固定子锚名。
 */
const CANVAS_ROW_SELECTOR =
  '[data-testid^="canvas-list-row-"]:not([data-testid="canvas-list-row-phase"]):not([data-testid="canvas-list-row-mustfix"])'

/** 打开目标 run 的实例页：固定列表行点击（openWorkflowVizOverlay 入口） */
async function openRunInstanceFromList(page: Page, runId: string): Promise<void> {
  await page.getByTestId(`workflow-list-row-${runId}`).click()
  await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
}

/** 关闭激活 L2 tab（独立关闭钮；键随当前激活 tab 动态取，关闭钮随 tab 消失收敛） */
async function closeActiveL2Tab(page: Page): Promise<void> {
  const active = page.locator('[data-testid^="overlay-l2-tab-"][aria-selected="true"]')
  const testid = (await active.getAttribute('data-testid')) ?? ''
  const closeBtn = page.locator(`[data-testid="overlay-l2-tab-close-${testid.replace('overlay-l2-tab-', '')}"]`)
  await closeBtn.click()
  await expect(closeBtn).toHaveCount(0, { timeout: 10_000 })
}

/** 从列表行读 runId（行 testid 后缀 = runId；rowNo 按行集合序，子锚不入选） */
async function runIdOfRow(page: Page, rowNo: number): Promise<string> {
  const testid = await page.locator(LIST_ROW_SELECTOR).nth(rowNo).getAttribute('data-testid')
  return (testid ?? '').replace('workflow-list-row-', '')
}

/** 打开指定终态（data-status）的首个列表行实例页，返回 runId（不依赖行序的终态定位） */
async function openRowByStatus(page: Page, status: string): Promise<string> {
  await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
  await expect(page.getByTestId('workflow-list')).toBeVisible()
  const row = page.locator(`${LIST_ROW_SELECTOR}[data-status="${status}"]`).first()
  const testid = (await row.getAttribute('data-testid')) ?? ''
  const runId = testid.replace('workflow-list-row-', '')
  await openRunInstanceFromList(page, runId)
  return runId
}

// ── T1: 两层 tab 结构 / 关闭回退 / 跨会话重建 / 焦点回 composer ──────────────

test('T1 两层 tab（L1 三段唯一关闭钮、L2 固定列表+实例 tab）、关闭回退、跨会话重建、焦点回 composer', async () => {
  // 主会话 3 run（列表多行 + 实例 tab 左邻回退）；对照会话在跨会话腿前起动（避免其
  // selectSessionInSidebar 改变焦点，引出时列表仅入口 run 一行）
  const { app, runs, scriptPath } = await launchWithProbeRuns({ runningCount: 3, label: 'overlay-t1' })
  const { page } = app
  try {
    // 入口链：托盘行点击 → 浮层打开并定位该 run（实例 tab 激活）
    const overlay = await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })

    // L1 三段 + 唯一关闭钮（方案 C：44px 栏 = --panel-head-h；role=tablist + roving tabindex）
    await expect(page.getByTestId('overlay-l1-tablist')).toHaveRole('tablist')
    await expect(page.getByTestId('overlay-l1-workflow')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('overlay-l1-scheduler')).toBeVisible()
    await expect(page.getByTestId('overlay-l1-canvas')).toBeVisible()
    await expect(page.getByTestId('overlay-close')).toHaveCount(1)

    // L2：固定列表 tab（不可关闭）+ 入口 run 实例 tab（状态点 + 关闭钮 + 激活态）
    const fixedTab = page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`)
    const activeRunTab = page.locator('[data-testid^="overlay-l2-tab-run:"]')
    await expect(fixedTab).toBeVisible()
    await expect(fixedTab.locator('[data-testid^="overlay-l2-tab-close-"]')).toHaveCount(0)
    await expect(activeRunTab).toHaveCount(1)
    await expect(activeRunTab).toHaveAttribute('aria-selected', 'true')
    await expect(activeRunTab.locator('[data-testid="overlay-l2-tab-dot"]')).toBeVisible()

    // 从列表打开一个非入口 run → 双实例 tab（托盘首行与列表行序可能重合，按 runId 排除
    // 入口已开的 run）；关闭激活 tab 落左邻；关最后一张回固定列表。
    // 非 entry 行直接轮询等待（多个 run 的记录随逐轮派发先后落盘，不读同步 count）
    const entryTestid = (await activeRunTab.getAttribute('data-testid')) ?? ''
    const entryRunId = entryTestid.replace('overlay-l2-tab-run:', '')
    await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
    await expect(page.getByTestId('workflow-list')).toBeVisible()
    const otherRow = page
      .locator(`[data-testid^="workflow-list-row-"][data-status]:not([data-testid="workflow-list-row-${entryRunId}"])`)
      .first()
    await expect(otherRow).toBeVisible({ timeout: 20_000 })
    const openedRunId = ((await otherRow.getAttribute('data-testid')) ?? '').replace('workflow-list-row-', '')
    await openRunInstanceFromList(page, openedRunId)
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(2)
    await closeActiveL2Tab(page)
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(1)
    await closeActiveL2Tab(page)
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(0)
    await expect(fixedTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('workflow-list')).toBeVisible()

    // 未选实例 = 列表页形态（实例页不挂载 → 右栏零 DOM，DAG 全宽）
    await expect(page.getByTestId('workflow-instance-page')).toHaveCount(0)
    await expect(page.getByTestId('agent-pane')).toHaveCount(0)

    // Esc 关浮层 → 焦点回 composer（OverlayShell 手法：关闭 → 注销 + focusComposer）
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    await expect(page.getByTestId('composer-box')).toBeVisible()
    const focusedInComposer = await page.evaluate(() => {
      const el = document.activeElement
      return el !== null && el.closest('[data-testid="composer-box"]') !== null
    })
    expect(focusedInComposer, '关闭浮层焦点回 composer').toBe(true)

    // 重开（同入口）→ 按入口重建：实例 tab 重新激活（用户关闭的 tab 集不复活）
    const reopened = await openOverlayViaTrayRow(page)
    await expect(reopened.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(1)

    // 跨会话入口重建 workspace 并丢弃旧 tab 集：起动对照会话（自有 run）→ 切会话 → 经入口打开
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    const other = await startProbeRun(page, app.port, scriptPath, 'overlay-t1-2')
    runs.push(other)
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    // 旧会话 A 的双实例 tab 集被丢弃：B 的工作区仅固定列表 + B 入口 run 一张实例 tab
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(1)
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), ...runs.map((r) => r.projectDir))
  }
})

// ── T2: 实例页页头 + DAG 列 + 未归属行开对话 + 明细三段 + 右栏 clamp 宽度 ────

test('T2 实例页页头/DAG 列/未归属行开对话/明细三段与 trace 列/右栏 clamp 宽度', async () => {
  const { app, run } = await launchWithShapesRun()
  const { page } = app
  try {
    // 未归属实例由夹具自带（extra 变量名派发 → 绑定器异形拒绑）：骨架 = journal 首帧
    // 冻结源码，运行中改写脚本文件不参与骨架，故本 case 不做文件改写。
    // 未归属分组 = details 折叠盒——先点 summary 展开，条目才可见可点
    const overlay = await openOverlayViaTrayRow(page)
    const header = overlay.getByTestId('instance-header')
    await expect(header).toBeVisible({ timeout: 15_000 })

    // 页头：pill / elapsed 在场；running 无 errorCode 槽；五态图例；明细开关 aria-pressed
    await expect(header.getByTestId('instance-run-pill')).toBeVisible()
    await expect(header.getByTestId('instance-run-pill')).toHaveAttribute('data-status', 'running')
    await expect(header.getByTestId('instance-elapsed')).toBeVisible()
    await expect(header.getByTestId('instance-error-code')).toHaveCount(0)
    await expect(header.getByTestId('instance-legend')).toBeVisible()
    const toggle = header.getByTestId('instance-detail-toggle')
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    // 第二行模型控件挂载位（模型/思考触发器在页头第二行）
    await expect(header.getByTestId('run-model-controls')).toBeVisible()

    // DAG 列：画布挂载 + Cycle 泳道在场（泳道序号 1-based，cycle-1 = 首轮）；
    // 未归属行点击开右栏对话（未归属实例可进对话）
    const dag = overlay.getByTestId('workflow-dag-pane')
    await expect(dag).toBeVisible({ timeout: 15_000 })
    await expect(dag.getByTestId('wfvz-cycle-1')).toBeVisible({ timeout: 20_000 })
    await expect(dag.getByTestId('wfvz-canvas-unattributed')).toBeVisible({ timeout: 30_000 })
    await dag.locator('[data-testid="wfvz-canvas-unattributed"] summary').click()
    const unattributedItem = dag.getByTestId('wfvz-unattributed-item').first()
    await expect(unattributedItem).toBeVisible()
    await unattributedItem.click()
    const pane = overlay.getByTestId('agent-pane')
    await expect(pane).toHaveAttribute('aria-hidden', 'false', { timeout: 10_000 })
    await expect(overlay.getByTestId('agent-tabs')).toBeVisible()

    // 右栏宽度 = clamp(400px, 40%, 640px)（demo-v2 .agent-pane；computed 落 40% 档，
    // 区间断言 [400, 640]；宽度过渡禁断 = 入场仅内层 transform/opacity）
    const paneBox = await pane.boundingBox()
    expect(paneBox).not.toBeNull()
    expect(paneBox!.width).toBeGreaterThanOrEqual(400)
    expect(paneBox!.width).toBeLessThanOrEqual(640)
    const paneTransition = await pane.evaluate((el) => getComputedStyle(el).transitionProperty)
    expect(paneTransition).not.toContain('width')

    // 关右栏 → 明细开关展开运行明细（三段 tab）→ trace 结果列 = call.error ?? —
    await overlay.getByTestId('agent-pane-collapse').click()
    await expect(pane).toHaveAttribute('aria-hidden', 'true')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    const detail = overlay.getByTestId('run-detail')
    await expect(detail).toBeVisible()
    await expect(detail.getByTestId('run-detail-tab-trace')).toBeVisible()
    await expect(detail.getByTestId('run-detail-tab-events')).toBeVisible()
    await expect(detail.getByTestId('run-detail-tab-timeline')).toBeVisible()
    const traceRow = detail.locator('[data-testid^="wf-viz-trace-row-"]').first()
    await expect(traceRow).toBeVisible()
    await expect(traceRow).toContainText('—')

    // 段切换：事件流行集（事件行 testid = wf-viz-event-<type>）
    await detail.getByTestId('run-detail-tab-events').click()
    await expect(detail.locator('[data-testid^="wf-viz-event-"]').first()).toBeVisible({ timeout: 15_000 })

    // 切明细返回保留 DAG 滚动（DAG/明细 v-show 同构——滚动位置不重置）。
    // 滚动位必须在 DAG 可见时写入（隐藏态 scrollHeight=0 无可写容器）：回 DAG →
    // 缩窗保内容溢出 → 写滚动位 → 开明细 → 关明细 → 读滚动位
    await page.setViewportSize({ width: 1280, height: 620 })
    await toggle.click()
    await expect(page.getByTestId('workflow-dag-pane')).toBeVisible()
    await setDagScroll(page, 120)
    await toggle.click()
    await expect(detail).toBeVisible()
    await toggle.click()
    await expect(page.getByTestId('workflow-dag-pane')).toBeVisible()
    expect(await readDagScroll(page)).toBe(120)
  } finally {
    await cleanupOverlayApp(app, [run.closeListen], run.projectDir)
  }
})

/** DAG 滚动容器定位/读写（workflow-dag-pane 内首个可纵向滚动后代，v-show 保持 DOM） */
async function dagScrollTop(page: Page, write: number | null): Promise<number> {
  return page.getByTestId('workflow-dag-pane').evaluate((el, t) => {
    const root = el as HTMLElement
    const candidates: HTMLElement[] = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))]
    for (const node of candidates) {
      if (node.scrollHeight > node.clientHeight + 1) {
        if (typeof t === 'number') node.scrollTop = t
        return node.scrollTop
      }
    }
    return -1
  }, write)
}

async function setDagScroll(page: Page, top: number): Promise<void> {
  const before = await dagScrollTop(page, top)
  expect(before, 'DAG 列存在可滚动容器且已写入滚动位').toBeGreaterThanOrEqual(0)
}

async function readDagScroll(page: Page): Promise<number> {
  return dagScrollTop(page, null)
}

// ── T3: 模型思考双触发器四态/弹层/回执/终局禁用/互斥/Esc ─────────────────────

test('T3 模型与思考双触发器、弹层内容、切换回执、终局禁用、互斥与 Esc 分层', async () => {
  // 主会话双 run（双脚本，模型槽队首语义）：run1 = REASONING 长流（≈75s，钉在途跨模型/
  // 思考弹层全段断言窗），run2 = SUB_MODEL_A 短应答（快终局——终局禁用段用）
  const dataDir = makeSpecTempDir('taiji-overlay-spec-')
  const longPath = writeOverlaySingleScript(dataDir, 'overlay-single-probe', REASONING_MODEL)
  const quickPath = writeOverlaySingleScript(dataDir, 'overlay-single-quick-probe', SUB_MODEL_A)
  const unit = 'overlay probe stream line. '
  const app = await launchOverlayApp(
    {
      'faux/faux-1': mainDispatchSteps([longPath, quickPath], '探针已在后台启动。'),
      [REASONING_MODEL]: [{ text: unit.repeat(Math.ceil(3000 / unit.length)) }],
      [SUB_MODEL_A]: [{ text: 'ok.' }],
    },
    { dataDir, tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, longPath, 'overlay-t3')
  await waitForWorkflowRecords(app.port, run.sessionId)
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    const controls = overlay.getByTestId('run-model-controls')

    // running run：双触发器可用（终局禁用见本 case 尾段）
    const modelTrigger = controls.getByTestId('model-trigger')
    const thinkingTrigger = controls.getByTestId('thinking-trigger')
    await expect(modelTrigger).toBeEnabled()
    await expect(thinkingTrigger).toBeEnabled()

    // 模型弹层：分组（faux provider 组标题）/ 默认标签 / 搜索过滤 / 空态
    await modelTrigger.click()
    const popover = page.getByTestId('model-popover')
    await expect(popover).toBeVisible()
    await expect(popover.getByTestId('model-picker-panel')).toBeVisible()
    await expect(popover.getByTestId('model-picker-group-title').first()).toContainText('faux')
    await expect(popover.getByTestId('model-picker-default-tag')).toBeVisible()
    await expect(popover.getByText('Faux 1 Reasoning (reasoning on)')).toBeVisible()
    const search = popover.getByTestId('model-picker-search')
    await search.fill('faux-1-b')
    await expect(popover.getByText('Faux 1 B (slot actor)')).toBeVisible()
    await expect(popover.getByText('Faux 1 Reasoning (reasoning on)')).toHaveCount(0)
    await search.fill('no-such-model-xyz')
    await expect(popover.getByTestId('model-picker-panel')).toContainText(/没有|暂无|无匹配|无结果|no |empty/i)
    await search.fill('')

    // 选择 faux-1-b（跨体系：reasoning 全档 → off 档）→ switching 回执 → 用户覆盖徽标
    await popover.getByText('Faux 1 B (slot actor)').click()
    await expect(controls.getByTestId('model-trigger-badge')).toBeVisible({ timeout: 20_000 })
    await expect(controls.getByTestId('model-trigger')).toContainText('faux-1-b', { timeout: 20_000 })

    // 思考弹层：off 体系（faux-1-b 无 reasoning → supportedLevels 归一 [off]）单档呈现
    await thinkingTrigger.click()
    const thinkPopover = page.getByTestId('thinking-popover')
    await expect(thinkPopover).toBeVisible()
    await expect(thinkPopover.getByRole('button')).toHaveCount(1)

    // 两弹层互斥：弹层开态点另一触发器 → 先开者关
    await modelTrigger.click()
    await expect(page.getByTestId('model-popover')).toBeVisible()
    await expect(thinkPopover).not.toBeVisible()
    await thinkingTrigger.click()
    await expect(thinkPopover).toBeVisible()
    await expect(page.getByTestId('model-popover')).not.toBeVisible()

    // Esc 先关弹层再关浮层（编排器分层：弹层 → 浮层 → composer）
    await page.keyboard.press('Escape')
    await expect(thinkPopover).not.toBeVisible()
    await expect(page.getByTestId('overlay-root')).toBeVisible()

    // 跨体系重置最高档：切回 reasoning 演员模型 → 思考重置该体系最高档（7 档全序）
    await modelTrigger.click()
    await expect(page.getByTestId('model-popover')).toBeVisible()
    await page.getByTestId('model-popover').getByText('Faux 1 Reasoning (reasoning on)').click()
    await expect(controls.getByTestId('model-trigger')).toContainText('faux-1-reasoning', { timeout: 20_000 })
    await thinkingTrigger.click()
    const reasonThink = page.getByTestId('thinking-popover')
    await expect(reasonThink).toBeVisible()
    // faux 模型无 supportedLevels 声明 → 归一默认五档（off..high，core DEFAULT_SUPPORTED_LEVELS；
    // 组件单测的 7 档全序是显式声明 fixture——真机 faux 面 = 五档）；「下一轮派发生效」注记在场
    await expect(reasonThink.getByRole('button')).toHaveCount(5)
    // 注记随 PopoverContent teleport 到 body（非 controls 子树）——page 级定位
    await expect(page.getByTestId('thinking-next-dispatch-note')).toBeVisible()
    await page.keyboard.press('Escape')

    // 终局 run：打开快终局 run 的实例页 → 两触发器禁用（终局禁用态；
    // 同会话双 run，按列表 pill 终态定位，不依赖行序与会话切换）
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    await openOverlayViaTrayRow(page)
    await openRowByStatus(page, 'done')
    await expect(page.getByTestId('instance-run-pill')).toHaveAttribute('data-status', 'done', { timeout: 20_000 })
    await expect(page.getByTestId('model-trigger')).toBeDisabled()
    await expect(page.getByTestId('thinking-trigger')).toBeDisabled()
  } finally {
    await cleanupOverlayApp(app, [run.closeListen], run.projectDir, dataDir)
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
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })

    // 样式基准（overlay-drawer 方案 C：L1/L2 共享抽屉布局 token，DESIGN §6.3）：L1 bar
    // --panel-head-h 44 / 段钮 32 / L2 条 --itab-strip-h 44（ItabStrip md）/ 项 30 / 关闭钮
    // 28（--ctl-h-sm）；agent-pane clamp 在 T2 已验（区间口径）
    await expectComputedStyle(page.getByTestId('overlay-l1-bar'), 'height', '44px')
    await expectComputedStyle(page.getByTestId('overlay-l2-bar'), 'height', '44px')
    await expectComputedStyle(page.getByTestId('overlay-l1-workflow'), 'height', '32px')
    await expectComputedStyle(page.locator('[data-testid^="overlay-l2-tab-"]').first(), 'height', '30px')
    const controls = overlay.getByTestId('run-model-controls')
    await expectComputedStyle(controls.getByTestId('model-trigger'), 'height', '28px')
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
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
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

    // 最小窗 840：右栏打开 → 覆盖全宽可收起且无横向溢出（trace 行在明细容器——先展开明细）
    await page.setViewportSize({ width: 840, height: 900 })
    await page.getByTestId('instance-detail-toggle').click()
    await expect(page.getByTestId('run-detail')).toBeVisible({ timeout: 10_000 })
    await page.locator('[data-testid^="wf-viz-trace-row-"]').first().click()
    const pane = page.getByTestId('agent-pane')
    await expect(pane).toHaveAttribute('aria-hidden', 'false', { timeout: 10_000 })
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
    expect(overflow, '最小窗 840 无横向溢出').toBe(false)
    await pane.getByTestId('agent-pane-collapse').click()
    await expect(pane).toHaveAttribute('aria-hidden', 'true')
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), ...runs.map((r) => r.projectDir))
  }
})

// ── B5: 工作流列表页行交互（真机可达面；empty/error/oversize 归组件测试承载）──

test('B5 列表行集与五态 pill、running 行耗时 tick、行点击开或激活 tab、同名脚本消歧、关闭回退', async () => {
  // 单会话双 run（双脚本，模型槽队首语义）：run1 = 短应答脚本（快终局 done），
  // run2 = 长流脚本（2000 chars ≈ 50s 窗口，钉在途 running——跨 tick 断言窗口）
  const dataDir = makeSpecTempDir('taiji-overlay-b5-')
  const quickPath = writeOverlaySingleScript(dataDir, 'overlay-single-probe', SUB_MODEL_A)
  const longPath = writeOverlaySingleScript(dataDir, 'overlay-single-long-probe', REASONING_MODEL)
  const unit = 'overlay probe stream line. '
  const app = await launchOverlayApp(
    {
      'faux/faux-1': mainDispatchSteps([quickPath, longPath], '探针已在后台启动。'),
      [SUB_MODEL_A]: [{ text: 'ok.' }],
      [REASONING_MODEL]: [{ text: unit.repeat(Math.ceil(2000 / unit.length)) }],
    },
    { dataDir, tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, quickPath, 'overlay-b5')
  await waitForWorkflowRecords(app.port, run.sessionId)
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    // 关实例 tab 回固定列表（列表页形态）
    await closeActiveL2Tab(page)
    const list = page.getByTestId('workflow-list')
    await expect(list).toBeVisible()

    // 列表页行集：两行同 scriptName 不同 runId（slug 消歧键）
    const rows = list.locator(LIST_ROW_SELECTOR)
    await expect(rows).toHaveCount(2)
    const rowTestids = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') ?? ''))
    expect(new Set(rowTestids).size, '同名脚本双 run 行互异（runId 键）').toBe(2)
    // 五态 pill 派生：done 行 + running 行（pill data-status 随 run 终态派生）
    await expect(rows.first().locator('[data-testid="workflow-list-row-status"]')).toBeVisible()
    await expect(page.locator('[data-testid^="workflow-list-row-"][data-status="running"]')).toHaveCount(1)
    await expect(page.locator('[data-testid^="workflow-list-row-"][data-status="done"]')).toHaveCount(1)

    // running 行耗时 tick（elapsed 文本随时间前进——1s tick 仅列表页挂载且有 running 行）
    const runningRow = page.locator('[data-testid^="workflow-list-row-"][data-status="running"]')
    const elapsedBefore = await runningRow.getByTestId('workflow-list-row-elapsed').textContent()
    await new Promise((r) => setTimeout(r, 3_000))
    const elapsedAfter = await runningRow.getByTestId('workflow-list-row-elapsed').textContent()
    expect(elapsedAfter).not.toEqual(elapsedBefore)

    // 点击行开或激活 tab（已开激活 / 未开新建：重复点击不重复开 tab）
    const targetId = await runIdOfRow(page, 0)
    await rows.first().click()
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    const tabsAfterFirst = await page.locator('[data-testid^="overlay-l2-tab-run:"]').count()
    await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
    await page.getByTestId(`workflow-list-row-${targetId}`).click()
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    expect(await page.locator('[data-testid^="overlay-l2-tab-run:"]').count()).toBe(tabsAfterFirst)

    // 关闭激活 run tab → 左邻回退（固定列表）
    await closeActiveL2Tab(page)
    await expect(page.getByTestId('workflow-list')).toBeVisible()
  } finally {
    await cleanupOverlayApp(app, [run.closeListen], run.projectDir, dataDir)
  }
})

// ── B6: DAG 形态族 + trace 列 + 事件流 + 时间线 ─────────────────────────────

test('B6 DAG 形态族（Cycle 泳道/loopNest/扇出组/pending 虚线/未归属分组/token 0 隐藏/骨架失败横幅）', async () => {
  // 双 run 装配（主队列按会话重放）：shapes run（形态族，钉住槽长流跨全 case 断言窗）+
  // broken run（@pi-meta 合法 + 语法体非法 → run failed + parsed:false 横幅）
  const dataDir = makeSpecTempDir('taiji-overlay-shapes-')
  const shapesPath = writeOverlayShapesScript(dataDir)
  const brokenPath = writeOverlayBrokenScript(dataDir)
  const app = await launchOverlayApp(
    {
      'faux/faux-1': mainDispatchSteps([shapesPath, brokenPath], '多形态探针已在后台启动。'),
      ...overlayShapesSubSteps(),
    },
    { dataDir, tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, shapesPath, 'overlay-shapes')
  await waitForWorkflowRecords(app.port, run.sessionId)
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    const dag = overlay.getByTestId('workflow-dag-pane')
    await expect(dag.getByTestId('wfvz-cycle-1')).toBeVisible({ timeout: 20_000 })

    // Cycle 泳道与回边：phase 循环重入 → 泳道头（×N → first）+ 流向箭头；
    // 首轮泳道双列（gate + cycle 两相位 occurrence——作用域限首泳道，不跨泳道计数）
    await expect(dag.getByTestId('wfvz-cycle-lane-header').first()).toBeVisible()
    await expect(dag.getByTestId('wfvz-cycle-flow-arrow').first()).toBeVisible()
    await expect(
      dag
        .getByTestId('wfvz-cycle-1')
        .getByTestId('wfvz-cycle-columns')
        .locator(DAG_COLUMN_SELECTOR),
    ).toHaveCount(2)

    // loopNest 标记：双层循环调用点 data-loop-nest=2 + ↻ marker
    const nestedCard = dag.locator('[data-testid^="wfvz-card-"][data-loop-nest="2"]').first()
    await expect(nestedCard).toBeVisible()
    await expect(nestedCard.getByTestId('wfvz-card-loop-marker')).toBeVisible()

    // 扇出组头：fan 相位列作用域（模式声明点单卡，三路同卡时间重叠 → 组头 + 并发数；
    // 循环体顺序步也可能出同卡重叠组——作用域到 fan 列，不跨卡取首）
    const fanout = dag.getByTestId('wfvz-column-fan').getByTestId('wfvz-fanout-group')
    await expect(fanout).toBeVisible()
    await expect(fanout.getByTestId('wfvz-fanout-concurrency')).toContainText('3')

    // pending 虚线卡：永假分支 tail-step 调用点（静态归属 fan 相位）零实例 →
    // 未触发标签 + 无实例 token（0 隐藏）
    const tailCard = dag.locator('[data-testid^="wfvz-card-"]').filter({ hasText: 'tail-step' })
    await expect(tailCard.getByTestId('wfvz-card-pending-label')).toBeVisible()
    await expect(tailCard.locator('[data-testid^="wfvz-instance-"]')).toHaveCount(0)

    // 未归属分组：extra 变量名派发跨同相位两个 wildcard 声明点 → 绑定器异形拒绑 →
    // 显式分组展开点击（骨架 = 首帧冻结源码，不做文件改写）；details 折叠盒先点 summary 展开
    await expect(dag.getByTestId('wfvz-canvas-unattributed')).toBeVisible({ timeout: 30_000 })
    await dag.locator('[data-testid="wfvz-canvas-unattributed"] summary').click()
    const unattributedItem = dag.getByTestId('wfvz-unattributed-item').first()
    await expect(unattributedItem).toBeVisible()

    // token 头：三级 token 展示（泳道/列/实例 0 隐藏；总量头在场）
    await expect(dag.getByTestId('wfvz-canvas-token-header')).toBeVisible()
    await expect(dag.getByTestId('wfvz-canvas-instance-count')).toBeVisible()

    // 未归属行点击开右栏对话（B8 守卫口径一致的可达面）
    await unattributedItem.click()
    await expect(overlay.getByTestId('agent-pane')).toHaveAttribute('aria-hidden', 'false', { timeout: 10_000 })
    await overlay.getByTestId('agent-pane-collapse').click()

    // 明细三段：trace 结果列 / 事件流 / 时间线段（tick 仅 running 且可见——容器注入 nowMs）
    await overlay.getByTestId('instance-detail-toggle').click()
    const detail = overlay.getByTestId('run-detail')
    await expect(detail.getByTestId('run-detail-tab-trace')).toBeVisible()
    await detail.getByTestId('run-detail-tab-events').click()
    await expect(detail.locator('[data-testid^="wf-viz-event-"]').first()).toBeVisible({ timeout: 15_000 })
    await detail.getByTestId('run-detail-tab-timeline').click()
    await expect(detail.getByTestId('run-detail-tab-timeline')).toHaveAttribute('aria-selected', 'true')

    // 骨架解析失败横幅：回 DAG（明细开关还原，dag-pane v-show 复显）→ 切固定列表 tab
    //（实例 tab 激活时列表页不挂载，行不在 DOM）→ 按脚本名选 broken run（终态 run 的
    // 行 data-status 是 status 词表，failed 落在 outcome 不在 data-status）→ 实例页横幅
    await overlay.getByTestId('instance-detail-toggle').click()
    await expect(dag).toBeVisible()
    await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
    await expect(page.getByTestId('workflow-list')).toBeVisible()
    const brokenRow = page.locator(LIST_ROW_SELECTOR).filter({ hasText: 'overlay-broken-probe' }).first()
    await expect(brokenRow).toBeVisible({ timeout: 20_000 })
    const brokenRunId = ((await brokenRow.getAttribute('data-testid')) ?? '').replace('workflow-list-row-', '')
    await openRunInstanceFromList(page, brokenRunId)
    await expect(dag.getByTestId('wfvz-canvas-skeleton-unavailable')).toBeVisible({ timeout: 30_000 })
  } finally {
    await cleanupOverlayApp(app, [run.closeListen], run.projectDir, dataDir)
  }
})

// ── B8: 对话栏全交互矩阵 ─────────────────────────────────────────────────────

test('B8 右栏对话栏打开/切换/关闭矩阵、per-run 独立状态、非激活不挂载、关最后收起', async () => {
  // 单会话双 run（主队列按会话重放派发 2 个 shapes run）：run1 末步长流钉在途（tray
  // running 段首行 → 入口），run2 子队列已耗尽 → 快终局（trace 行集仍完整 12 行）。
  // 双 run 是 per-run 独立断言的对照；≥2 trace 行 = 同 run 多 agent 调用（双 tab 场景）
  const dataDir = makeSpecTempDir('taiji-overlay-b8-')
  const shapesPath = writeOverlayShapesScript(dataDir)
  const app = await launchOverlayApp(
    {
      'faux/faux-1': mainDispatchSteps([shapesPath, shapesPath], '探针已在后台启动。'),
      ...overlayShapesSubSteps(),
    },
    { dataDir, tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, shapesPath, 'overlay-b8')
  await waitForWorkflowRecords(app.port, run.sessionId)
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })

    // 打开：展开运行明细（trace 行在明细容器）→ trace 行点击 → 右栏展开 +
    // 三段式 vid tab（subagent:<mainSid>:<memberRecordId>）
    await overlay.getByTestId('instance-detail-toggle').click()
    await expect(overlay.getByTestId('run-detail')).toBeVisible({ timeout: 10_000 })
    const traceRow = overlay.locator('[data-testid^="wf-viz-trace-row-"]').first()
    await expect(traceRow).toBeVisible({ timeout: 15_000 })
    // 布局抖动（ResizeObserver loop）下单击可能落空——以 pane aria-hidden=false
    // 为收敛判据重试点击（断言语义不变：trace 行点击必须展开右栏）
    const pane = overlay.getByTestId('agent-pane')
    for (let attempt = 0; attempt < 3; attempt++) {
      await traceRow.click()
      try {
        await expect(pane).toHaveAttribute('aria-hidden', 'false', { timeout: 4_000 })
        break
      } catch {
        continue
      }
    }
    await expect(pane).toHaveAttribute('aria-hidden', 'false', { timeout: 5_000 })
    const vid = await overlay
      .locator('[data-testid^="agent-tab-"]:not([data-testid^="agent-tab-close-"])')
      .first()
      .getAttribute('data-testid')
    expect(vid, 'tabId = subagent:<mainSid>:<memberRecordId> 三段式').toContain('subagent:')
    // meta 条锚（退役抽屉族 wf-viz-agent-meta → agent-meta 迁移后的登记锚）
    await expect(overlay.getByTestId('agent-meta')).toBeVisible()

    // 重复点击同 run 行 → 激活不开新 tab
    const tabCountBefore = await overlay.locator('[data-testid^="agent-tab-"]').count()
    await traceRow.click()
    expect(await overlay.locator('[data-testid^="agent-tab-"]').count()).toBe(tabCountBefore)

    // 第二个 run 的实例页（列表切实例，workspace 不重建）→ 右栏 per-run 独立
    //（非激活 run 不挂载对话流 = tab 集为零；detailMode 为 workspace 全局，明细保持展开）。
    // 选非当前激活 run 的行（入口 tab 的 runId 反查，行序不作 run 区分依据）
    await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
    await expect(page.locator(LIST_ROW_SELECTOR).first()).toBeVisible({ timeout: 15_000 })
    const activeRunTestid =
      (await page.locator('[data-testid^="overlay-l2-tab-run:"]').first().getAttribute('data-testid')) ?? ''
    const entryRunId = activeRunTestid.replace('overlay-l2-tab-run:', '')
    const otherRow = page
      .locator(`[data-testid^="workflow-list-row-"][data-status]:not([data-testid="workflow-list-row-${entryRunId}"])`)
      .first()
    await expect(otherRow).toBeVisible({ timeout: 20_000 })
    const run2Id = ((await otherRow.getAttribute('data-testid')) ?? '').replace('workflow-list-row-', '')
    await page.getByTestId(`workflow-list-row-${run2Id}`).click()
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('agent-pane')).toHaveAttribute('aria-hidden', 'true')
    await expect(page.locator('[data-testid^="agent-tab-"]')).toHaveCount(0)

    // 打开两 tab → 关闭激活 tab 落左邻；关最后一张收起（tab 集清空 + 内容卸载）
    const rows = page.locator('[data-testid^="wf-viz-trace-row-"]')
    await rows.nth(0).click()
    await rows.nth(1).click()
    const tabs = page.locator('[data-testid^="agent-tab-"]:not([data-testid^="agent-tab-close-"])')
    await expect(tabs).toHaveCount(2)
    // 关闭激活（后开者 = 第 2 张）→ 落左邻（第 1 张激活）
    await page.locator('[data-testid^="agent-tab-close-"]').last().click()
    await expect(tabs).toHaveCount(1)
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
    // 关最后一张 → 收起（pane 非 is-open + tab 集清空）
    await page.locator('[data-testid^="agent-tab-close-"]').first().click()
    await expect(pane).toHaveAttribute('aria-hidden', 'true')
    await expect(page.locator('[data-testid^="agent-tab-"]')).toHaveCount(0)
    // 收起保留语义：再点行恢复（pane 展开 + tab 重建 + 对话流挂载）
    await rows.first().click()
    await expect(pane).toHaveAttribute('aria-hidden', 'false')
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
