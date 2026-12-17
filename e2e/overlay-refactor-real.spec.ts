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
import type { FauxStep } from './fixtures/launch-app-real'
import {
  launchOverlayApp,
  startProbeRun,
  createSessionOnly,
  selectSessionInSidebar,
  waitForWorkflowRecords,
  openOverlayViaTrayRow,
  openSchedulerViaQuickCard,
  openCanvasViaTrayRow,
  selectOverlaySegment,
  seedSchedulerStore,
  makeSchedulerTask,
  seedCanvas,
  canvasMutate,
  listCanvasIds,
  expectComputedStyle,
  cleanupOverlayApp,
  makeSpecTempDir,
  WF_LIST_TAB_KEY,
} from './fixtures/overlay-refactor-real-helpers'
import {
  FAUX_TPS,
  SUB_MODEL_A,
  REASONING_MODEL,
  overlayShapesDispatchSteps,
  overlayShapesSubSteps,
  writeOverlayWorkflowScripts,
  UNATTRIBUTED_EDIT_FROM,
  UNATTRIBUTED_EDIT_TO,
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
 * 单探针 run 装配：脚本入盘 → launch → 起 run（faux 主派发 + 子长流钉在途）。
 * runningCount 个 run 走 subModel 长流队列（running 态），doneCount 个 run 走
 * SUB_MODEL_A 空队列（faux 默认短应答 → 快终局 done，终局态断言用）。
 */
async function launchWithProbeRuns(opts: {
  runningCount: number
  doneCount?: number
  subModel?: string
  label: string
}): Promise<{ app: AppHandle; runs: RunHandle[]; scriptPath: string }> {
  const subModel = opts.subModel ?? SUB_MODEL_A
  const dataDir = makeSpecTempDir('taiji-overlay-spec-')
  const { singlePath } = writeOverlayWorkflowScripts(dataDir, subModel)
  const totalCount = opts.runningCount + (opts.doneCount ?? 0)
  const dispatch = mainDispatchSteps(
    Array.from({ length: totalCount }, () => singlePath),
    '探针已在后台启动。',
  )
  const unit = 'overlay probe stream line. '
  const longStream: FauxStep = { text: unit.repeat(Math.ceil(600 / unit.length)) }
  const responses: Record<string, FauxStep[]> = { 'faux/faux-1': dispatch }
  if (opts.runningCount > 0) {
    responses[subModel] = Array.from({ length: opts.runningCount }, () => ({ ...longStream }))
  }
  if (opts.doneCount) {
    responses[SUB_MODEL_A] = Array.from({ length: opts.doneCount }, () => ({ text: 'quick done.' }))
  }
  const app = await launchOverlayApp(responses, { dataDir, tps: FAUX_TPS })
  const runs: RunHandle[] = []
  for (let i = 0; i < totalCount; i++) {
    runs.push(await startProbeRun(app.page, app.port, singlePath, `${opts.label}-${i}`))
  }
  for (const run of runs) await waitForWorkflowRecords(app.port, run.sessionId)
  return { app, runs, scriptPath: singlePath }
}

/** 多形态探针装配（T2/B6）：shapes 脚本 + 11 步子队列 + 末步长流钉在途 */
async function launchWithShapesRun(): Promise<{ app: AppHandle; run: RunHandle; shapesPath: string }> {
  const dataDir = makeSpecTempDir('taiji-overlay-shapes-')
  const { shapesPath } = writeOverlayWorkflowScripts(dataDir, SUB_MODEL_A)
  const app = await launchOverlayApp(
    { 'faux/faux-1': overlayShapesDispatchSteps(shapesPath), ...overlayShapesSubSteps() },
    { tps: FAUX_TPS },
  )
  const run = await startProbeRun(app.page, app.port, shapesPath, 'overlay-shapes')
  await waitForWorkflowRecords(app.port, run.sessionId)
  return { app, run, shapesPath }
}

// ── L2 tab 操作 helper ───────────────────────────────────────────────────────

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

/** 从列表行读 runId（行 testid 后缀 = runId） */
async function runIdOfRow(page: Page, rowNo: number): Promise<string> {
  const testid = await page.locator('[data-testid^="workflow-list-row-"]').nth(rowNo).getAttribute('data-testid')
  return (testid ?? '').replace('workflow-list-row-', '')
}

/** 切到固定列表 tab 并打开列表第 rowNo 行的实例页 */
async function openListRowInstance(page: Page, rowNo: number): Promise<string> {
  await page.locator(`[data-testid="overlay-l2-tab-${WF_LIST_TAB_KEY}"]`).click()
  await expect(page.getByTestId('workflow-list')).toBeVisible()
  const target = await runIdOfRow(page, rowNo)
  await openRunInstanceFromList(page, target)
  return target
}

// ── T1: 两层 tab 结构 / 关闭回退 / 跨会话重建 / 焦点回 composer ──────────────

test('T1: 两层 tab（L1 三段唯一关闭钮、L2 固定列表+实例 tab）、关闭回退、跨会话重建、焦点回 composer', async () => {
  // 会话 overlay-t1-0 双 run（实例 tab 左邻回退）+ 会话 overlay-t1-2 单 run（跨会话重建对照）
  const { app, runs } = await launchWithProbeRuns({ runningCount: 3, label: 'overlay-t1' })
  const { page } = app
  try {
    // 入口链：托盘行点击 → 浮层打开并定位该 run（实例 tab 激活）
    const overlay = await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })

    // L1 三段 + 唯一关闭钮（demo-v2 .bar1 54px 拓扑；role=tablist + roving tabindex）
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

    // 从列表打开第二个 run → 双实例 tab；关闭激活 tab 落左邻；关最后一张回固定列表
    await openListRowInstance(page, 1)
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

    // 跨会话入口重建 workspace 并丢弃旧 tab 集：切到会话 B（自有 run）经入口打开
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    await selectSessionInSidebar(page, 'overlay-t1-2')
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    // 旧会话 A 的双实例 tab 集被丢弃：B 的工作区仅固定列表 + B 入口 run 一张实例 tab
    await expect(page.locator('[data-testid^="overlay-l2-tab-run:"]')).toHaveCount(1)
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), runs.map((r) => r.projectDir))
  }
})

// ── T2: 实例页页头 + DAG 列 + 未归属行开对话 + 明细三段 + 右栏 clamp 宽度 ────

test('T2: 实例页页头/DAG 列/未归属行开对话/明细三段与 trace 列/右栏 clamp 宽度', async () => {
  const { app, run, shapesPath } = await launchWithShapesRun()
  const { page } = app
  try {
    // run 在途窗口内改写 cycle 调用点 description → 静态骨架失配 → 未归属实例
    const edited = fs.readFileSync(shapesPath, 'utf8').replace(UNATTRIBUTED_EDIT_FROM, UNATTRIBUTED_EDIT_TO)
    fs.writeFileSync(shapesPath, edited)
    await new Promise((r) => setTimeout(r, 2_000))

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

    // DAG 列：画布挂载 + Cycle 泳道在场；未归属行点击开右栏对话（未归属实例可进对话）
    const dag = overlay.getByTestId('workflow-dag-pane')
    await expect(dag).toBeVisible({ timeout: 15_000 })
    await expect(dag.getByTestId('wfvz-cycle-0')).toBeVisible({ timeout: 20_000 })
    await expect(dag.getByTestId('wfvz-canvas-unattributed')).toBeVisible({ timeout: 30_000 })
    await dag.getByTestId('wfvz-unattributed-item').first().click()
    const pane = overlay.getByTestId('agent-pane')
    await expect(pane).toHaveClass(/is-open/, { timeout: 10_000 })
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
    await expect(pane).not.toHaveClass(/is-open/)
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

    // 切明细返回保留 DAG 滚动（DAG/明细 v-show 同构——滚动位置不重置）
    await detail.getByTestId('run-detail-tab-trace').click()
    await expect(traceRow).toBeVisible()
    await setDagScroll(page, 120)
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
    let node: HTMLElement | null = el as HTMLElement
    while (node) {
      if (node.scrollHeight > node.clientHeight + 1) {
        if (typeof t === 'number') node.scrollTop = t
        return node.scrollTop
      }
      node = node.firstElementChild as HTMLElement | null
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

test('T3: 模型与思考双触发器、弹层内容、切换回执、终局禁用、互斥与 Esc 分层', async () => {
  // running run（reasoning 演员 = 全档体系）+ 快终局 run（SUB_MODEL_A 空队列 → done）
  const { app, runs } = await launchWithProbeRuns({
    runningCount: 1,
    doneCount: 1,
    subModel: REASONING_MODEL,
    label: 'overlay-t3',
  })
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
    await expect(popover.getByTestId('model-picker-panel')).toContainText(/没有|暂无|no |empty|无结果/i)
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
    // 全序 7 档（off..max，勿改序）；「下一轮派发生效」注记在场
    await expect(reasonThink.getByRole('button')).toHaveCount(7)
    await expect(controls.getByTestId('thinking-next-dispatch-note')).toBeVisible()
    await page.keyboard.press('Escape')

    // 终局 run：切到快终局 run 的实例页 → 两触发器禁用（终局禁用态）
    await page.keyboard.press('Escape')
    await selectSessionInSidebar(page, 'overlay-t3-1')
    await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('instance-run-pill')).toHaveAttribute('data-status', 'done', { timeout: 20_000 })
    await expect(page.getByTestId('model-trigger')).toBeDisabled()
    await expect(page.getByTestId('thinking-trigger')).toBeDisabled()
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), runs.map((r) => r.projectDir))
  }
})

// ── T4: 定时任务列表渲染 + 跨会话写锚定 + 无效果本地 notice + accepted 重拉 + 51 条拒绝 ──

test('T4: scheduler 任务列表渲染、跨会话写锚定、无效果本地 notice、accepted 清 notice 重拉、第 51 条拒绝', async () => {
  const dataDir = makeSpecTempDir('taiji-overlay-sched-')
  const projectDirs: string[] = []
  // 第一段启动：建归属会话 A → 预置 50 条任务到 A 的 store 分片 → 重启（写后重启形态）
  const first = await launchOverlayApp({})
  const a = await createSessionOnly(first.port, 'overlay-sched-a')
  projectDirs.push(a.projectDir)
  const overdue = Date.now() - 60_000
  const tasks = Array.from({ length: 50 }, (_, i) =>
    makeSchedulerTask({
      id: `task${String(i).padStart(2, '0')}`,
      name: `任务${i + 1}`,
      // task00 = 停用且已过期（无效果本地 notice 的确定性事实输入）；其余启用
      enabled: i > 0,
      nextRunAt: i === 0 ? overdue : Date.now() + 600_000,
    }),
  )
  seedSchedulerStore(dataDir, a.projectDir, a.sessionId, tasks)
  await first.cleanup()

  // 第二段启动（同 dataDir）：A 侧栏激活 → scheduler 快捷卡入口开浮层
  const app = await launchOverlayApp({
    // 第 51 条任务：faux 主对话首轮 schedule 工具调用（MAX_TASKS=50 → Task limit reached）
    'faux/faux-1': [
      { toolCalls: [{ name: 'schedule', args: { prompt: '第五十一个任务', schedule: '5m' } }] },
      { text: '调度完成。' },
    ],
  }, { dataDir })
  const listenCloses: Array<() => void> = []
  try {
    await selectSessionInSidebar(app.page, 'overlay-sched-a')
    const overlay = await openSchedulerViaQuickCard(app.page)
    await selectOverlaySegment(app.page, 'scheduler')

    // 任务列表 ViewHost 渲染：上限 50（stats + 行集）；两段式行（list-tree 行 + 行内动作条）
    await expect(app.page.getByTestId('scheduler-pane')).toBeVisible()
    const viewHost = overlay.getByTestId('view-host')
    await expect(viewHost).toBeVisible({ timeout: 15_000 })
    const listTree = viewHost.getByTestId('gui-list-tree')
    await expect(listTree).toBeVisible({ timeout: 20_000 })
    await expect(listTree).toContainText('任务50', { timeout: 20_000 })

    // 跨会话写锚定：焦点切 B（无 store 分片）→ scheduler L1 空态占位（empty=placeholder）
    const b = await createSessionOnly(app.port, 'overlay-sched-b')
    projectDirs.push(b.projectDir)
    await selectSessionInSidebar(app.page, 'overlay-sched-b')
    await selectOverlaySegment(app.page, 'scheduler')
    await expect(overlay.getByTestId('view-host-empty')).toBeVisible({ timeout: 15_000 })

    // 回 A：列表还原（per-session 分区），写命令只作用于 A
    await selectSessionInSidebar(app.page, 'overlay-sched-a')
    await selectOverlaySegment(app.page, 'scheduler')
    await expect(listTree).toContainText('任务50', { timeout: 15_000 })

    // 无效果本地确定性反馈：task00 停用且已过期 → 行动作 → 即时 notice、不发命令
    await listTree.locator('[data-testid^="gui-list-tree-action-"]').first().click()
    const noticeLine = viewHost.getByTestId('ansi-text')
    await expect(noticeLine).toBeVisible({ timeout: 10_000 })

    // toggle accepted → 清 notice + 触发一次重拉（行集仍在；accepted 不即时判失败）
    const actionButton = viewHost.locator('[data-testid^="gui-action-bar-item-"]').first()
    await actionButton.click()
    await expect(noticeLine).not.toBeVisible({ timeout: 15_000 })
    await expect(listTree).toContainText('任务50')

    // 第 51 条任务由 faux schedule 工具调用被拒（Task limit reached，事件流证据）
    const { openListenWs } = await import('./fixtures/launch-app-real')
    const { ws, events } = await openListenWs(app.port, a.sessionId)
    listenCloses.push(() => ws.close())
    await wsRoundTrip(
      app.port,
      { type: 'message.send', id: 'overlay-sched-send', payload: { sessionId: a.sessionId, content: '创建一个定时任务。' } },
      'overlay-sched-send',
      30_000,
    )
    const deadline = Date.now() + 60_000
    let rejected = false
    while (Date.now() < deadline && !rejected) {
      await new Promise((r) => setTimeout(r, 500))
      rejected = events.some((e) => JSON.stringify(e).includes('Task limit reached'))
    }
    expect(rejected, '第 51 条任务被拒（Task limit reached）').toBe(true)
  } finally {
    await cleanupOverlayApp(app, listenCloses, ...projectDirs, dataDir)
  }
})

// ── T5: 画布列表三态派生 / CanvasPane 直挂 / 收敛门禁 / 刷新 ─────────────────

test('T5: 画布列表三态派生与待修复计数、CanvasPane 直挂三 tab、not_converged 落导出 tab、canvas.updated 刷新', async () => {
  const app = await launchOverlayApp({})
  try {
    const owner = await createSessionOnly(app.port, 'overlay-canvas-owner')
    await selectSessionInSidebar(app.page, 'overlay-canvas-owner')

    // 播种两张：默认生长中 + review-request 后审查中（仅 in-progress 算审查中——B13 单源）
    await seedCanvas(app.port, owner.sessionId, '画布一生长中形态', 't5a')
    const ids = await listCanvasIds(app.port, owner.sessionId)
    expect(ids.length).toBe(2)
    await seedCanvas(app.port, owner.sessionId, '画布二审查中形态', 't5b')
    const idsAfter = await listCanvasIds(app.port, owner.sessionId)
    await canvasMutate(app.port, owner.sessionId, 'review-request', { canvasId: idsAfter[1] }, 't5rev')

    // 入口③：托盘画布行 → openCanvasTab（画布详情 tab 激活）
    const overlay = await openCanvasViaTrayRow(app.page)
    await expect(overlay.getByTestId('canvas-detail')).toBeVisible({ timeout: 15_000 })

    // 关详情 tab 回固定列表（cv:list）→ 列表页三态派生
    await closeActiveL2Tab(app.page)
    const list = app.page.getByTestId('canvas-list')
    await expect(list).toBeVisible({ timeout: 15_000 })
    await expect(list.getByTestId('canvas-list-rows').locator('[data-testid^="canvas-list-row-"]')).toHaveCount(2)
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

    // op 对话框抽验（编辑形态）+ 审查报告 tab
    await app.page.getByTestId('canvas-action-edit').click()
    await expect(app.page.getByTestId('canvas-op-dialog')).toBeVisible()
    await app.page.getByTestId('canvas-op-cancel').click()
    await app.page.getByTestId('canvas-detail-tab-review').click()
    await expect(app.page.getByTestId('canvas-review-panel')).toBeVisible()

    // 确认收敛走 runtime 判定 not_converged → 只落导出 tab（拒绝呈现，不本地写 converged）
    await app.page.getByTestId('canvas-converge-action').click()
    await expect(app.page.getByTestId('canvas-export-panel')).toBeVisible({ timeout: 15_000 })
    await expect(app.page.getByTestId('canvas-export-rejection')).toBeVisible()
    await expect(app.page.getByTestId('canvas-phase-badge')).not.toHaveAttribute('data-phase', 'converged')

    // canvas.updated 后列表/详情刷新：对另一张画布 review-request → 广播失效重拉
    await canvasMutate(app.port, owner.sessionId, 'review-request', { canvasId: ids[0] }, 't5upd')
    await app.page.keyboard.press('Escape')
    await selectOverlaySegment(app.page, 'canvas')
    await expect(app.page.getByTestId('canvas-list')).toBeVisible({ timeout: 15_000 })
    await expect(app.page.getByTestId('canvas-list-row-phase')).toHaveCount(2)
  } finally {
    await cleanupOverlayApp(app, [])
  }
})

// ── T6: 样式基准 / 键盘 / reduced-motion / 最小窗 840 ────────────────────────

test('T6: demo-v2.html 样式基准、方向键与焦点、Esc 分层、reduced-motion 瞬切、最小窗 840', async () => {
  const { app, runs } = await launchWithProbeRuns({ runningCount: 1, label: 'overlay-t6' })
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })

    // 样式基准（demo-v2.html 数值）：bar1 54 / bar2 48 / seg-btn 36 / l2-tab 32 /
    // trigger-text 32 / icon-btn 34；agent-pane clamp 在 T2 已验（区间口径）
    await expectComputedStyle(page.getByTestId('overlay-l1-bar'), 'height', '54px')
    await expectComputedStyle(page.getByTestId('overlay-l2-bar'), 'height', '48px')
    await expectComputedStyle(page.getByTestId('overlay-l1-workflow'), 'height', '36px')
    await expectComputedStyle(page.locator('[data-testid^="overlay-l2-tab-"]').first(), 'height', '32px')
    const controls = overlay.getByTestId('run-model-controls')
    await expectComputedStyle(controls.getByTestId('model-trigger'), 'height', '32px')
    await expectComputedStyle(page.getByTestId('overlay-close'), 'width', '34px')
    await expectComputedStyle(page.getByTestId('overlay-close'), 'height', '34px')
    // 13/12 字号 token：L1 段钮 text-sm(13)，L2 tab text-sm(13)
    await expectComputedStyle(page.getByTestId('overlay-l1-workflow'), 'font-size', '13px')
    await expectComputedStyle(page.locator('[data-testid^="overlay-l2-tab-"]').first(), 'font-size', '13px')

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

    // Esc 分层（浮层级）：无弹层在场 → Esc 直接关浮层 + 焦点回 composer
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('overlay-root')).toHaveCount(0)
    await expect(page.getByTestId('composer-box')).toBeVisible()

    // reduced-motion：瞬切无过渡（L2 tab 过渡时长归零——style.css 全局双通道兜底）
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    const l2TabDuration = await page
      .locator('[data-testid^="overlay-l2-tab-"]')
      .first()
      .evaluate((el) => getComputedStyle(el).transitionDuration)
    expect(l2TabDuration === '0s' || l2TabDuration === '0s, 0s', 'reduced-motion 瞬切无过渡').toBe(true)

    // 最小窗 840：右栏打开 → 覆盖全宽可收起且无横向溢出
    await page.setViewportSize({ width: 840, height: 900 })
    await page.locator('[data-testid^="wf-viz-trace-row-"]').first().click()
    const pane = page.getByTestId('agent-pane')
    await expect(pane).toHaveClass(/is-open/, { timeout: 10_000 })
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
    expect(overflow, '最小窗 840 无横向溢出').toBe(false)
    await pane.getByTestId('agent-pane-collapse').click()
    await expect(pane).not.toHaveClass(/is-open/)
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), runs.map((r) => r.projectDir))
  }
})

// ── B5: 工作流列表页行交互（真机可达面；empty/error/oversize 归组件测试承载）──

test('B5: 列表行集与五态 pill、running 行耗时 tick、行点击开或激活 tab、同名脚本消歧、关闭回退', async () => {
  // 两个 run：探针 run（running）+ 快终局 run（done；SUB_MODEL_A 空队列短应答）
  const { app, runs } = await launchWithProbeRuns({ runningCount: 1, doneCount: 1, label: 'overlay-b5' })
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    // 关实例 tab 回固定列表（列表页形态）
    await closeActiveL2Tab(page)
    const list = page.getByTestId('workflow-list')
    await expect(list).toBeVisible()

    // 列表页行集：两行同 scriptName 不同 runId（slug 消歧键）
    const rows = list.locator('[data-testid^="workflow-list-row-"]')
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
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), runs.map((r) => r.projectDir))
  }
})

// ── B6: DAG 形态族 + trace 列 + 事件流 + 时间线 ─────────────────────────────

test('B6: DAG 形态族（Cycle 泳道/loopNest/扇出组/pending 虚线/未归属分组/token 0 隐藏/骨架失败横幅）', async () => {
  const { app, run, shapesPath } = await launchWithShapesRun()
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    const dag = overlay.getByTestId('workflow-dag-pane')
    await expect(dag.getByTestId('wfvz-cycle-0')).toBeVisible({ timeout: 20_000 })

    // Cycle 泳道与回边：phase 循环重入 → 泳道头 + 流向箭头 + 双列（同泳道列集）
    await expect(dag.getByTestId('wfvz-cycle-lane-header')).toBeVisible()
    await expect(dag.getByTestId('wfvz-cycle-flow-arrow')).toBeVisible()
    await expect(dag.getByTestId('wfvz-cycle-columns').locator('[data-testid^="wfvz-column-"]')).toHaveCount(2)

    // loopNest 标记：双层循环调用点 data-loop-nest=2 + ↻ marker
    const nestedCard = dag.locator('[data-testid^="wfvz-card-"][data-loop-nest="2"]').first()
    await expect(nestedCard).toBeVisible()
    await expect(nestedCard.getByTestId('wfvz-card-loop-marker')).toBeVisible()

    // 扇出组头：parallel 三路 → 组头 + 并发数
    const fanout = dag.getByTestId('wfvz-fanout-group')
    await expect(fanout).toBeVisible()
    await expect(fanout.getByTestId('wfvz-fanout-concurrency')).toContainText('3')

    // pending 虚线卡：永假分支 tail-step 调用点零实例 → 未触发标签 + 无实例 token（0 隐藏）
    const tailCard = dag.locator('[data-testid^="wfvz-card-"]').filter({ hasText: 'tail-step' })
    await expect(tailCard.getByTestId('wfvz-card-pending-label')).toBeVisible()
    await expect(tailCard.locator('[data-testid^="wfvz-instance-"]')).toHaveCount(0)

    // 未归属分组：在途改写 cycle 调用点 → 实例绑不上静态骨架 → 显式分组展开点击
    const edited = fs.readFileSync(shapesPath, 'utf8').replace(UNATTRIBUTED_EDIT_FROM, UNATTRIBUTED_EDIT_TO)
    fs.writeFileSync(shapesPath, edited)
    await expect(dag.getByTestId('wfvz-canvas-unattributed')).toBeVisible({ timeout: 30_000 })
    const unattributedItem = dag.getByTestId('wfvz-unattributed-item').first()
    await expect(unattributedItem).toBeVisible()

    // token 头：三级 token 展示（泳道/列/实例 0 隐藏；总量头在场）
    await expect(dag.getByTestId('wfvz-canvas-token-header')).toBeVisible()
    await expect(dag.getByTestId('wfvz-canvas-instance-count')).toBeVisible()

    // 未归属行点击开右栏对话（B8 守卫口径一致的可达面）
    await unattributedItem.click()
    await expect(overlay.getByTestId('agent-pane')).toHaveClass(/is-open/, { timeout: 10_000 })
    await overlay.getByTestId('agent-pane-collapse').click()

    // 明细三段：trace 结果列 / 事件流 / 时间线段（tick 仅 running 且可见——容器注入 nowMs）
    await overlay.getByTestId('instance-detail-toggle').click()
    const detail = overlay.getByTestId('run-detail')
    await expect(detail.getByTestId('run-detail-tab-trace')).toBeVisible()
    await detail.getByTestId('run-detail-tab-events').click()
    await expect(detail.locator('[data-testid^="wf-viz-event-"]').first()).toBeVisible({ timeout: 15_000 })
    await detail.getByTestId('run-detail-tab-timeline').click()
    await expect(detail.getByTestId('run-detail-tab-timeline')).toHaveAttribute('aria-selected', 'true')

    // 骨架解析失败横幅：脚本改非法 → parsed:false 横幅（画布内部承担）
    fs.writeFileSync(shapesPath, 'this is not valid javascript !!!')
    await expect(dag.getByTestId('wfvz-canvas-skeleton-unavailable')).toBeVisible({ timeout: 30_000 })
  } finally {
    await cleanupOverlayApp(app, [run.closeListen], run.projectDir)
  }
})

// ── B8: 对话栏全交互矩阵 ─────────────────────────────────────────────────────

test('B8: 右栏对话栏打开/切换/关闭矩阵、per-run 独立状态、非激活不挂载、关最后收起', async () => {
  // 双 run 装配（第二 run 验 per-run 独立 tab 集与非激活不挂载）
  const { app, runs } = await launchWithProbeRuns({ runningCount: 2, label: 'overlay-b8' })
  const { page } = app
  try {
    const overlay = await openOverlayViaTrayRow(page)
    await expect(overlay.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })

    // 打开：trace 行点击 → 右栏展开 + 三段式 vid tab（subagent:<mainSid>:<memberRecordId>）
    const traceRow = overlay.locator('[data-testid^="wf-viz-trace-row-"]').first()
    await traceRow.click()
    const pane = overlay.getByTestId('agent-pane')
    await expect(pane).toHaveClass(/is-open/, { timeout: 10_000 })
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

    // 第二个 run 的实例页 → 右栏 per-run 独立（非激活 run 不挂载对话流 = tab 集为零）
    await page.keyboard.press('Escape')
    await selectSessionInSidebar(page, 'overlay-b8-1')
    await openOverlayViaTrayRow(page)
    await expect(page.getByTestId('workflow-instance-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('agent-pane')).not.toHaveClass(/is-open/)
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
    await expect(pane).not.toHaveClass(/is-open/)
    await expect(page.locator('[data-testid^="agent-tab-"]')).toHaveCount(0)
    // 收起保留语义：再点行恢复（pane 展开 + tab 重建 + 对话流挂载）
    await rows.first().click()
    await expect(pane).toHaveClass(/is-open/)
  } finally {
    await cleanupOverlayApp(app, runs.map((r) => r.closeListen), runs.map((r) => r.projectDir))
  }
})

// ── B15: 画布自动唤起四边界与 closedByUser ───────────────────────────────────

test('B15: 画布自动唤起四边界（归属会话/未开激活/已在画布/其它内容不抢焦点）与 closedByUser 打标', async () => {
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

    // 广播无 name 标题占位后补名：关详情回列表，行集最终呈现 statement 派生名
    await selectOverlaySegment(app.page, 'canvas')
    await closeActiveL2Tab(app.page)
    const list = app.page.getByTestId('canvas-list')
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
