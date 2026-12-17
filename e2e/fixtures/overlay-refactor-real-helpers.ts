/**
 * overlay 重构真实进程层装配与播种 helper（tests-docs 枝，F19）。
 *
 * 职责（acceptance.md 底部隔离纪律）：真实 app 装配（launchRealApp 临时 dataDir +
 * faux LLM）、scheduler store 预置（写后重启形态）、canvas 播种（WS canvas.mutate
 * 既有通道）、浮层入口 helper（托盘行 / scheduler 快捷卡 / 画布托盘行）。本文件零
 * 产品代码改动，既有 fixtures 只读复用（launch-app-real / skill-reload-real-helpers）。
 */
import { expect, type Page, type Locator } from '@playwright/test'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  launchRealApp,
  waitForRuntime,
  wsRoundTrip,
  waitForExtensionsReady,
  openListenWs,
  type FauxStep,
} from './launch-app-real'
import { makeTempDir } from './skill-reload-real-helpers'

export { makeTempDir }

/** core overlay workspace 固定列表 tab 键（core 单源字面镜像；漂移由 bundle 单测对账） */
export const WF_LIST_TAB_KEY = 'wf:list'
/** run 实例 tab 键（`run:<runId>`，core openRunTab 键式） */
export const runTabKey = (runId: string): string => `run:${runId}`

/** 装配返回句柄（cleanup 由调用方 finally 消费） */
export interface OverlayAppHandle { // oe-exempt:20261217:test:真机夹具装配句柄视图（launch 装配单实现，非待扩展接口）
  page: Page
  port: number
  dataDir: string
  cleanup: () => Promise<void>
}

/** launchRealApp 装配（model-keyed faux 队列直通；临时 dataDir 默认自建）。
 *  fauxResponses 支持数组形态（统一队列，无 --model 依赖——重启后 session.switch
 *  自动恢复派生 pi 的 argv 不带 --model，model-keyed 脚本会在扩展装载期抛错）。 */
export async function launchOverlayApp(
  fauxResponses: Record<string, FauxStep[]> | FauxStep[],
  opts: { dataDir?: string; tps?: number } = {},
): Promise<OverlayAppHandle> {
  const dataDir = opts.dataDir ?? makeTempDir('taiji-overlay-refactor-')
  // 空响应表 → 最小合法播种：faux provider 无 models 条目时 pi 拒载（baseUrl required），
  // settings 引用即失效 → session.create 必败；至少播种一个模型条目保 provider 合法
  const seededResponses =
    (Array.isArray(fauxResponses) ? fauxResponses.length : Object.keys(fauxResponses).length) > 0
      ? fauxResponses
      : { 'faux/faux-1': [] }
  const { page, cleanup } = await launchRealApp({
    dataDir,
    faux: {
      responses: seededResponses,
      tps: opts.tps,
    },
  })
  await expect(page).toHaveTitle(/太极/)
  let port = await waitForRuntime(dataDir, 30_000)
  expect(port).toBeGreaterThan(0)
  // 端口权威校准：port 文件在「旧 runtime 退出慢 × 新 runtime 端口派生」的竞争窗口里
  // 可能是陈旧值（ECONNREFUSED 形态）——runtime 启动成功后写的 runtime-instance.json
  // （pid+port）是权威记录；pid 存活校验通过才采信，陈旧记录（pid 已死）不采
  try {
    const inst = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime-instance.json'), 'utf-8')) as {
      pid: number
      port: number
    }
    process.kill(inst.pid, 0)
    if (inst.port > 0) port = inst.port
  } catch {
    // instance 记录缺失/进程已死 → 维持 port 文件值
  }
  await waitForExtensionsReady(dataDir)
  return { page, port, dataDir, cleanup }
}

/**
 * 起跑探针 workflow（建 session → 侧栏激活 → listen → faux workflow_run 派发）。
 * 返回 session id 与 cwd 临时目录（调用方 finally 清理——mkdtemp 自建自删红线）。
 */
export async function startProbeRun(
  page: Page,
  port: number,
  scriptPath: string,
  label: string,
): Promise<{ sessionId: string; projectDir: string; closeListen: () => void }> {
  const projectDir = makeTempDir('taiji-overlay-refactor-proj-')
  const createReply = await wsRoundTrip(
    port,
    { type: 'session.create', id: `overlay-create-${label}`, payload: { cwd: projectDir, label } },
    `overlay-create-${label}`,
  )
  expect(createReply.type).toBe('session.created')
  const session = createReply.payload.session as { id: string }
  await selectSessionInSidebar(page, label)
  const { ws } = await openListenWs(port, session.id)
  await wsRoundTrip(
    port,
    { type: 'message.send', id: `overlay-send-${label}`, payload: { sessionId: session.id, content: '运行探针脚本。' } },
    `overlay-send-${label}`,
    30_000,
  )
  return { sessionId: session.id, projectDir, closeListen: () => ws.close() }
}

/** 仅建会话不派发（对照 session / canvas 归属 / scheduler owner 用） */
export async function createSessionOnly(
  port: number,
  label: string,
  betweenCreateAndBoot?: (session: { id: string; projectDir: string }) => Promise<void>,
  modelOverride?: string,
): Promise<{ sessionId: string; projectDir: string }> {
  const projectDir = makeTempDir('taiji-overlay-refactor-proj-')
  const createReply = await wsRoundTrip(
    port,
    {
      type: 'session.create',
      id: `overlay-only-${label}`,
      payload: { cwd: projectDir, label, ...(modelOverride ? { modelOverride } : {}) },
    },
    `overlay-only-${label}`,
  )
  if (createReply.type !== 'session.created') {
    throw new Error(`session.create 失败：${JSON.stringify(createReply.payload).slice(0, 300)}`)
  }
  const session = createReply.payload.session as { id: string }
  if (betweenCreateAndBoot) {
    await betweenCreateAndBoot({ id: session.id, projectDir })
  }
  // 引导首条消息：pi 会话文件首次落盘条件 = 存在 user/assistant 消息——空会话重启后
  // 不进侧栏（pi 延迟写入契约），跨会话/重启场景必须先落盘。pi 进程在本消息才 spawn
  //（session_start 的盘读发生于此）——betweenCreateAndBoot 钩子（如 store 种子落盘）
  // 必须在本消息之前执行才能被 session_start 读到
  await wsRoundTrip(
    port,
    { type: 'message.send', id: `overlay-boot-${label}`, payload: { sessionId: session.id, content: '会话引导。' } },
    `overlay-boot-${label}`,
    30_000,
  )
  return { sessionId: session.id, projectDir }
}

/** 侧栏选中会话并等 composer 可用（tray-entry-real 同款；项目组折叠态先展开组头） */
/**
 * SIGKILL 本 dataDir 的全部 pi 子进程（模拟 pi 进程意外退出——之后的会话切换走产品
 * restore 链：respawn pi → session_start → 盘读分片 → 装配推送）。识别 = 进程 env
 * 含 PI_CODING_AGENT_DIR 对应的 dataDir（生产 pi 的 env 不同，构造性不误杀）。
 * 返回杀掉的进程数（0 = 没找到，调用方自行判断是否继续）。
 */
export function killDataDirPiProcesses(dataDir: string): number {
  try {
    const agentDirMarker = path.join(dataDir, 'agent')
    const out = execSync('ps -eo pid,command', { encoding: 'utf-8' })
    const candidates = out
      .split('\n')
      .filter((l) => l.includes('pi-darwin') || /\s\/pi\s/.test(l))
      .map((l) => Number.parseInt(l.trim().split(/\s+/)[0], 10))
      .filter((n) => Number.isFinite(n) && n > 0)
    let killed = 0
    // 两轮扫描补杀：单轮里部分进程的 ps eww 查询可能失败（被并发退出干扰），
    // 漏杀的 pi 会让会话切换走「激活现有」而非 restore 链（数据到达通道失效）
    for (let round = 0; round < 2; round++) {
      for (const pid of candidates) {
        try {
          process.kill(pid, 0)
        } catch {
          continue // 已死
        }
        try {
          // 双通道识别（任一命中即杀）：① env 串 TAIJI_AGENT_DATA_DIR=<dataDir>；
          // ② lsof 打开文件列表含 dataDir（pi eww 输出可能被截断，双通道互补）
          const envOut = execSync(`ps eww ${pid} 2>/dev/null`, { encoding: 'utf-8' })
          let hit = envOut.includes(`TAIJI_AGENT_DATA_DIR=${dataDir}`) || envOut.includes(agentDirMarker)
          if (!hit) {
            try {
              hit = execSync(`lsof -p ${pid} 2>/dev/null`, { encoding: 'utf-8' }).includes(dataDir)
            } catch {
              // lsof 失败不影响 env 通道结论
            }
          }
          if (hit) {
            process.kill(pid, 'SIGKILL')
            if (round === 0) killed += 1
          }
        } catch {
          // pid 已退出/权限——跳过
        }
      }
      if (round === 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
      }
    }
    return killed
  } catch {
    return 0
  }
}

/** 逐轮展开侧栏收起的项目组头（开合独立记忆持久化；展开是切换式，每轮重查收起锚点） */
export async function expandSidebarGroups(page: Page, targetVisible: () => Promise<boolean>): Promise<void> {
  for (let round = 0; round < 8 && !(await targetVisible()); round++) {
    const anchors = page.locator(
      '[data-testid="default-project-anchor"][aria-expanded="false"], [data-testid="project-group-toggle"][aria-expanded="false"]',
    )
    if ((await anchors.count()) === 0) break
    await anchors.first().click().catch(() => {})
    await page.waitForTimeout(400)
  }
}

export async function selectSessionInSidebar(page: Page, label: string): Promise<void> {
  const connBanner = page.getByText(/连接中/)
  await connBanner.waitFor({ state: 'hidden', timeout: 45_000 }).catch(() => {})
  const item = page.locator('.session-item').filter({ hasText: label }).first()
  try {
    await item.waitFor({ state: 'visible', timeout: 3_000 })
  } catch {
    // 项目区默认收起（开合独立记忆持久化）：逐轮展开一个收起组头，直到目标行可见。
    // 展开是切换式（同一组头二次点击会收合），每轮重查收起锚点集只点第一个；
    // 渲染竞态下单次 click 可能被吞（catch 兜底），轮次重试收敛。
    for (let round = 0; round < 8 && !(await item.isVisible()); round++) {
      const anchors = page.locator(
        '[data-testid="default-project-anchor"][aria-expanded="false"], [data-testid="project-group-toggle"][aria-expanded="false"]',
      )
      if ((await anchors.count()) === 0) break
      await anchors.first().click().catch(() => {})
      await item.waitFor({ state: 'visible', timeout: 1_500 }).catch(() => {})
    }
    await item.waitFor({ state: 'visible', timeout: 20_000 })
  }
  await expect(item).toBeVisible({ timeout: 10_000 })
  // 点击重试（列表异步恢复插入行会位移目标，竞态窗口内点到组头 = 反而收合；
  // 以 composer 出现为收敛判据，行消失则重新展开再点）
  const composer = page.getByTestId('composer-box')
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!(await item.isVisible().catch(() => false))) {
      const anchors = page.locator(
        '[data-testid="default-project-anchor"][aria-expanded="false"], [data-testid="project-group-toggle"][aria-expanded="false"]',
      )
      if ((await anchors.count()) > 0) await anchors.first().click().catch(() => {})
      await item.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {})
    }
    await item.click().catch(() => {})
    if (await composer.isVisible({ timeout: 2_000 }).catch(() => false)) break
  }
  await expect(composer).toBeVisible({ timeout: 30_000 })
}

/** 等 workflow store 可读到 run（容器可打开性门的数据事实前置，同 tray-entry-real） */
export async function waitForWorkflowRecords(port: number, sessionId: string): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const reply = await wsRoundTrip(
      port,
      { type: 'session.getWorkflows', id: 'overlay-wf-list', payload: { sessionId } },
      'overlay-wf-list',
    )
    const runs = (reply.payload?.workflows ?? []) as unknown[]
    if (runs.length > 0) return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`workflow store 60s 内未可读到 run（sessionId=${sessionId}）`)
}

// ── 浮层入口（三通道） ───────────────────────────────────────────────────────

/** 入口①：托盘 workflow 行点击 → 容器导航执行器 → 浮层定位该 run（实例 tab 激活） */
export async function openOverlayViaTrayRow(page: Page): Promise<Locator> {
  const button = page.locator('[data-testid="tray-widget-button"][data-widget-key="workflow"]')
  await expect(button).toBeVisible({ timeout: 15_000 })
  await button.click()
  const panel = page.locator('[data-testid="tray-panel"][data-panel-key="widget:workflow"]')
  await expect(panel).toBeVisible({ timeout: 10_000 })
  await panel.locator('[data-testid^="gui-list-tree-action-"]').first().click()
  const overlay = page.getByTestId('overlay-root')
  await expect(overlay).toBeVisible({ timeout: 15_000 })
  return overlay
}

/** 入口②：scheduler 快捷卡 →「打开定时任务面板」→ openSchedulerTab（无 workflow 数据可达） */
export async function openSchedulerViaQuickCard(page: Page): Promise<Locator> {
  // 入口按钮 = 快捷卡锚点 span 内层的 header-action 按钮（testid 稳定：
  // header-action-scheduler-manager-open，badge = 启用任务数）。点击 = toggle pin
  // （面板常驻开，后续 hover 无关）；composer 密度状态机在会话切换后有布局抖动，
  // force 跳过 actionability，重试至面板出现
  const entryButton = page
    .locator('[data-testid="scheduler-quick-anchor"] [data-testid="header-action-scheduler-manager-open"], [data-testid="header-action-scheduler-manager-open"]')
    .first()
  await expect(entryButton).toBeVisible({ timeout: 45_000 })
  const panel = page.getByTestId('scheduler-quick-panel')
  for (let attempt = 0; attempt < 4 && !(await panel.isVisible().catch(() => false)); attempt++) {
    await entryButton.click({ force: true }).catch(() => {})
    await panel.waitFor({ state: 'visible', timeout: 2_500 }).catch(() => {})
  }
  await expect(panel).toBeVisible({ timeout: 10_000 })
  await panel.getByTestId('scheduler-quick-open-overlay').click()
  const overlay = page.getByTestId('overlay-root')
  await expect(overlay).toBeVisible({ timeout: 15_000 })
  return overlay
}

/** 入口③：托盘画布面板行点击 → openCanvasTab（画布归属会话上下文）；面板键 = builtinKey
 *  词典（ComposerTray `native:<kind>`）非 `builtin:` 前缀，与外壳 data-panel-key 接口一致。
 *  expectedName：画布名过滤——焦点切换后托盘清单异步重拉，行过滤等待目标画布的行出现，
 *  杜绝点到上一会话的陈旧行（workspace 归属跟着行走）。 */
export async function openCanvasViaTrayRow(page: Page, expectedName?: string): Promise<Locator> {
  const button = page.locator('[data-testid="tray-builtin-button"][data-kind="canvas"]')
  await expect(button).toBeVisible({ timeout: 15_000 })
  const panel = page.locator('[data-testid="tray-panel"][data-panel-key="native:canvas"]')
  // hover 后面板未现 = hover 落空（布局抖动/指针事件竞态）——以面板可见为收敛判据重试
  for (let attempt = 0; attempt < 3; attempt++) {
    await button.hover().catch(() => {})
    try {
      await expect(panel).toBeVisible({ timeout: 4_000 })
      break
    } catch {
      continue
    }
  }
  await expect(panel).toBeVisible({ timeout: 10_000 })
  const rows = page.getByTestId('tray-canvas-row')
  const row = expectedName ? rows.filter({ hasText: expectedName }).first() : rows.first()
  await expect(row).toBeVisible({ timeout: 15_000 })
  await row.click()
  const overlay = page.getByTestId('overlay-root')
  await expect(overlay).toBeVisible({ timeout: 15_000 })
  return overlay
}

/** L1 段切换（l1 值 = workflow / scheduler / canvas；role=tab 段钮 + aria-selected 收敛） */
export async function selectOverlaySegment(
  page: Page,
  l1: 'workflow' | 'scheduler' | 'canvas',
): Promise<void> {
  await page.getByTestId(`overlay-l1-${l1}`).click()
  await expect(page.getByTestId(`overlay-l1-${l1}`)).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 })
}

// ── scheduler store 预置（写后重启形态） ─────────────────────────────────────

/**
 * scheduler 任务库分片路径推导（镜像 @zhushanwen/extension-protocol/scheduler-store
 * schedulerStoreFilePath 公式：`<agentDir>/scheduler/<root>/<segments>/<sessionId>.json`；
 * root = path.root 剥非字母数字转 -（空回 'root'），segments = 逐级目录。公式同源性由
 * 包内单测与 scripts 守卫承载，e2e 不 import workspace 包（相对导入纪律）。
 */
export function schedulerStoreFilePathFor(agentDir: string, cwd: string, sessionId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error(`invalid sessionId: ${sessionId}`)
  // realpath：runtime 的 session.create 会解析符号链接（os.tmpdir 的 /var → /private/var），
  // session.list / sessions.get 回读的 cwd 恒为 realpath 形态——scheduler-manager 插件镜像
  // 按回读 cwd 推导分片路径，种子必须落在同一（解析后）路径，否则镜像读到 missing = 空任务集
  const resolved = fs.realpathSync(path.resolve(cwd))
  const parsed = path.parse(resolved)
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)
  const root = parsed.root.replaceAll(/[^a-zA-Z0-9]+/g, '-').replaceAll(/^-+|-+$/g, '').toLowerCase() || 'root'
  return path.join(agentDir, 'scheduler', root, ...segments, `${sessionId}.json`)
}

/** 预置任务工厂（ScheduledTask 快照形态，字段契约 = extension-protocol scheduler types） */
export function makeSchedulerTask(overrides: Partial<Record<string, unknown>> & { id: string; name: string }): Record<string, unknown> {
  const now = Date.now()
  return {
    prompt: 'seeded task prompt',
    kind: 'recurring',
    schedule: { mode: 'interval', intervalMs: 60_000 },
    enabled: true,
    createdAt: now,
    nextRunAt: now + 60_000,
    runCount: 0,
    history: [],
    ...overrides,
  }
}

/** 写 scheduler store 分片（预置后需重启 app 才被扩展镜像读入——写后重启形态） */
export function seedSchedulerStore(
  dataDir: string,
  cwd: string,
  sessionId: string,
  tasks: Array<Record<string, unknown>>,
): string {
  const filePath = schedulerStoreFilePathFor(path.join(dataDir, 'agent'), cwd, sessionId)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify({ schemaVersion: 2, tasks }, null, 2))
  return filePath
}

// ── canvas 播种（WS canvas.mutate 既有通道） ────────────────────────────────

/** canvas.mutate 通道播种一张画布（actor=user create，name 派生自 statement 截断） */
export async function seedCanvas(
  port: number,
  sessionId: string,
  statement: string,
  id: string,
): Promise<string> {
  const reply = await wsRoundTrip(
    port,
    {
      type: 'canvas.mutate',
      id: `canvas-create-${id}`,
      payload: {
        actor: 'user',
        sessionId,
        action: 'create',
        params: { statement, criterias: [`${statement} 判据一`], scopeExclusions: [] },
      },
    },
    `canvas-create-${id}`,
  )
  const payload = reply.payload as { ok?: boolean; canvasId?: string; error?: { code?: string } }
  if (!payload.ok || !payload.canvasId) {
    throw new Error(`canvas.mutate create 失败：${payload.error?.code ?? 'unknown'}`)
  }
  return payload.canvasId
}

/** canvas.mutate 通道动作直通（review-request / converge-check 等带 canvasId 的动作） */
export async function canvasMutate(
  port: number,
  sessionId: string,
  action: string,
  params: Record<string, unknown>,
  id: string,
): Promise<Record<string, unknown>> {
  const reply = await wsRoundTrip(
    port,
    { type: 'canvas.mutate', id: `canvas-${id}`, payload: { actor: 'user', sessionId, action, params } },
    `canvas-${id}`,
  )
  return (reply.payload ?? {}) as Record<string, unknown>
}

/** canvas.list 通道读清单（播种序对账 + canvasId 定位） */
export async function listCanvasIds(port: number, sessionId: string): Promise<string[]> {
  const reply = await wsRoundTrip(
    port,
    { type: 'canvas.list', id: `canvas-list-${sessionId.slice(0, 6)}`, payload: { sessionId } },
    `canvas-list-${sessionId.slice(0, 6)}`,
  )
  const canvases = (reply.payload?.canvases ?? []) as Array<{ canvasId?: string }>
  return canvases.map((c) => c.canvasId ?? '').filter((id) => id !== '')
}

// ── 样式断言（T6 demo-v2.html 基准） ─────────────────────────────────────────

/** getComputedStyle 断言（demo-v2.html 样式值对账） */
export async function expectComputedStyle(locator: Locator, prop: string, expected: string): Promise<void> {
  const actual = await locator.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop)
  expect(actual, `${prop} = ${expected}（demo-v2.html 基准）`).toBe(expected)
}

/**
 * 收尾：停 listen + 关 app + **等 runtime 子进程退出** + 清临时目录
 * （PLAYWRIGHT_DEBUG_KEEP_DATA=1 保留现场）。
 *
 * runtime 退出等待（T4 重启腿根因修复）：darwin 的 app.close 关窗不停 runtime 子进程
 * （window-all-closed 的 darwin 分支保留 runtime 语义），cleanup 返回时 runtime 可能
 * 仍监听 port 文件端口——下一个 launch 与该孤儿竞争（新 runtime 绑定失败退出 / 渲染层
 * 连孤儿），表现为「重启后侧栏清单缺失 / 会话状态串台 / 端口拒连」。此处显式等
 * runtime-instance.json 登记的 pid 退出（10s 宽限），超时不杀（交给下次 launch 的
 * reclaim 身份门禁四重校验兜底，fixture 侧不做无身份校验的盲杀）。
 */
async function waitForRuntimeExit(handle: OverlayAppHandle): Promise<void> {
  try {
    const instanceFile = path.join(handle.dataDir, 'runtime-instance.json')
    const record = JSON.parse(fs.readFileSync(instanceFile, 'utf-8')) as { pid?: number }
    if (!record.pid) return
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        process.kill(record.pid, 0)
        await new Promise((r) => setTimeout(r, 200))
      } catch {
        return
      }
    }
    // 宽限未退（优雅停链卡住）→ SIGKILL 收割：孤儿跨 launch 会占住 port 文件端口并
    // 被下一个 launch 的渲染层连接（会话清单/状态全部串台）。SIGKILL 前 pid 复用窗口
    // 仅 10s，误杀风险可忽略
    try {
      process.kill(record.pid, 'SIGKILL')
    } catch {}
  } catch {
    // instance 文件缺失/损坏 = runtime 未起或已清，无需等待
  }
}

/** 收尾：停 listen + 关 app + 清临时目录（PLAYWRIGHT_DEBUG_KEEP_DATA=1 保留现场） */
export async function cleanupOverlayApp(
  handle: OverlayAppHandle,
  listenCloses: Array<() => void>,
  ...extraDirs: Array<string | null>
): Promise<void> {
  for (const close of listenCloses) close()
  await handle.cleanup()
  await waitForRuntimeExit(handle)
  if (!process.env.PLAYWRIGHT_DEBUG_KEEP_DATA) {
    for (const dir of extraDirs) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  } else {
    console.log('[cleanup] dataDir 保留:', handle.dataDir, extraDirs.filter(Boolean).join(' '))
  }
}

/** 临时目录（os.tmpdir 自建自删红线；spec 内数据目录用） */
export function makeSpecTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
