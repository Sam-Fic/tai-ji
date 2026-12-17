/**
 * overlay 重构真实进程层装配与播种 helper（tests-docs 枝，F19）。
 *
 * 职责（acceptance.md 底部隔离纪律）：真实 app 装配（launchRealApp 临时 dataDir +
 * faux LLM）、scheduler store 预置（写后重启形态）、canvas 播种（WS canvas.mutate
 * 既有通道）、浮层入口 helper（托盘行 / scheduler 快捷卡 / 画布托盘行）。本文件零
 * 产品代码改动，既有 fixtures 只读复用（launch-app-real / skill-reload-real-helpers）。
 */
import { expect, type Page, type Locator } from '@playwright/test'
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

/** launchRealApp 装配（model-keyed faux 队列直通；临时 dataDir 默认自建） */
export async function launchOverlayApp(
  fauxResponses: Record<string, FauxStep[]>,
  opts: { dataDir?: string; tps?: number } = {},
): Promise<OverlayAppHandle> {
  const dataDir = opts.dataDir ?? makeTempDir('taiji-overlay-refactor-')
  const { page, cleanup } = await launchRealApp({
    dataDir,
    faux: {
      responses: fauxResponses,
      tps: opts.tps,
    },
  })
  await expect(page).toHaveTitle(/太极/)
  const port = await waitForRuntime(dataDir, 30_000)
  expect(port).toBeGreaterThan(0)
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
): Promise<{ sessionId: string; projectDir: string }> {
  const projectDir = makeTempDir('taiji-overlay-refactor-proj-')
  const createReply = await wsRoundTrip(
    port,
    { type: 'session.create', id: `overlay-only-${label}`, payload: { cwd: projectDir, label } },
    `overlay-only-${label}`,
  )
  expect(createReply.type).toBe('session.created')
  const session = createReply.payload.session as { id: string }
  return { sessionId: session.id, projectDir }
}

/** 侧栏选中会话并等 composer 可用（tray-entry-real 同款） */
export async function selectSessionInSidebar(page: Page, label: string): Promise<void> {
  const connBanner = page.getByText(/连接中/)
  await connBanner.waitFor({ state: 'hidden', timeout: 45_000 }).catch(() => {})
  const item = page.locator('.session-item').filter({ hasText: label }).first()
  await expect(item).toBeVisible({ timeout: 30_000 })
  await item.click()
  await expect(page.getByTestId('composer-box')).toBeVisible({ timeout: 30_000 })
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
  const anchor = page.getByTestId('scheduler-quick-anchor')
  await expect(anchor).toBeVisible({ timeout: 15_000 })
  await anchor.hover()
  const panel = page.getByTestId('scheduler-quick-panel')
  await expect(panel).toBeVisible({ timeout: 10_000 })
  await panel.getByTestId('scheduler-quick-open-overlay').click()
  const overlay = page.getByTestId('overlay-root')
  await expect(overlay).toBeVisible({ timeout: 15_000 })
  return overlay
}

/** 入口③：托盘画布面板行点击 → openCanvasTab（画布归属会话上下文） */
export async function openCanvasViaTrayRow(page: Page): Promise<Locator> {
  const panel = page.locator('[data-testid="tray-panel"][data-panel-key="builtin:canvas"]')
  const row = page.getByTestId('tray-canvas-row').first()
  await expect(row).toBeVisible({ timeout: 15_000 })
  await row.click()
  const overlay = page.getByTestId('overlay-root')
  await expect(overlay).toBeVisible({ timeout: 15_000 })
  void panel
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
  const resolved = path.resolve(cwd)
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

/** 收尾：停 listen + 关 app + 清临时目录（PLAYWRIGHT_DEBUG_KEEP_DATA=1 保留现场） */
export async function cleanupOverlayApp(
  handle: OverlayAppHandle,
  listenCloses: Array<() => void>,
  ...extraDirs: Array<string | null>
): Promise<void> {
  for (const close of listenCloses) close()
  await handle.cleanup()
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
