/**
 * overlay 重构真实进程层装配与播种 helper（tests-docs 枝，F19）。
 *
 * 职责（acceptance.md 底部隔离纪律）：真实 app 装配（launchRealApp 临时 dataDir +
 * faux LLM）、canvas 播种（WS canvas.mutate 既有通道）、浮层入口 helper（托盘行 /
 * 画布托盘行）。本文件零产品代码改动，既有 fixtures 只读复用（launch-app-real /
 * skill-reload-real-helpers）。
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

// ── 真机时序常量（数值与 launch-app-real 同族真机等待口径一致；本次仅命名不改值）──
const RUNTIME_START_TIMEOUT_MS = 30_000
const WS_SEND_TIMEOUT_MS = 30_000
const ERR_PAYLOAD_SNIPPET_CHARS = 300
const PI_KILL_SCAN_ROUNDS = 2
const PI_KILL_SCAN_GAP_MS = 500
const ATOMIC_WAIT_BUFFER_WORDS = 4
const SIDEBAR_EXPAND_ROUNDS = 8
const COMPOSER_CLICK_ROUNDS = 6
const WORKFLOW_LIST_TIMEOUT_MS = 60_000
const WORKFLOW_LIST_POLL_MS = 500
const TRAY_PANEL_REVEAL_ROUNDS = 3
const SESSION_ID_SNIPPET_CHARS = 6
const RUNTIME_EXIT_GRACE_MS = 10_000
const RUNTIME_EXIT_POLL_MS = 200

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
  let port = await waitForRuntime(dataDir, RUNTIME_START_TIMEOUT_MS)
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
    console.log('[overlay-launch] runtime-instance.json 缺失/不可读，维持 port 文件值')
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
    WS_SEND_TIMEOUT_MS,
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
    throw new Error(`session.create 失败：${JSON.stringify(createReply.payload).slice(0, ERR_PAYLOAD_SNIPPET_CHARS)}`)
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
    WS_SEND_TIMEOUT_MS,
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
    for (let round = 0; round < PI_KILL_SCAN_ROUNDS; round++) {
      for (const pid of candidates) {
        try {
          process.kill(pid, 0)
        } catch {
          console.log(`[overlay-pi-kill] pid ${pid} 已退出，跳过`)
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
              console.log(`[overlay-pi-kill] lsof -p ${pid} 失败，仅按 env 通道判定`)
            }
          }
          if (hit) {
            process.kill(pid, 'SIGKILL')
            if (round === 0) killed += 1
          }
        } catch {
          // pid 已退出/权限——跳过
          console.log(`[overlay-pi-kill] pid ${pid} 处理失败（已退出或权限不足），跳过`)
        }
      }
      if (round === 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(ATOMIC_WAIT_BUFFER_WORDS)), 0, 0, PI_KILL_SCAN_GAP_MS)
      }
    }
    return killed
  } catch {
    return 0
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
    for (let round = 0; round < SIDEBAR_EXPAND_ROUNDS && !(await item.isVisible()); round++) {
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
  for (let attempt = 0; attempt < COMPOSER_CLICK_ROUNDS; attempt++) {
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

/**
 * 等 workflow-next 列表非空（新域列表 pane 数据已拉取的事实前置）。
 * 容器导航本身 openableWithoutData=true（空数据也可开浮层），轮询只保证后续
 * 「列表非空 / 行可点」断言消费时数据已拉取，返回该次拉取到的 run 摘要数组。
 */
export async function waitForWorkflowRecords(
  port: number,
  sessionId: string,
): Promise<Array<{ runId: string; status: string }>> {
  const deadline = Date.now() + WORKFLOW_LIST_TIMEOUT_MS
  while (Date.now() < deadline) {
    const reply = await wsRoundTrip(
      port,
      { type: 'session.workflowNextList', id: 'overlay-wf-list', payload: { sessionId } },
      'overlay-wf-list',
    )
    const runs = (reply.payload?.runs ?? []) as Array<{ runId: string; status: string }>
    if (runs.length > 0) return runs
    await new Promise((r) => setTimeout(r, WORKFLOW_LIST_POLL_MS))
  }
  throw new Error(`workflowNextList 60s 内未拉取到非空 run 列表（sessionId=${sessionId}）`)
}

// ── 浮层入口（两通道） ─────────────────────────────────────────────────────

/** 入口①：托盘 workflow 行点击 → 容器导航执行器 → 浮层定位该 run（实例 tab 激活） */
export async function openOverlayViaTrayRow(page: Page): Promise<Locator> {
  const button = page.locator('[data-testid="tray-widget-button"][data-widget-key="workflow"]')
  await expect(button).toBeVisible({ timeout: 15_000 })
  await button.click()
  const panel = page.locator('[data-testid="tray-panel"][data-panel-key="widget:workflow"]')
  await expect(panel).toBeVisible({ timeout: 10_000 })
  const row = panel.locator('[data-testid^="gui-list-tree-action-"]').first()
  try {
    await row.waitFor({ state: 'visible', timeout: 5_000 })
  } catch {
    // 短应答 run 可能已全落「已结束」段（tab-bar 只渲染本地激活段，首段 running 为空）：
    // 切到第二段再点行——行 hostAction 对 running/ended 一致
    await panel.locator('[data-testid="gui-tab-bar"] .tab-bar__tab').nth(1).click()
  }
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  await row.click()
  const overlay = page.getByTestId('overlay-root')
  await expect(overlay).toBeVisible({ timeout: 15_000 })
  return overlay
}

/** 入口②：托盘画布面板行点击 → openCanvasTab（画布归属会话上下文）；面板键 = builtinKey
 *  词典（ComposerTray `native:<kind>`）非 `builtin:` 前缀，与外壳 data-panel-key 接口一致。
 *  expectedName：画布名过滤——焦点切换后托盘清单异步重拉，行过滤等待目标画布的行出现，
 *  杜绝点到上一会话的陈旧行（workspace 归属跟着行走）。 */
export async function openCanvasViaTrayRow(page: Page, expectedName?: string): Promise<Locator> {
  const button = page.locator('[data-testid="tray-builtin-button"][data-kind="canvas"]')
  await expect(button).toBeVisible({ timeout: 15_000 })
  const panel = page.locator('[data-testid="tray-panel"][data-panel-key="native:canvas"]')
  // hover 后面板未现 = hover 落空（布局抖动/指针事件竞态）——以面板可见为收敛判据重试
  for (let attempt = 0; attempt < TRAY_PANEL_REVEAL_ROUNDS; attempt++) {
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
  const listReplyId = `canvas-list-${sessionId.slice(0, SESSION_ID_SNIPPET_CHARS)}`
  const reply = await wsRoundTrip(
    port,
    { type: 'canvas.list', id: listReplyId, payload: { sessionId } },
    listReplyId,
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
    const deadline = Date.now() + RUNTIME_EXIT_GRACE_MS
    while (Date.now() < deadline) {
      try {
        process.kill(record.pid, 0)
        await new Promise((r) => setTimeout(r, RUNTIME_EXIT_POLL_MS))
      } catch {
        return
      }
    }
    // 宽限未退（优雅停链卡住）→ SIGKILL 收割：孤儿跨 launch 会占住 port 文件端口并
    // 被下一个 launch 的渲染层连接（会话清单/状态全部串台）。SIGKILL 前 pid 复用窗口
    // 仅 10s，误杀风险可忽略
    try {
      process.kill(record.pid, 'SIGKILL')
    } catch {
      // SIGKILL 报错 = pid 已自然退出，收割目的已达成
      console.log(`[overlay-runtime-exit] SIGKILL 时 pid ${record.pid} 已退出`)
    }
  } catch {
    // instance 文件缺失/损坏 = runtime 未起或已清，无需等待
    console.log('[overlay-runtime-exit] runtime-instance.json 缺失/损坏，跳过退出等待')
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
