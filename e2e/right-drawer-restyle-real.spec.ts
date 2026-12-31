/**
 * right-drawer-restyle · 真机验收（drawer-restyle T1–T6 / E2E-DRAWER-01）
 *
 * 真实 Electron（real renderer bundle）+ 真实 runtime + 真实 pi 子进程 + faux LLM 演员。
 * 每用例独立临时 dataDir / 临时 git 仓库 / 临时 cwd（全部落 os.tmpdir()，finally 清理），
 * 不写仓库工作区、不依赖用户真实配置。串行执行（playwright workers=1 + describe.serial），
 * 共用资源键 drawer-real-app（见 docs/testing/e2e-map.json E2E-DRAWER-01）。
 *
 * 驱动原则（docs/TEST-STRATEGY.md 异步等待写法）：
 * - DOM/状态断言全部 Playwright 条件断言（expect / expect.poll），不写裸 sleep 盲等；
 * - 协议数据（事件/子代理/后台任务/计划状态）经真实 WS RPC 构造/核对；
 * - 文件/仓库状态用真实 git 命令与真实磁盘文件构造；
 * - 外观断言对照 source/spec.md 指定章节与 source/index.html 选择器/值：几何走
 *   getBoundingClientRect / getComputedStyle，颜色走 computed color/backgroundColor
 *   （style.css token 实值），结构/状态/ARIA/文案走 DOM。
 */
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { launchRealApp, waitForRuntime, wsRoundTrip, openListenWs, type WsFrame } from './fixtures/launch-app-real'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test.describe.configure({ mode: 'serial' })

// 通过后在 stdout 打印 DRAWER_T#_OK（软断言失败 / 硬失败均不打印；acceptance contains 标记）
test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== 'passed') return
  const match = /^(T[1-7])\b/.exec(testInfo.title)
  if (match) console.log(`DRAWER_${match[1]}_OK`)
})

// ── 颜色常量（style.css 实值 → computedStyle rgb） ─────────────────────────────

const C = {
  surfaceHover: 'rgb(45, 45, 49)', // --surface-hover #2d2d31
  neutralFg: 'rgb(230, 230, 230)', // --neutral-fg #e6e6e6
  neutralFg2: 'rgb(210, 210, 210)', // --neutral-fg-2 #d2d2d2
  neutralMid: 'rgb(148, 148, 148)', // --neutral-mid #949494
  neutralDim: 'rgb(110, 110, 110)', // --neutral-dim #6e6e6e
  accent: 'rgb(127, 184, 156)', // --accent #7fb89c
  warn: 'rgb(183, 156, 84)', // --warn #b79c54
  danger: 'rgb(191, 107, 107)', // --danger #bf6b6b
  success: 'rgb(120, 168, 126)', // --success #78a87e
  info: 'rgb(109, 153, 165)', // --info #6d99a5
  bgStage: 'rgb(17, 17, 20)', // --bg-stage #111114
  reasoning: 'rgb(142, 133, 171)', // --reasoning #8e85ab
} as const

// ── 共享 helper ───────────────────────────────────────────────────────────────

/**
 * 剥除宿主 env 污染：本验收跑在 subagent 环境里（PI_SUBAGENT_SELF_SUBAGENT_ID 等）。
 * 继承进 Electron/pi 会让 subagent-workflow 扩展误判为被派发子进程（不装工具/命令），
 * 并把宿主真实数据目录透传进被测实例。launchRealApp 自设 TAIJI_AGENT_DATA_DIR /
 * TAIJI_E2E，其余 PI_* / TAIJI_* 先剥除。
 */
function stripHostEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(PI_|TAIJI_)/.test(key)) delete process.env[key]
  }
}


function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rmrf(dir: string | undefined): void {
  if (!dir) return
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}

interface LaunchedDrawerApp { // oe-exempt:20261217:framework:e2e 用例装配返回形状（单 spec 消费契约）
  app: ElectronApplication
  page: Page
  dataDir: string
  port: number
  cleanup: () => Promise<void>
}

async function launchDrawerApp(
  responses: unknown[] | Record<string, unknown[]>,
  opts: { seedDataDir?: (dataDir: string) => void; dataDir?: string; tps?: number } = {},
): Promise<LaunchedDrawerApp> {
  stripHostEnv()
  const dataDir = opts.dataDir ?? makeTempDir('taiji-drawer-data-')
  fs.mkdirSync(path.join(dataDir, 'agent'), { recursive: true })
  // 关掉 auto-rename 的首次启动默认开启（runtime 见 auto-rename-initialized 缺失会创建
  // auto-rename-enabled flag → 首个 turn 结束触发额外 LLM 标题调用，吃掉 faux 队列步骤）
  fs.writeFileSync(path.join(dataDir, 'agent', 'auto-rename-initialized'), '')
  opts.seedDataDir?.(dataDir)
  const launched = await launchRealApp({
    dataDir,
    faux: { responses: responses as never, tps: opts.tps },
  })
  const cleanup = async (): Promise<void> => {
    try {
      await launched.cleanup()
    } finally {
      rmrf(dataDir)
    }
  }
  const port = await waitForRuntime(dataDir, 30_000)
  return { app: launched.app, page: launched.page, dataDir, port, cleanup }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

function initGitRepo(files: Record<string, string>): string {
  const dir = makeTempDir('taiji-drawer-repo-')
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.email', 'drawer-e2e@example.com'])
  git(dir, ['config', 'user.name', 'Drawer E2E'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  for (const [name, content] of Object.entries(files)) {
    const abs = path.join(dir, name)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

/**
 * runtime WS 就绪探测：runtime.port 文件可能早于 WS listener 可连接窗口，
 * session.create 连接被拒（ECONNREFUSED）时重试同一创建请求直到 runtime 起听。
 */
async function createSession(port: number, cwd: string, label: string): Promise<{ sessionId: string; sessionFile: string }> {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const reply = await wsRoundTrip(port, {
        type: 'session.create',
        id: `create-${label}`,
        payload: { cwd, label },
      }, `create-${label}`)
      if (reply.type !== 'session.created') {
        throw new Error(`session.create 失败：${JSON.stringify(reply).slice(0, 400)}`)
      }
      const session = reply.payload?.session as { id: string; sessionFile: string }
      return { sessionId: session.id, sessionFile: session.sessionFile }
    } catch (e) {
      if (attempt < 39 && /ECONNREFUSED|socket hang up|timeout/i.test(String(e))) {
        await new Promise((r) => setTimeout(r, 250))
        continue
      }
      throw e
    }
  }
  throw new Error('createSession: unreachable')
}

async function activateSession(page: Page, sid: string, label: string): Promise<void> {
  const item = page.locator(`[data-session-id="${sid}"]`).first()
  if (!(await item.isVisible().catch(() => false))) {
    const anchor = page.getByTestId('default-project-anchor')
    if ((await anchor.count()) > 0) await anchor.click()
  }
  await expect(page.locator(`[data-session-id="${sid}"]`).first()).toBeVisible({ timeout: 10_000 })
  await page.locator(`[data-session-id="${sid}"]`).first().click()
  await expect(page.getByTestId('panel-session-label')).toContainText(label, { timeout: 15_000 })
  await expect(page.getByTestId('composer-box')).toBeVisible({ timeout: 15_000 })
}

async function drawerIsOpen(page: Page): Promise<boolean> {
  return page.getByTestId('drawer-panel').isVisible().catch(() => false)
}

async function ensureDrawerOpen(page: Page): Promise<void> {
  if (!(await drawerIsOpen(page))) {
    await page.getByTestId('drawer-toggle').click()
  }
  await expect(page.getByTestId('drawer-panel')).toBeVisible({ timeout: 10_000 })
}

async function ensureDrawerClosed(page: Page): Promise<void> {
  if (await drawerIsOpen(page)) {
    await page.getByTestId('drawer-close').click()
  }
  await expect(page.getByTestId('drawer-panel')).toHaveCount(0, { timeout: 10_000 })
}

async function selectDrawerTab(page: Page, key: string): Promise<void> {
  await ensureDrawerOpen(page)
  const tab = page.getByTestId(`drawer-tab-${key}`)
  if ((await tab.getAttribute('aria-selected')) !== 'true') {
    await tab.click()
  }
  await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
}

async function waitForCondition<T>(probe: () => T | undefined | null | false, timeoutMs = 30_000, intervalMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`waitForCondition timeout after ${timeoutMs}ms`)
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

async function sendMessage(port: number, sid: string, events: WsFrame[], content: string, id: string): Promise<void> {
  const baseline = events.filter((e) => e.type === 'message.complete').length
  const reply = await wsRoundTrip(port, { type: 'message.send', id, payload: { sessionId: sid, content } }, id, 30_000)
  expect(reply.type, `message.send(${id}) 应被接受：${JSON.stringify(reply).slice(0, 300)}`).not.toBe('error')
  await waitForCondition(() => events.filter((e) => e.type === 'message.complete').length > baseline, 45_000)
}

async function readClipboard(app: ElectronApplication): Promise<string> {
  return app.evaluate(({ clipboard }) => clipboard.readText())
}

/** 等待剪贴板写入收敛（navigator.clipboard.writeText 异步） */
async function expectClipboard(app: ElectronApplication, expected: string | RegExp): Promise<void> {
  await expect.poll(() => readClipboard(app), { timeout: 5_000 }).toEqual(expected as never)
}

async function expectClipboardContains(app: ElectronApplication, needle: string): Promise<void> {
  await expect.poll(() => readClipboard(app), { timeout: 5_000 }).toContain(needle)
}

/** 把被测窗口带到前台（navigator.clipboard.writeText 要求 document 获得焦点；e2e 以
 *  showInactive 启动） */
async function focusAppWindow(app: ElectronApplication, page: Page): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win?.show()
    win?.focus()
  })
  await page.bringToFront()
}

/** 在 page 内触发真实 selection + mouseup（划选评论/选区引用气泡消费点） */
async function selectTextIn(page: Page, rootTestId: string, needle: string): Promise<boolean> {
  return page.evaluate(({ rootTestId: rootId, needle: text }) => {
    const root = document.querySelector(`[data-testid="${rootId}"]`)
    if (!root) return false
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      const content = node.textContent ?? ''
      const idx = content.indexOf(text)
      if (idx < 0) continue
      const range = document.createRange()
      range.setStart(node, idx)
      range.setEnd(node, idx + text.length)
      const selection = window.getSelection()
      if (!selection) return false
      selection.removeAllRanges()
      selection.addRange(range)
      root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return true
    }
    return false
  }, { rootTestId, needle })
}

async function getComputed(page: Page, testId: string, prop: string, index = 0): Promise<string> {
  return page.getByTestId(testId).nth(index).evaluate((el, p) => getComputedStyle(el).getPropertyValue(p as string), prop)
}

async function getRect(page: Page, testId: string, index = 0): Promise<{ x: number; y: number; width: number; height: number; top: number; bottom: number; left: number; right: number }> {
  return page.getByTestId(testId).nth(index).evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right }
  })
}

/** 抽屉一级 tab 列表（key / 文案 / aria / tabindex） */
async function readL1Tabs(page: Page): Promise<Array<{ key: string; label: string; selected: string | null; controls: string | null; tabindex: string | null }>> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="drawer-panel"] [role="tablist"]')
    if (!root) return []
    return Array.from(root.querySelectorAll('[role="tab"]')).map((el) => ({
      key: (el.getAttribute('data-testid') ?? '').replace('drawer-tab-', ''),
      label: (el as HTMLElement).innerText.trim(),
      selected: el.getAttribute('aria-selected'),
      controls: el.getAttribute('aria-controls'),
      tabindex: el.getAttribute('tabindex'),
    }))
  })
}

/** 在 composer 里用 slash 浮层选一个 skill（插入 skill chip 段），发送后返回触发的用户气泡 skill chip */
async function insertSkillAndSend(page: Page, skillName: string): Promise<void> {
  const input = page.locator('[data-testid="composer-box"] [contenteditable="true"]').first()
  await input.click()
  await page.keyboard.type('/')
  const item = page.locator('.pop-item', { hasText: skillName }).first()
  await expect(item).toBeVisible({ timeout: 10_000 })
  await item.click()
  await expect(input).toContainText(skillName, { timeout: 5_000 })
  await page.keyboard.press('Enter')
}

/** 展开指定 turn 的 mt 行并打开其过程聚合块（返回聚合块里成员行数）。 */
async function expandTurnAggregate(page: Page, turnId: string): Promise<void> {
  const turn = page.getByTestId(`turn-${turnId}`)
  const meta = turn.locator('[data-testid^="turn-meta-"]').first()
  await meta.click()
  const scopedRows = turn.getByTestId('agg-summary-row')
  const aggRows = (await scopedRows.count()) > 0 ? scopedRows : page.getByTestId('agg-summary-row')
  const ok = await aggRows.first().isVisible({ timeout: 1500 }).catch(() => false)
  if (!ok) {
    const metaCount = await page.locator('[data-testid^="turn-meta-"]').count()
    const metas = await page.locator('[data-testid^="turn-meta-"]').evaluateAll((els) => els.map((e) => ({ id: e.getAttribute('data-testid'), text: (e as HTMLElement).innerText.slice(0, 60) })))
    const turnIds = await page.locator('[data-testid^="turn-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))
    throw new Error(`expandTurnAggregate(${turnId}) 后未出现 agg-summary-row（metaCount=${metaCount}, turnIds=${turnIds.join(',')}, metas=${JSON.stringify(metas)}）`)
  }
  const count = await aggRows.count()
  for (let i = 0; i < count; i++) {
    const row = aggRows.nth(i)
    const text = await row.innerText()
    if (text.includes('步')) {
      await row.click()
      const expanded = (await scopedRows.count()) > 0 ? turn.getByTestId('agg-expanded').first() : page.getByTestId('agg-expanded').last()
      await expect(expanded).toBeVisible({ timeout: 5_000 })
      return
    }
  }
  throw new Error(`turn ${turnId}: 未找到过程聚合块摘要行（agg-summary-row 文本不含「步」）`)
}

type DrawerListen = { ws: { close: () => void }; events: WsFrame[] }

/** 清理会话内仍在运行的后台任务（避免测试遗留 sleep 进程）。best-effort：单条失败不阻断收尾。 */
async function killRunningBackgroundTasks(port: number, sessionId: string, label: string): Promise<void> {
  if (!sessionId) return
  try {
    const reply = await wsRoundTrip(port, { type: 'backgroundTask.list', id: `${label}-cleanup`, payload: { sessionId } }, `${label}-cleanup`, 5_000)
    const tasks = (reply.payload?.tasks as Array<Record<string, unknown>> | undefined) ?? []
    for (const t of tasks) {
      if (t.state === 'running') {
        const killId = `${label}-kill-${String(t.taskId)}`
        await wsRoundTrip(port, { type: 'backgroundTask.kill', id: killId, payload: { sessionId, taskId: String(t.taskId) } }, killId, 5_000).catch(() => undefined)
      }
    }
  } catch {
    // best-effort cleanup
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// T1 — 一级 tab 契约（8 tab / 形态 / 分割线 / ARIA 键盘 / 未读 / 弹层收起 / token）
// ══════════════════════════════════════════════════════════════════════════════

test('T1 一级 tab 8 项顺序、形态几何、分割线对齐、ARIA/键盘、未读徽标、切 tab 收起模型弹层与 token', async () => {
  test.setTimeout(150_000)
  const repo = initGitRepo({ 'a.txt': 'line1\n', 'b.txt': 'line1\n' })
  fs.writeFileSync(path.join(repo, 'a.txt'), 'line1 changed\n')
  const { page, port, cleanup } = await launchDrawerApp([{ text: 'faux-ack-1' }, { text: 'faux-ack-2' }], {
    seedDataDir: (dataDir) => {
      const skillDir = path.join(dataDir, 'agent', 'skills', 'demo-skill')
      fs.mkdirSync(skillDir, { recursive: true })
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
        '---',
        'name: demo-skill',
        'description: Drawer acceptance skill doc',
        '---',
        '',
        '# demo-skill 正文',
        '',
        '技能正文内容。',
        '',
      ].join('\n'))
    },
  })
  let listen: { ws: { close: () => void }; events: WsFrame[] } | undefined
  try {
    await expect(page).toHaveTitle(/太极/)
    const { sessionId } = await createSession(port, repo, 'drawer-t1')
    await activateSession(page, sessionId, 'drawer-t1')
    await ensureDrawerOpen(page)

    // ── ① G1 一级 tab 8 项（顺序/文案/无 doc/detail）──
    const tabs = await readL1Tabs(page)
    expect(tabs.map((t) => t.key), '一级 tab 顺序应为 git、files、subagent、bashTask、plan、btw、trace、toolCall').toEqual([
      'git', 'files', 'subagent', 'bashTask', 'plan', 'btw', 'trace', 'toolCall',
    ])
    expect(tabs.map((t) => t.label)).toEqual(['Git', '文件', '子代理', '后台命令', '计划产物', '旁路提问', 'Trace', '工具调用'])
    expect(tabs.some((t) => t.key === 'doc' || t.key === 'detail')).toBe(false)
    await expect(page.getByTestId('drawer-tab-doc')).toHaveCount(0)
    await expect(page.getByTestId('drawer-tab-detail')).toHaveCount(0)
    // 默认激活 Git + tabpanel ARIA
    expect(tabs[0].selected).toBe('true')
    expect(tabs[0].tabindex).toBe('0')
    expect(tabs.slice(1).every((t) => t.tabindex === '-1'), 'roving tabindex：仅选中项 0，其余 -1').toBe(true)
    await expect(page.getByTestId('drawer-tab-git')).toHaveAttribute('aria-selected', 'true')
    const panel = page.locator('[data-testid="drawer-panel"] [role="tabpanel"]')
    await expect(panel).toHaveCount(1)
    await expect(panel).toHaveAttribute('id', 'drawer-tabpanel-git')
    await expect(panel).toHaveAttribute('aria-label', 'Git')
    expect(tabs[0].controls).toBe('drawer-tabpanel-git')

    // ── ② G2 形态（方案 C：32px / 13px / 8px / surface-hover + border-border / 600 /
    //     neutral-mid / icon 16 1.75；旧 36px + surface-2 随 L1 统一退役）──
    const gitTab = page.getByTestId('drawer-tab-git')
    const activeTabStyle = await gitTab.evaluate((el) => {
      const cs = getComputedStyle(el)
      const svg = el.querySelector('svg')
      const iconRect = svg?.getBoundingClientRect()
      return {
        height: el.getBoundingClientRect().height,
        fontSize: cs.fontSize,
        borderRadius: cs.borderRadius,
        backgroundColor: cs.backgroundColor,
        fontWeight: cs.fontWeight,
        iconWidth: iconRect?.width,
        iconHeight: iconRect?.height,
        iconStroke: svg?.getAttribute('stroke-width'),
      }
    })
    expect.soft(activeTabStyle.height, '一级 tab 页签高 32px（方案 C L1 统一）').toBeCloseTo(32, 1)
    expect(activeTabStyle.fontSize).toBe('13px')
    expect(activeTabStyle.borderRadius).toBe('8px')
    expect(activeTabStyle.backgroundColor, '选中底色 --surface-hover（§5.3.1 tab 型基准）').toBe(C.surfaceHover)
    expect(activeTabStyle.fontWeight).toBe('600')
    expect.soft(activeTabStyle.iconWidth, '图标 16px').toBeCloseTo(16, 1)
    expect.soft(activeTabStyle.iconHeight, '图标 16px').toBeCloseTo(16, 1)
    expect(activeTabStyle.iconStroke).toBe('1.75')

    const filesTabStyle = await page.getByTestId('drawer-tab-files').evaluate((el) => {
      const cs = getComputedStyle(el)
      return { color: cs.color, fontWeight: cs.fontWeight }
    })
    expect(filesTabStyle.color, '未选 tab 字色 --neutral-mid').toBe(C.neutralMid)
    expect(filesTabStyle.fontWeight).toBe('400')

    // 关闭钮 28×28 且为 tablist 兄弟（不在任何 tab 内）
    const closeRel = await page.getByTestId('drawer-close').evaluate((el) => {
      const r = el.getBoundingClientRect()
      return {
        w: r.width,
        h: r.height,
        insideTablist: !!el.closest('[role="tablist"]'),
        insideTab: !!el.closest('[role="tab"]'),
        siblingOfTablist: el.parentElement?.querySelector(':scope > [role="tablist"]') !== null,
      }
    })
    expect.soft(closeRel.w, '关闭钮 28×28').toBeCloseTo(28, 1)
    expect.soft(closeRel.h, '关闭钮 28×28').toBeCloseTo(28, 1)
    expect(closeRel.insideTablist).toBe(false)
    expect(closeRel.insideTab).toBe(false)
    expect(closeRel.siblingOfTablist).toBe(true)

    // ── ③ L1 栏自身几何（方案 C：栏高 44px = --panel-head-h；旧「与 PanelHeader 40px
    //     卡头底线对齐 ≤1px」契约随 L1 升高退役——L1 独立成行，DESIGN §6.3 同步）──
    const barGeometry = await page.evaluate(() => {
      const tablist = document.querySelector('[data-testid="drawer-panel"] [role="tablist"]')
      const bar = tablist?.parentElement
      return {
        barHeight: bar ? bar.getBoundingClientRect().height : null,
        barBorderBottom: bar ? getComputedStyle(bar).borderBottomWidth : null,
      }
    })
    expect(barGeometry.barHeight, 'L1 栏高 44px（方案 C L1 统一）').toBeCloseTo(44, 1)
    expect(barGeometry.barBorderBottom, 'L1 栏底 hairline').toBe('1px')

    // ── ④ G5 token 值 computedStyle ──
    const tokens = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement)
      const pick = (name: string): string => cs.getPropertyValue(name).trim()
      return {
        panelPad: pick('--panel-pad'),
        panelHeadH: pick('--panel-head-h'),
        itabStripH: pick('--itab-strip-h'),
        itabH: pick('--itab-h'),
        ctlHSm: pick('--ctl-h-sm'),
        contentMaxW: pick('--content-max-w'),
      }
    })
    expect(tokens).toEqual({
      panelPad: '16px',
      panelHeadH: '44px',
      itabStripH: '44px',
      itabH: '30px',
      ctlHSm: '28px',
      contentMaxW: 'min(720px, 100%)',
    })

    // ── ⑤ ARIA/键盘：ArrowRight/Left 循环、Home/End、Enter/Space（移动即激活）──
    const expectedOrder = ['git', 'files', 'subagent', 'bashTask', 'plan', 'btw', 'trace', 'toolCall']
    await gitTab.focus()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('tabindex', '0')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('drawer-tab-files')
    await page.keyboard.press('Home')
    await expect(page.getByTestId(`drawer-tab-${expectedOrder[0]}`)).toHaveAttribute('aria-selected', 'true')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe(`drawer-tab-${expectedOrder[0]}`)
    await page.keyboard.press('End')
    await expect(page.getByTestId(`drawer-tab-${expectedOrder[expectedOrder.length - 1]}`)).toHaveAttribute('aria-selected', 'true')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe(`drawer-tab-${expectedOrder[expectedOrder.length - 1]}`)
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId(`drawer-tab-${expectedOrder[0]}`)).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId(`drawer-tab-${expectedOrder[expectedOrder.length - 1]}`)).toHaveAttribute('aria-selected', 'true')
    // 切回 Git（后续未读/弹层断言在 Git tab 上做）
    await page.getByTestId('drawer-tab-git').click()
    await expect(page.getByTestId('drawer-tab-git')).toHaveAttribute('aria-selected', 'true')

    // ── ⑥ F7 未读徽标保留：抽屉打开期间新消息 → badge 增长，切 tab 仍可见 ──
    listen = await openListenWs(port, sessionId)
    await sendMessage(port, sessionId, listen.events, 'ping-for-unread', 't1-ping')
    const badge = page.getByTestId('drawer-unread-badge')
    await expect(badge).toBeVisible({ timeout: 10_000 })
    await expect(badge).toContainText(/\d/)
    await page.getByTestId('drawer-tab-files').click()
    await expect(badge).toBeVisible()
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true')

    // ── ⑦ F7 切 tab 收起已打开的模型弹层 ──
    // 抽屉默认 50% 宽度下主窗口 composer 进入聚合态（fit=3）：模型触发器 = 单图标聚合按钮，
    // 点开聚合弹层（真实 ModelPickerPanel），再切一级 tab → 弹层收起。
    const aggregateTrigger = page.getByTestId('composer-model-thinking-aggregate')
    if ((await aggregateTrigger.count()) > 0) {
      await aggregateTrigger.click()
    } else {
      await page.getByTitle('切换模型').first().click()
    }
    await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
    await page.getByTestId('drawer-tab-git').click()
    await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })

    // ── ⑧ 旧入口回落 files：① Git 行（旧 detail 入口）→ files 面板 + 文件差异 ──
    await expect(page.getByTestId('git-file-row')).toHaveCount(1, { timeout: 15_000 })
    await page.getByTestId('git-file-row').first().click()
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('detail-tab')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('detail-tab')).toContainText('a.txt')
    await expect(page.getByTestId('detail-pane-content')).toBeVisible()
    await expect(page.getByTestId('drawer-tab-detail')).toHaveCount(0)

    // ② slash chip 的 doc（旧 doc 入口）→ files 面板 doc 条目
    await insertSkillAndSend(page, 'demo-skill')
    const skillChip = page.locator('[title="查看命令文档"]').first()
    await expect(skillChip).toBeVisible({ timeout: 15_000 })
    await skillChip.click()
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('doc-tab')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('command-doc-panel')).toBeVisible()
    await expect(page.getByTestId('drawer-tab-doc')).toHaveCount(0)

    // ── ⑨ 旧 activeTab 值 'doc' / 'detail' 的归一化回落（core 单点 effectiveDrawerTab /
    // openDrawerTab 归一）。真实 app 不持久化 activeTab 且无外部写入入口——由旧入口实测
    // （上两步）+ B1 静态探针兜底；这里对可见结果做正反两向核对：doc/detail 不在一级栏、
    // files 激活并渲染内容。
    expect((await readL1Tabs(page)).some((t) => t.key === 'doc' || t.key === 'detail')).toBe(false)
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true')

  } finally {
    listen?.ws.close()
    await cleanup()
    rmrf(repo)
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// T2 — Git 面板：文件卡六态/四态 pill/冲突态/提交区/只读分支列表
// ══════════════════════════════════════════════════════════════════════════════

test('T2 Git 六态字母三色、四态 pill、冲突态与解除后提交、整批暂存/提交 toast/空态、分支只读列表', async () => {
  test.setTimeout(180_000)
  const repo = initGitRepo({
    'conflict.txt': 'base\n',
    'keep.txt': 'line1\nline2\n',
    'del.txt': 'to delete\n',
    'ren.txt': 'rename me\n',
  })
  // 冲突前置：side 与 main 各自改 conflict.txt
  git(repo, ['branch', 'side'])
  git(repo, ['checkout', 'side'])
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'side\n')
  git(repo, ['commit', '-am', 'side change'])
  git(repo, ['checkout', 'main'])
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'main\n')
  git(repo, ['commit', '-am', 'main change'])

  const { page, port, cleanup } = await launchDrawerApp([{ text: 'unused' }])
  try {
    await expect(page).toHaveTitle(/太极/)
    const { sessionId } = await createSession(port, repo, 'drawer-t2')
    await activateSession(page, sessionId, 'drawer-t2')
    await ensureDrawerOpen(page)
    await expect(page.getByTestId('git-panel')).toBeVisible({ timeout: 20_000 })

    const gitPanel = page.getByTestId('git-panel')
    const refreshBtn = gitPanel.getByTitle('刷新')
    const commitInput = page.getByTestId('git-commit-input')
    const stageBtn = gitPanel.getByTitle('暂存全部改动')
    const unstageBtn = gitPanel.getByTitle('取消全部暂存')
    const commitBtn = gitPanel.locator('button').filter({ hasText: /^提交$/ })
    const statePill = page.getByTestId('git-state-pill')

    // ── 初始干净态：clean 中性 pill、空态文案、三键禁用 ──
    await expect(statePill).toHaveAttribute('data-state', 'clean', { timeout: 15_000 })
    await expect(statePill).toHaveText('干净')
    expect(await statePill.getAttribute('class')).toContain('bg-surface-hover')
    expect(await statePill.getAttribute('class')).toContain('text-neutral-mid')
    await expect(page.getByTestId('git-empty')).toContainText('工作区干净，新的修改会出现在这里')
    await expect(stageBtn).toBeDisabled()
    await expect(unstageBtn).toBeDisabled()
    await expect(commitBtn).toBeDisabled()

    // ── 分支只读列表：当前分支 chip「当前」+ 其余分支只读行，无 worktree/切换痕迹 ──
    const branchList = page.getByTestId('git-branch-list')
    await expect(branchList).toBeVisible()
    await expect(branchList).toContainText('main')
    await expect(branchList).toContainText('side')
    expect(await branchList.getByTestId('git-branch-row').count()).toBe(2)
    expect(await branchList.getByTestId('git-branch-current').count()).toBe(1)
    const currentRow = branchList.getByTestId('git-branch-row').filter({ hasText: 'main' })
    await expect(currentRow.getByTestId('git-branch-current')).toHaveText('当前')
    expect(await branchList.locator('button').count(), '分支列表只读（无可切换按钮）').toBe(0)
    expect(await branchList.innerText()).not.toMatch(/worktree|切换/i)

    // ── 构造真实工作区变更：M / A(已暂存) / D / R(已暂存) / ? ──
    fs.writeFileSync(path.join(repo, 'keep.txt'), 'line1 changed\nline2\n')
    fs.rmSync(path.join(repo, 'del.txt'))
    fs.writeFileSync(path.join(repo, 'new.txt'), 'brand new\n')
    git(repo, ['add', 'new.txt'])
    git(repo, ['mv', 'ren.txt', 'renamed.txt'])
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'unknown\n')
    await refreshBtn.click()

    await expect(page.getByTestId('git-file-row')).toHaveCount(5, { timeout: 15_000 })
    const rowBy = (name: string) => page.getByTestId('git-file-row').filter({ hasText: name })

    // 行高 36px
    const rowRect = await rowBy('keep.txt').evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { height: r.height }
    })
    expect.soft(rowRect.height, 'Git 文件行高 36px').toBeCloseTo(36, 1)

    // 状态字母 + 三色映射（M=warn / A=success / D=danger / R=info / ?=neutral-mid）
    const statusOf = async (name: string): Promise<{ letter: string; color: string; weight: string }> => {
      const badge = rowBy(name).getByTestId('git-file-status')
      const info = await badge.evaluate((el) => {
        const cs = getComputedStyle(el)
        return { letter: (el.textContent ?? '').trim(), color: cs.color, weight: cs.fontWeight }
      })
      return info
    }
    expect(await statusOf('keep.txt')).toMatchObject({ letter: 'M', color: C.warn })
    expect(await statusOf('new.txt')).toMatchObject({ letter: 'A', color: C.success })
    expect(await statusOf('del.txt')).toMatchObject({ letter: 'D', color: C.danger })
    expect(await statusOf('renamed.txt')).toMatchObject({ letter: 'R', color: C.info })
    expect(await statusOf('untracked.txt')).toMatchObject({ letter: '?', color: C.neutralMid })

    // 已暂存 accent 小字（A/R 行）+ diffstat +N −M
    await expect(rowBy('new.txt').getByTestId('git-file-staged')).toHaveText('已暂存')
    await expect(rowBy('renamed.txt').getByTestId('git-file-staged')).toHaveText('已暂存')
    await expect(rowBy('keep.txt').getByTestId('git-file-staged')).toHaveCount(0)
    const stagedTagColor = await rowBy('new.txt').getByTestId('git-file-staged').evaluate((el) => getComputedStyle(el).color)
    expect(stagedTagColor).toBe(C.accent)
    await expect(rowBy('keep.txt').getByTestId('git-file-diffstat')).toContainText(/\+1/)
    await expect(rowBy('keep.txt').getByTestId('git-file-diffstat')).toContainText(/−1/)

    // hover 引用钮：默认 opacity 0，hover 行后显现
    const injectBtn = rowBy('keep.txt').getByTestId('git-inject-file')
    await expect.poll(() => injectBtn.evaluate((el) => getComputedStyle(el).opacity)).toBe('0')
    await rowBy('keep.txt').hover()
    await expect.poll(() => injectBtn.evaluate((el) => getComputedStyle(el).opacity), { timeout: 5_000 }).toBe('1')

    // 点击行 → 切 files 面板并打开该文件差异
    await rowBy('keep.txt').click()
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('detail-tab').first()).toContainText('keep.txt')
    await expect(page.getByTestId('detail-diff')).toBeVisible({ timeout: 10_000 })
    await selectDrawerTab(page, 'git')

    // ── 四态 pill：未暂存 = warn 软底 ──
    await expect(statePill).toHaveAttribute('data-state', 'dirty')
    await expect(statePill).toHaveText('有改动')
    expect(await statePill.getAttribute('class')).toContain('bg-warn-soft')
    expect(await statePill.getAttribute('class')).toContain('text-warn')
    await expect(stageBtn).toBeEnabled()
    await expect(unstageBtn).toBeEnabled()
    await expect(commitBtn).toBeDisabled()

    // 空白提交信息 → Enter 提交给出错误行（按钮仍禁用）
    await commitInput.fill('   ')
    await commitInput.press('Enter')
    await expect(page.getByTestId('git-commit-error')).toHaveText('请输入提交信息')
    await expect(commitBtn).toBeDisabled()
    await commitInput.fill('')

    // ── 整批暂存 → 已暂存 = success 软底（暂存禁用/取消暂存可用）──
    await stageBtn.click()
    await expect(statePill).toHaveAttribute('data-state', 'staged', { timeout: 15_000 })
    await expect(statePill).toHaveText('已暂存')
    expect(await statePill.getAttribute('class')).toContain('bg-success-soft')
    expect(await statePill.getAttribute('class')).toContain('text-success')
    await expect(stageBtn).toBeDisabled()
    await expect(unstageBtn).toBeEnabled()
    await expect(commitBtn).toBeDisabled()

    // ── 整批取消暂存 → 回 dirty ──
    await unstageBtn.click()
    await expect(statePill).toHaveAttribute('data-state', 'dirty', { timeout: 15_000 })
    await expect(unstageBtn).toBeDisabled()
    await expect(stageBtn).toBeEnabled()

    // ── 暂存 + 提交：toast「已提交 N 个文件 · <7位hash>」/ 清空输入 / 移除文件 / 空态 + 中性 pill ──
    await stageBtn.click()
    await expect(statePill).toHaveAttribute('data-state', 'staged', { timeout: 15_000 })
    await commitInput.fill('drawer e2e commit')
    await expect(commitBtn).toBeEnabled()
    await commitBtn.click()
    const toast = page.getByTestId('toast-container')
    await expect(toast).toContainText(/已提交 \d+ 个文件 · [0-9a-f]{7}/, { timeout: 15_000 })
    const toastText = await toast.innerText()
    const shortHash = git(repo, ['rev-parse', '--short', 'HEAD'])
    expect(toastText).toContain(`已提交 5 个文件 · ${shortHash}`)
    await expect(commitInput).toHaveValue('')
    await expect(page.getByTestId('git-file-row')).toHaveCount(0, { timeout: 15_000 })
    await expect(page.getByTestId('git-empty')).toContainText('工作区干净，新的修改会出现在这里')
    await expect(statePill).toHaveAttribute('data-state', 'clean', { timeout: 15_000 })
    expect(await statePill.getAttribute('class')).toContain('bg-surface-hover')
    await expect(stageBtn).toBeDisabled()
    await expect(unstageBtn).toBeDisabled()
    await expect(commitBtn).toBeDisabled()

    // ── 制造真实合并冲突 → refresh → 冲突态 ──
    try {
      git(repo, ['merge', 'side'])
    } catch {
      // merge conflict 预期以非 0 退出
    }
    expect(fs.readFileSync(path.join(repo, 'conflict.txt'), 'utf8')).toContain('<<<<<<<')
    await refreshBtn.click()
    await expect(page.getByTestId('git-conflict-bar')).toBeVisible({ timeout: 15_000 })
    await expect(statePill).toHaveAttribute('data-state', 'conflict')
    await expect(statePill).toHaveText('冲突')
    expect(await statePill.getAttribute('class')).toContain('bg-danger-soft')
    expect(await statePill.getAttribute('class')).toContain('text-danger')
    expect(await gitPanel.getAttribute('class'), '冲突态整面板 danger-soft').toContain('bg-danger-soft')
    const barInfo = await page.getByTestId('git-conflict-bar').evaluate((el) => {
      const cs = getComputedStyle(el)
      return { width: el.getBoundingClientRect().width, bg: cs.backgroundColor }
    })
    expect.soft(barInfo.width, '冲突态左竖条 2px').toBeCloseTo(2, 1)
    expect(barInfo.bg).toBe(C.danger)
    const conflictStatus = await statusOf('conflict.txt')
    expect(conflictStatus.letter).toBe('U')
    expect(conflictStatus.color).toBe(C.danger)
    expect(Number(conflictStatus.weight)).toBeGreaterThanOrEqual(700)
    await commitInput.fill('resolve conflict')
    await expect(commitBtn).toBeVisible()
    await expect(commitBtn).toBeDisabled()
    expect(await commitBtn.getAttribute('title')).toBe('存在冲突，解决后才能提交')

    // ── 外部解决冲突 + git add → refresh → 冲突态解除、提交可用并成功 ──
    fs.writeFileSync(path.join(repo, 'conflict.txt'), 'resolved\n')
    git(repo, ['add', 'conflict.txt'])
    await refreshBtn.click()
    await expect(page.getByTestId('git-conflict-bar')).toHaveCount(0, { timeout: 15_000 })
    expect(await gitPanel.getAttribute('class')).not.toContain('bg-danger-soft')
    await expect(statePill).toHaveAttribute('data-state', 'staged', { timeout: 15_000 })
    await expect(commitBtn).toBeEnabled()
    await commitBtn.click()
    await expect(toast).toContainText(/已提交 1 个文件 · [0-9a-f]{7}/, { timeout: 15_000 })
    await expect(statePill).toHaveAttribute('data-state', 'clean', { timeout: 15_000 })
    await expect(page.getByTestId('git-empty')).toContainText('工作区干净，新的修改会出现在这里')
    expect(git(repo, ['log', '-1', '--pretty=%s'])).toBe('resolve conflict')
    expect(git(repo, ['status', '--porcelain'])).toBe('')

  } finally {
    await cleanup()
    rmrf(repo)
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// T3 — 文件面板：统一 files 面板 / 预览头 / frontmatter / 多文件页签 / doc 条目 / 既有能力 / 二级 tab
// ══════════════════════════════════════════════════════════════════════════════

test('T3 files 面板预览头/仓库外/frontmatter/多页签关闭与空态/doc 条目替换/既有能力/二级 tab 统一范式', async () => {
  test.setTimeout(210_000)
  const repo = makeTempDir('taiji-drawer-t3repo-')
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'drawer-e2e@example.com'])
  git(repo, ['config', 'user.name', 'Drawer E2E'])
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 1\nexport const b = 2\nexport const c = 3\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'init'])
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a = 1\nexport const b = 2 changed\nexport const c = 3\nexport const d = 4\n')

  // 仓库外文件（session artifacts 目录——localFile:read 白名单通道，与真实产物/计划文档
  // 同构：路径在 session cwd 之外 → 预览头走「仓库外」形态）。目录名 = 预置合法 UUID 会话
  // 目录（computeLocalFileReadPrefixes 按 isPiSessionId 枚举 artifacts 前缀）。
  const dataDir = makeTempDir('taiji-drawer-data-')
  const fakeSessionDir = '00000000-0000-4000-8000-000000000001'
  const artifactDir = path.join(dataDir, 'ext-sessions', fakeSessionDir, 'artifacts')
  fs.mkdirSync(artifactDir, { recursive: true })
  const notesPath = path.join(artifactDir, 'notes.md')
  const notesFrontmatter = ['---', 'title: 抽屉笔记', 'owner: e2e', 'tags: [drawer, files]', '---'].join('\n')
  fs.writeFileSync(notesPath, [
    notesFrontmatter,
    '',
    '# 抽屉笔记正文',
    '',
    'notes body line one',
    '',
    'notes body line two',
    '',
  ].join('\n'))
  const skillMdPath = path.join(artifactDir, 'SKILL.md')
  fs.writeFileSync(skillMdPath, [
    '---',
    'name: outside-skill',
    'description: Outer skill markdown',
    '---',
    '',
    '# Outside Skill',
    '',
    'outside skill body',
    '',
  ].join('\n'))
  const svgPath = path.join(artifactDir, 'pic.svg')
  fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#7fb89c"/></svg>')

  const skillBodyA = ['# Demo Skill A', '', 'skill-a-body-marker', ''].join('\n')
  const skillBodyB = ['# Demo Skill B', '', 'skill-b-body-marker', ''].join('\n')
  const seedSkills = (dataDir: string): void => {
    const dirA = path.join(dataDir, 'agent', 'skills', 'demo-skill')
    fs.mkdirSync(dirA, { recursive: true })
    fs.writeFileSync(path.join(dirA, 'SKILL.md'), ['---', 'name: demo-skill', 'description: Skill A description', '---', '', skillBodyA].join('\n'))
    const dirB = path.join(dataDir, 'agent', 'skills', 'demo-skill-b')
    fs.mkdirSync(dirB, { recursive: true })
    fs.writeFileSync(path.join(dirB, 'SKILL.md'), ['---', 'name: demo-skill-b', 'description: Skill B description', '---', '', skillBodyB].join('\n'))
  }

  const linkMessage = `[app.ts](src/app.ts) [notes.md](${notesPath}) [skill-md](${skillMdPath}) [image.svg](${svgPath})`
  const { app, page, port, cleanup } = await launchDrawerApp(
    [{ text: linkMessage }, { text: 'skill a sent' }, { text: 'skill b sent' }],
    { seedDataDir: seedSkills, dataDir },
  )
  let listen: { ws: { close: () => void }; events: WsFrame[] } | undefined
  try {
    await expect(page).toHaveTitle(/太极/)
    await focusAppWindow(app, page)
    const { sessionId } = await createSession(port, repo, 'drawer-t3')
    await activateSession(page, sessionId, 'drawer-t3')

    // 先打开一次 Git 面板（填充 git overlay：仓库内改动文件的 status/diffstat 数据源）
    await ensureDrawerOpen(page)
    await expect(page.getByTestId('git-file-row')).toHaveCount(1, { timeout: 20_000 })
    await ensureDrawerClosed(page)

    listen = await openListenWs(port, sessionId)
    await sendMessage(port, sessionId, listen.events, 'show files', 't3-links')
    await expect(page.getByTestId('message-stream').getByRole('link', { name: 'notes.md', exact: true })).toBeVisible({ timeout: 10_000 })

    // ── ① 仓库外 Markdown：经对话链接打开（旧 detail 入口归一 files），预览头贴二级 tab 下 ──
    await page.getByTestId('message-stream').getByRole('link', { name: 'notes.md', exact: true }).click()
    await ensureDrawerOpen(page)
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('detail-tab')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('detail-tab')).toContainText('notes.md')
    await expect(page.getByTestId('detail-head')).toBeVisible({ timeout: 10_000 })

    // G4 二级 tab 统一范式（方案 C）：条 44px / 项 30px / mono 12 / 圆角 6 / 选中 surface-hover+border-border / 关闭叉 20
    const stripGeom = await page.evaluate(() => {
      const strip = document.querySelector('[data-testid="detail-tab-strip"]')!
      const tab = document.querySelector('[data-testid="detail-tab"]')!
      const close = document.querySelector('[data-testid="detail-tab-close"]')!
      const scs = getComputedStyle(strip)
      const tcs = getComputedStyle(tab)
      const ccs = getComputedStyle(close)
      return {
        stripHeight: strip.getBoundingClientRect().height,
        stripBorderBottom: scs.borderBottomWidth,
        stripPaddingLeft: scs.paddingLeft,
        tabHeight: tab.getBoundingClientRect().height,
        tabRadius: tcs.borderRadius,
        tabFontSize: tcs.fontSize,
        tabFontFamily: tcs.fontFamily,
        tabBg: tcs.backgroundColor,
        tabBorderColor: tcs.borderColor,
        tabColor: tcs.color,
        tabSelected: tab.getAttribute('aria-selected'),
        closeW: close.getBoundingClientRect().width,
        closeH: close.getBoundingClientRect().height,
        closeRadius: ccs.borderRadius,
        stripRect: strip.getBoundingClientRect().toJSON(),
        headRect: document.querySelector('[data-testid="detail-head"]')!.getBoundingClientRect().toJSON(),
      }
    })
    expect(stripGeom.stripHeight, '二级 tab 条 44px').toBeCloseTo(44, 1)
    expect(stripGeom.stripBorderBottom).toBe('1px')
    expect.soft(stripGeom.stripPaddingLeft, '二级 tab 条左右 8px 内边距').toBe('8px')
    expect(stripGeom.tabHeight, '二级 tab 项 30px').toBeCloseTo(30, 1)
    expect(stripGeom.tabRadius).toBe('6px')
    expect(stripGeom.tabFontSize).toBe('12px')
    expect(stripGeom.tabFontFamily.toLowerCase()).toContain('mono')
    expect(stripGeom.tabBg, '选中 surface-hover 底').toBe(C.surfaceHover)
    expect(stripGeom.tabSelected).toBe('true')
    expect.soft(stripGeom.closeW, '二级 tab 关闭叉 20×20').toBeCloseTo(20, 1)
    expect.soft(stripGeom.closeH, '二级 tab 关闭叉 20×20').toBeCloseTo(20, 1)

    // 预览头（G8/F15）：贴二级 tab 条下 / min-h 42 + hairline / 无外层 card / 无重复文件名 / 仓库外 chip
    const headGeom = await page.evaluate(() => {
      const head = document.querySelector('[data-testid="detail-head"]')!
      const strip = document.querySelector('[data-testid="detail-tab-strip"]')!
      const container = document.querySelector('[data-testid="detail-pane-content"]')!
      const headCs = getComputedStyle(head)
      const html = head.outerHTML
      return {
        headTop: head.getBoundingClientRect().top,
        stripBottom: strip.getBoundingClientRect().bottom,
        minHeight: headCs.minHeight,
        borderBottom: headCs.borderBottomWidth,
        isDirectChild: head.parentElement === container,
        containerHasOuterCard: /rounded-|border\b|bg-surface/.test(container.className),
        hasFilename: !!document.querySelector('[data-testid="detail-filename"]'),
        hasOutsideIcon: !!document.querySelector('[data-testid="detail-outside-icon"] svg'),
        outsideChip: document.querySelector('[data-testid="detail-outside-chip"]')?.textContent?.trim(),
        pathText: document.querySelector('[data-testid="detail-path"]')?.textContent?.trim(),
        pathTitle: document.querySelector('[data-testid="detail-path"]')?.getAttribute('title'),
        pathFontSize: document.querySelector('[data-testid="detail-path"]') ? getComputedStyle(document.querySelector('[data-testid="detail-path"]')!).fontSize : null,
        hasGitStatus: !!document.querySelector('[data-testid="detail-git-status"]'),
        hasDiffstat: !!document.querySelector('[data-testid="detail-diffstat"]'),
        hasToggle: !!document.querySelector('[data-testid="detail-view-toggle"]'),
        headText: head.textContent,
        html,
      }
    })
    expect(Math.abs(headGeom.headTop - headGeom.stripBottom), '预览头直接贴在二级 tab 条下').toBeLessThanOrEqual(1)
    expect(parseFloat(headGeom.minHeight)).toBeGreaterThanOrEqual(42)
    expect(headGeom.borderBottom).toBe('1px')
    expect(headGeom.isDirectChild).toBe(true)
    expect(headGeom.containerHasOuterCard, '无外层 card 包裹').toBe(false)
    expect(headGeom.hasFilename, '预览头不出现重复文件名元素').toBe(false)
    expect(headGeom.hasOutsideIcon, '仓库外 Markdown 用 book-open 图标').toBe(true)
    expect(headGeom.outsideChip).toBe('仓库外')
    expect(headGeom.pathText).toBe(notesPath)
    expect(headGeom.pathTitle).toBe(notesPath)
    expect(headGeom.pathFontSize).toBe('12px')
    expect(headGeom.hasGitStatus).toBe(false)
    expect(headGeom.hasDiffstat).toBe(false)
    expect(headGeom.hasToggle, '仓库外文件无「原文/差异」分段').toBe(false)
    // 复制路径钮 28×28
    const copyPathRect = await getRect(page, 'detail-copy-path')
    expect(copyPathRect.width).toBeCloseTo(28, 1)
    expect(copyPathRect.height).toBeCloseTo(28, 1)
    await page.getByTestId('detail-copy-path').click()
    await expectClipboard(app, notesPath)

    // ── ② frontmatter fm-block：头 + 复制整段 + kv-grid 逐行复制，正文无 --- / 键值泄漏 ──
    const fm = page.getByTestId('fm-block')
    await expect(fm).toBeVisible()
    await expect(page.getByTestId('fm-head')).toContainText('FRONTMATTER')
    const fmHeadStyle = await page.getByTestId('fm-head').evaluate((el) => {
      const cs = getComputedStyle(el)
      return { fontSize: cs.fontSize, textTransform: cs.textTransform, fontFamily: cs.fontFamily, letterSpacing: cs.letterSpacing }
    })
    expect(fmHeadStyle.fontSize).toBe('10px')
    expect(fmHeadStyle.textTransform).toBe('uppercase')
    expect(fmHeadStyle.fontFamily.toLowerCase()).toContain('mono')
    expect(fm.getByTestId('fm-row')).toHaveCount(3)
    const fmRows = await fm.getByTestId('fm-row').allInnerTexts()
    expect(fmRows.join('\n')).toContain('title')
    expect(fmRows.join('\n')).toContain('抽屉笔记')
    expect(fmRows.join('\n')).toContain('owner')
    expect(fmRows.join('\n')).toContain('e2e')
    expect(fmRows.join('\n')).toContain('tags')
    // 复制整段（含围栏）
    await fm.getByTestId('fm-copy-all').click()
    await expectClipboardContains(app, '---')
    await expectClipboardContains(app, 'title: 抽屉笔记')
    await expectClipboardContains(app, 'owner: e2e')
    // 键值行逐行复制
    await fm.getByTestId('fm-row').nth(0).getByTestId('fm-row-copy').click()
    await expectClipboard(app, 'title: 抽屉笔记')
    await fm.getByTestId('fm-row').nth(1).getByTestId('fm-row-copy').click()
    await expectClipboard(app, 'owner: e2e')
    // 围栏/键值不进入 Markdown 正文渲染
    const mdText = await page.getByTestId('detail-markdown').innerText()
    expect(mdText).toContain('抽屉笔记正文')
    expect(mdText).toContain('notes body line one')
    expect(mdText).not.toContain('---')
    expect(mdText).not.toContain('title:')
    expect(mdText).not.toContain('owner:')

    // 选区引用气泡可达（F17）
    await selectTextIn(page, 'detail-content', 'notes body line one')
    await expect(page.getByTestId('detail-selection-bubble')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('bubble-inject-current')).toBeVisible()
    await expect(page.getByTestId('bubble-inject-new')).toBeVisible()

    // ── ③ 仓库内改动文件：状态徽标 M / 路径 / 增删统计 / 原文-差异分段 / 复制路径 ──
    await page.getByTestId('message-stream').getByRole('link', { name: 'app.ts', exact: true }).click()
    await expect(page.getByTestId('detail-tab')).toHaveCount(2, { timeout: 10_000 })
    await expect(page.locator('[data-testid="detail-tab"][data-active="true"]')).toContainText('app.ts')
    await expect(page.getByTestId('detail-git-status')).toHaveText('M', { timeout: 10_000 })
    const statusColor = await getComputed(page, 'detail-git-status', 'color')
    expect(statusColor).toBe(C.warn)
    const repoHead = await page.evaluate(() => ({
      pathText: document.querySelector('[data-testid="detail-path"]')?.textContent?.trim(),
      pathTitle: document.querySelector('[data-testid="detail-path"]')?.getAttribute('title'),
      diffstat: document.querySelector('[data-testid="detail-diffstat"]')?.textContent ?? '',
      toggleCount: document.querySelectorAll('[data-testid="detail-view-toggle"] button').length,
      hasOutsideChip: !!document.querySelector('[data-testid="detail-outside-chip"]'),
    }))
    expect(repoHead.pathText).toBe('src/app.ts')
    expect(repoHead.pathTitle).toBe(path.join(repo, 'src', 'app.ts'))
    expect(repoHead.diffstat).toContain('+2')
    expect(repoHead.diffstat).toContain('−1')
    expect(repoHead.toggleCount).toBe(2)
    expect(repoHead.hasOutsideChip).toBe(false)
    // 差异视图：行号双列 + 着色（DiffView）
    await page.getByTestId('detail-view-toggle').getByText('差异', { exact: true }).click()
    await expect(page.getByTestId('detail-diff')).toBeVisible({ timeout: 10_000 })
    const diffInfo = await page.getByTestId('detail-diff').evaluate((el) => ({
      text: el.textContent ?? '',
      lineRows: el.querySelectorAll('[data-line]').length,
      classNames: el.innerHTML.includes('diff-hunk'),
    }))
    expect(diffInfo.lineRows).toBeGreaterThan(0)
    expect(diffInfo.classNames).toBe(true)
    expect(diffInfo.text).toContain('2 changed')
    // 原文视图（CodeBlock 行号源码）
    await page.getByTestId('detail-view-toggle').getByText('原文', { exact: true }).click()
    await expect(page.getByTestId('detail-code')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('detail-code')).toContainText('2 changed')
    // per-tab 模式保持：切到 notes.md 再切回 app.ts → 仍是原文视图
    await page.locator('[data-testid="detail-tab"]').filter({ hasText: 'notes.md' }).click()
    await expect(page.getByTestId('detail-markdown')).toBeVisible()
    await page.locator('[data-testid="detail-tab"]').filter({ hasText: 'app.ts' }).click()
    await expect(page.getByTestId('detail-code')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('detail-diff')).toHaveCount(0)

    // ── ④ 图片预览入口 + 仓库外 SKILL.md frontmatter ──
    await page.getByTestId('message-stream').getByRole('link', { name: 'image.svg', exact: true }).click()
    await expect(page.getByTestId('detail-tab')).toHaveCount(3, { timeout: 10_000 })
    await expect(page.getByTestId('detail-image')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('detail-image').locator('img')).toHaveAttribute('src', /local-file:\/\//)
    await expect(page.getByTestId('detail-outside-chip')).toHaveText('仓库外')
    await page.getByTestId('message-stream').getByRole('link', { name: 'skill-md', exact: true }).click()
    await expect(page.getByTestId('detail-tab')).toHaveCount(4, { timeout: 10_000 })
    await expect(page.getByTestId('fm-block')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('fm-block')).toContainText('outside-skill')
    await expect(page.getByTestId('detail-markdown')).not.toContainText('---')

    // 二级 tab 键盘：方向键循环 / Home / End / Enter/Space 激活
    const tabOf = (name: string) => page.locator('[data-testid="detail-tab"]').filter({ hasText: name })
    await tabOf('notes.md').click()
    await tabOf('notes.md').focus()
    await page.keyboard.press('ArrowRight')
    await expect(tabOf('app.ts')).toHaveAttribute('aria-selected', 'true')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('detail-tab')
    await page.keyboard.press('Home')
    await expect(tabOf('notes.md')).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('End')
    await expect(tabOf('skill-md').or(tabOf('SKILL.md'))).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowRight')
    await expect(tabOf('notes.md')).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowLeft')
    await expect(tabOf('SKILL.md')).toHaveAttribute('aria-selected', 'true')

    // ── ⑤ 关闭页签：激活项有右邻→右邻激活；末位→左邻激活；全关→空态文案 ──
    const closeActive = async (): Promise<void> => {
      const active = page.locator('[data-testid="detail-tab"][data-active="true"]')
      await active.locator('xpath=..').getByTestId('detail-tab-close').click()
    }
    await tabOf('notes.md').click()
    await closeActive()
    await expect(tabOf('notes.md')).toHaveCount(0)
    await expect(tabOf('app.ts')).toHaveAttribute('aria-selected', 'true')
    // 末位关闭激活左邻（当前 tab 顺序：app.ts / image.svg / SKILL.md；激活最后一个并关闭）
    await tabOf('SKILL.md').click()
    await closeActive()
    await expect(tabOf('SKILL.md')).toHaveCount(0)
    await expect(tabOf('pic.svg')).toHaveAttribute('aria-selected', 'true')
    // 全部关闭 → 空态文案
    await closeActive()
    await closeActive()
    await expect(page.getByTestId('detail-tab')).toHaveCount(0, { timeout: 5_000 })
    await expect(page.getByTestId('detail-empty')).toBeVisible({ timeout: 5_000 })
    await expect(page.getByTestId('detail-empty')).toContainText('未打开文件')
    await expect(page.getByTestId('detail-empty')).toContainText('在 Git 面板点击文件，或从对话里的链接打开预览')

    // 空态经 Git 行打开：新建页签 + 默认差异
    await selectDrawerTab(page, 'git')
    await page.getByTestId('git-file-row').filter({ hasText: 'src/app.ts' }).click()
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('detail-tab')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('detail-diff')).toBeVisible({ timeout: 10_000 })
    // Git 行点击已存在文件：激活并切差异（切回原文后再点 Git 行 → 强制差异）
    await page.getByTestId('detail-view-toggle').getByText('原文', { exact: true }).click()
    await expect(page.getByTestId('detail-code')).toBeVisible()
    await selectDrawerTab(page, 'git')
    await page.getByTestId('git-file-row').filter({ hasText: 'src/app.ts' }).click()
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('detail-tab')).toHaveCount(1)
    await expect.soft(page.getByTestId('detail-diff'), 'Git 行点击已存在文件应切到差异视图').toBeVisible({ timeout: 5_000 })

    // ── ⑥ F2/F15 doc 条目：slash chip 打开命令文档落在 files 面板；再开另一命令文档替换内容 ──
    await ensureDrawerClosed(page)
    let baseline = listen!.events.filter((e) => e.type === 'message.complete').length
    await insertSkillAndSend(page, 'demo-skill')
    await waitForCondition(() => listen!.events.filter((e) => e.type === 'message.complete').length > baseline, 30_000)
    const chipA = page.locator('[title="查看命令文档"]').filter({ hasText: 'demo-skill' }).last()
    await expect(chipA).toBeVisible({ timeout: 10_000 })
    await chipA.click()
    await ensureDrawerOpen(page)
    await expect(page.getByTestId('drawer-tab-files')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('doc-tab')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('command-doc-panel')).toBeVisible({ timeout: 10_000 })
    // doc 条目：无外层 card、无独立 header/带边框元信息卡，head 直接做在二级 tab 下
    const docStruct = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="command-doc-panel"]')!
      const head = document.querySelector('[data-testid="command-doc-head"]')!
      const strip = document.querySelector('[data-testid="detail-tab-strip"]')!
      return {
        panelClass: panel.className,
        headClass: head.className,
        headTop: head.getBoundingClientRect().top,
        stripBottom: strip.getBoundingClientRect().bottom,
        hasSeparateHeader: !!panel.querySelector('header'),
        headText: head.textContent ?? '',
      }
    })
    expect(docStruct.panelClass, 'doc 条目无外层 card 边框').not.toMatch(/\brounded-|\bborder\b/)
    expect(docStruct.headClass).toContain('border-b')
    expect(docStruct.headClass).toContain('border-hairline')
    expect(Math.abs(docStruct.headTop - docStruct.stripBottom), 'doc head 直接位于二级 tab 条下').toBeLessThanOrEqual(1)
    expect(docStruct.hasSeparateHeader).toBe(false)
    await expect(page.getByTestId('command-doc-head')).toContainText('/demo-skill')
    await expect(page.getByTestId('command-doc-head')).toContainText('Skill')
    // head 路径来自 skill sourcePath（YAML frontmatter 元信息在下方 fm-block 展示）
    await expect(page.getByTestId('command-doc-head')).toContainText('agent/skills/demo-skill/SKILL.md')
    // frontmatter 来自 YAML KV（fm-block 共用件）
    await expect(page.getByTestId('fm-block')).toBeVisible()
    await expect(page.getByTestId('fm-row')).toHaveCount(2)
    const fmA = (await page.getByTestId('fm-row').allInnerTexts()).join('\n')
    expect(fmA).toContain('name')
    expect(fmA).toContain('demo-skill')
    expect(fmA).toContain('Skill A description')
    // 正文不含 frontmatter 围栏/键值
    const docBodyA = await page.getByTestId('command-doc-content').innerText()
    expect(docBodyA).toContain('skill-a-body-marker')
    expect(docBodyA).not.toContain('---')
    expect(docBodyA).not.toContain('name:')
    // 文件页签仍保留（可多开）
    await expect(page.getByTestId('detail-tab')).toHaveCount(1)

    // 再打开另一命令文档 → 同一 doc 条目内容替换（单活跃 doc 页签 / F2），文件页签不受影响
    baseline = listen!.events.filter((e) => e.type === 'message.complete').length
    await ensureDrawerClosed(page)
    await insertSkillAndSend(page, 'demo-skill-b')
    await waitForCondition(() => listen!.events.filter((e) => e.type === 'message.complete').length > baseline, 30_000)
    const chipB = page.locator('[title="查看命令文档"]').filter({ hasText: 'demo-skill-b' }).last()
    await expect(chipB).toBeVisible({ timeout: 10_000 })
    await chipB.click()
    await ensureDrawerOpen(page)
    await expect(page.getByTestId('doc-tab')).toHaveCount(1, { timeout: 10_000 })
    await expect(page.getByTestId('doc-tab')).toContainText('/skill:demo-skill-b')
    await expect(page.getByTestId('command-doc-head')).toContainText('/demo-skill-b')
    await expect(page.getByTestId('fm-block')).toContainText('Skill B description')
    const docBodyB = await page.getByTestId('command-doc-content').innerText()
    expect(docBodyB).toContain('skill-b-body-marker')
    expect(docBodyB).not.toContain('skill-a-body-marker')
    await expect(page.getByTestId('detail-tab')).toHaveCount(1)

  } finally {
    listen?.ws.close()
    await cleanup()
    rmrf(repo)
  }
})

// ══════════════════════════════════════════════════════════════════════════════
// T4 — Trace 单 block / 工具调用面板 / 子代理（实例入口）
// ══════════════════════════════════════════════════════════════════════════════

test('T4 Trace 单 block 1 基定位与步进、工具调用面板步进/身份/结果/参数与 Markdown 切换、子代理入口与 tab', async () => {
  test.setTimeout(210_000)
  const cwd = makeTempDir('taiji-drawer-t4cwd-')
  let sessionIdForCleanup = ''
  const mdPath = path.join(cwd, 'doc.md')
  fs.writeFileSync(mdPath, '# 文档标题\n\nmarkdown body 文本\n')
  const txtPath = path.join(cwd, 'a.txt')
  fs.writeFileSync(txtPath, 'plain text body\n')
  const mainSteps = [
    { thinking: '思考第一段', text: '正文第二段', toolCalls: [{ name: 'bash', args: { command: "printf 'trace-bash-out\\n'" } }] },
    { text: '第一轮完成' },
    { toolCalls: [
      { name: 'read', args: { path: mdPath } },
      { name: 'read', args: { path: txtPath, offset: 1, limit: 50 } },
      { name: 'bash', args: { command: "printf 'third-out\\n'" } },
    ] },
    { text: '第二轮完成' },
    { toolCalls: [
      { name: 'subagent_start', args: { task: 'say sub hello', slug: 't4-worker', model: 'faux/faux-1-b' } },
      { name: 'subagent_start', args: { task: 'slow work', slug: 't4-stopped', model: 'faux/faux-1-c' } },
    ] },
    { text: '派发完成' },
  ]
  const { app, page, port, cleanup } = await launchDrawerApp({
    'faux-1': mainSteps,
    'faux-1-b': [{ text: 'subagent reply' }, { text: 'follow up reply' }],
    'faux-1-c': [
      { toolCalls: [{ name: 'bash', args: { command: 'sleep 15' } }] },
      { text: 'slow done' },
    ],
  })
  let listen: { ws: { close: () => void }; events: WsFrame[] } | undefined
  try {
    await expect(page).toHaveTitle(/太极/)
    await focusAppWindow(app, page)
    const { sessionId } = await createSession(port, cwd, 'drawer-t4')
    sessionIdForCleanup = sessionId
    await activateSession(page, sessionId, 'drawer-t4')
    listen = await openListenWs(port, sessionId)

    // ── Trace 空态：未选中条目（右侧不渲染列表）──
    await ensureDrawerOpen(page)
    await selectDrawerTab(page, 'trace')
    await expect(page.getByTestId('drawer-widget-empty')).toBeVisible()
    await expect(page.getByTestId('drawer-widget-empty')).toContainText('未选中条目')
    await expect(page.getByTestId('drawer-widget-empty')).toContainText('切换到 Trace 视图后点击条目查看详情')
    await ensureDrawerClosed(page)

    await sendMessage(port, sessionId, listen.events, '第一轮', 't4-m1')
    await sendMessage(port, sessionId, listen.events, '第二轮', 't4-m2')

    // ── G13/F26 主窗口 Trace 列表选中 assistant entry → 右侧单 block（默认第 2 / 3）──
    await verifyTraceInspectorSingleBlock(page, app)

    // ── 第二轮：3 个工具调用 → 过程卡展开 → 点击第 2 个成员行（初始选中 = 传入 toolCallId → 2 / 3）──
    await page.getByTestId('trace-view-toggle-chat').click()
    await expect(page.getByTestId('message-stream')).toBeVisible({ timeout: 10_000 })
    await expandTurnAggregate(page, '2')
    const aggToolRows = page.getByTestId('agg-tool-row')
    await expect(aggToolRows).toHaveCount(3, { timeout: 10_000 })
    await aggToolRows.nth(1).click()
    await expect(page.getByTestId('drawer-tab-toolCall')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('tool-call-detail-count')).toHaveText('2 / 3', { timeout: 10_000 })
    await expect(page.getByTestId('tool-call-detail-prev')).toBeEnabled()
    await expect(page.getByTestId('tool-call-detail-next')).toBeEnabled()
    // 身份条：工具名 14px/600、状态点 7px、图标 16px
    const metaInfo = await page.getByTestId('tool-call-detail-meta').evaluate((el) => {
      const name = el.querySelector('span.shrink-0')
      const dot = el.querySelector('[data-testid="tool-call-detail-dot"]')
      const icon = el.querySelector('svg')
      const ncs = name ? getComputedStyle(name) : null
      return {
        text: el.textContent ?? '',
        nameSize: ncs?.fontSize,
        nameWeight: ncs?.fontWeight,
        dotW: dot?.getBoundingClientRect().width,
        dotH: dot?.getBoundingClientRect().height,
        iconW: icon?.getBoundingClientRect().width,
        iconH: icon?.getBoundingClientRect().height,
      }
    })
    expect(metaInfo.text).toContain('read')
    expect(metaInfo.nameSize).toBe('14px')
    expect(metaInfo.nameWeight).toBe('600')
    expect(metaInfo.dotW).toBeCloseTo(7, 1)
    expect(metaInfo.dotH).toBeCloseTo(7, 1)
    expect.soft(metaInfo.iconW, '工具调用身份条图标 16px').toBeCloseTo(16, 1)
    expect.soft(metaInfo.iconH, '工具调用身份条图标 16px').toBeCloseTo(16, 1)
    // 目标行（路径）mono 12 + 结果块 + 参数 details 折叠 JSON
    await expect(page.getByTestId('tool-call-detail-target')).toContainText('a.txt')
    await expect(page.getByTestId('tool-call-detail-body')).toContainText('plain text body')
    const params = page.getByTestId('tool-call-detail-params')
    await expect(params).toBeVisible()
    expect(await params.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false)
    await page.getByTestId('tool-call-detail-params-toggle').click()
    const paramsJsonText = await page.getByTestId('tool-call-detail-params-json').innerText()
    expect(paramsJsonText).toContain('offset')
    expect(paramsJsonText).toContain('limit')
    // 步进：‹ → 1 / 3（read doc.md，Markdown 渲染/源码切换）；›×2 → 3 / 3 边界禁用
    await page.getByTestId('tool-call-detail-prev').click()
    await expect(page.getByTestId('tool-call-detail-count')).toHaveText('1 / 3')
    await expect(page.getByTestId('tool-call-detail-prev')).toBeDisabled()
    await expect(page.getByTestId('tool-call-detail-meta')).toContainText('read')
    await expect(page.getByTestId('tool-call-detail-target')).toContainText('doc.md')
    // Markdown 切换（F36 回归）：默认 rendered，切 source 后显示带行号源码，再切回 rendered
    const mdToggle = page.getByTestId('tool-call-detail-md-toggle')
    await expect(mdToggle).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('tool-call-detail-md-rendered')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('tool-call-detail-markdown')).toContainText('文档标题')
    await page.getByTestId('tool-call-detail-md-source').click()
    await expect(page.getByTestId('tool-call-detail-md-source')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('tool-call-detail-code')).toContainText('# 文档标题')
    await page.getByTestId('tool-call-detail-md-rendered').click()
    await expect(page.getByTestId('tool-call-detail-markdown')).toContainText('markdown body 文本')
    await page.getByTestId('tool-call-detail-next').click()
    await expect(page.getByTestId('tool-call-detail-count')).toHaveText('2 / 3')
    await page.getByTestId('tool-call-detail-next').click()
    await expect(page.getByTestId('tool-call-detail-count')).toHaveText('3 / 3')
    await expect(page.getByTestId('tool-call-detail-next')).toBeDisabled()
    await expect(page.getByTestId('tool-call-detail-meta')).toContainText('bash')
    // 目标行：bash 命令带前缀 chevron；复制摘要 = 目标文本
    const targetInfo = await page.getByTestId('tool-call-detail-target').evaluate((el) => ({
      text: el.textContent ?? '',
      hasChevronSvg: !!el.querySelector('svg'),
      fontSize: el.querySelector('span') ? getComputedStyle(el.querySelector('span')!).fontSize : null,
    }))
    expect(targetInfo.text).toContain('third-out')
    expect(targetInfo.hasChevronSvg).toBe(true)
    expect(targetInfo.fontSize).toBe('12px')
    await page.getByTestId('tool-call-detail-copy').click()
    await expectClipboard(app, targetInfo.text.trim())

    // ── 子代理：真实派发（faux 第三轮）→ 3 实例（可续聊 / 已停止 / 只读）→ 入口与 SubagentTab ──
    await verifySubagentInstancesAndTabs(page, port, sessionId, listen!)
  } finally {
    // 清理后台任务（避免测试遗留 sleep 进程）
    await killRunningBackgroundTasks(port, sessionIdForCleanup, 't4')
    listen?.ws.close()
    await cleanup()
    rmrf(cwd)
  }
})
/** T4 节：主窗口 Trace 列表选中 assistant entry → 右侧单 block（1 基定位/步进/thinking 卡/复制 JSON/工具结果跳转）。 */
async function verifyTraceInspectorSingleBlock(page: Page, app: ElectronApplication): Promise<void> {
  // ── G13/F26 主窗口 Trace 列表选中 assistant entry → 右侧单 block（默认第 2 / 3）──
  await page.getByTestId('trace-view-toggle-trace').click()
  await expect(page.getByTestId('trace-list')).toBeVisible({ timeout: 10_000 })
  await expect.poll(() => page.locator('[data-testid^="trace-row-"]').count(), { timeout: 10_000 }).toBeGreaterThan(4)
  const assistantRowId = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid^="trace-row-"]'))
    const hit = rows.find((r) => {
      const text = (r as HTMLElement).innerText
      return text.includes('ASSISTANT') && text.includes('thinking')
    })
    return hit?.getAttribute('data-testid') ?? null
  })
  expect(assistantRowId, 'Trace 主窗口列表应包含含 thinking/text/toolCall 的 ASSISTANT 行').not.toBeNull()
  await page.getByTestId(assistantRowId!).click()

  await ensureDrawerOpen(page)
  await expect(page.getByTestId('drawer-tab-trace')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
  const inspector = page.getByTestId('trace-inspector')
  await expect(inspector).toBeVisible({ timeout: 10_000 })
  // 不渲染条目/块列表（负向）
  expect(await inspector.locator('[data-testid^="trace-row-"]').count()).toBe(0)
  expect(await inspector.locator('[data-testid="trace-inspector-aggregate"], [data-testid="trace-inspector-block-list"]').count()).toBe(0)
  expect((await inspector.innerText())).not.toContain('返回')
  // badge / 1 基定位 / 脚注 1 基
  await expect(page.getByTestId('trace-inspector-badge')).toHaveText('text')
  const position = (await page.getByTestId('trace-inspector-position').innerText()).trim()
  expect(position).toMatch(/^#\d+ · block 2 \/ 3 · \d{2}:\d{2}:\d{2}$/)
  await expect(page.getByTestId('trace-inspector-footnote')).toHaveText('来源：session trace JSONL · 只读 · 第 2 / 3 个 block')
  // text block：13px pre-wrap、内容 = 第 2 块正文
  const textBlock = page.getByTestId('trace-inspector-block-content')
  await expect(textBlock).toHaveText('正文第二段')
  const textStyle = await textBlock.evaluate((el) => {
    const cs = getComputedStyle(el)
    return { fontSize: cs.fontSize, whiteSpace: cs.whiteSpace }
  })
  expect(textStyle.fontSize).toBe('13px')
  expect(textStyle.whiteSpace).toBe('pre-wrap')
  // 步进：默认第 2 个，‹ › 均可用；‹ → 第 1 个（thinking）后 ‹ 禁用
  await expect(page.getByTestId('trace-inspector-prev')).toBeEnabled()
  await expect(page.getByTestId('trace-inspector-next')).toBeEnabled()
  await page.getByTestId('trace-inspector-prev').click()
  await expect(page.getByTestId('trace-inspector-position')).toContainText('block 1 / 3')
  await expect(page.getByTestId('trace-inspector-badge')).toHaveText('thinking')
  await expect(page.getByTestId('trace-inspector-prev')).toBeDisabled()
  await expect(page.getByTestId('trace-inspector-footnote')).toHaveText('来源：session trace JSONL · 只读 · 第 1 / 3 个 block')
  // thinking 引用卡：2px --reasoning 竖条 + 13px/1.85/--neutral-fg-2
  const thinkingCard = page.getByTestId('trace-inspector-thinking')
  await expect(thinkingCard).toBeVisible()
  const thinkingInfo = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="trace-inspector-thinking"]')!
    const content = card.querySelector('[data-testid="trace-inspector-block-content"]')!
    const ccs = getComputedStyle(card)
    const tcs = getComputedStyle(content)
    return {
      borderLeftWidth: ccs.borderLeftWidth,
      borderLeftColor: ccs.borderLeftColor,
      fontSize: tcs.fontSize,
      lineHeight: parseFloat(tcs.lineHeight),
      color: tcs.color,
      text: content.textContent,
    }
  })
  expect(thinkingInfo.borderLeftWidth).toBe('2px')
  expect(thinkingInfo.borderLeftColor).toBe(C.reasoning)
  expect(thinkingInfo.fontSize).toBe('13px')
  expect(thinkingInfo.lineHeight).toBeCloseTo(13 * 1.85, 1)
  expect(thinkingInfo.color).toBe(C.neutralFg2)
  expect(thinkingInfo.text).toBe('思考第一段')
  // 复制 JSON（当前 block 原文）
  await page.getByTestId('trace-inspector-copy').click()
  await expectClipboardContains(app, '思考第一段')
  const copiedBlock = await readClipboard(app)
  expect(() => JSON.parse(copiedBlock)).not.toThrow()
  // › 步进第 2 → 3（toolCall）：badge warn 软底、kv-grid、arguments 卡、跳工具结果
  await page.getByTestId('trace-inspector-next').click()
  await expect(page.getByTestId('trace-inspector-position')).toContainText('block 2 / 3')
  await expect(page.getByTestId('trace-inspector-badge')).toHaveText('text')
  await page.getByTestId('trace-inspector-next').click()
  await expect(page.getByTestId('trace-inspector-position')).toContainText('block 3 / 3')
  await expect(page.getByTestId('trace-inspector-badge')).toHaveText('toolCall')
  await expect(page.getByTestId('trace-inspector-next')).toBeDisabled()
  await expect(page.getByTestId('trace-inspector-footnote')).toHaveText('来源：session trace JSONL · 只读 · 第 3 / 3 个 block')
  const badgeClass = await page.getByTestId('trace-inspector-badge').getAttribute('class')
  expect(badgeClass, 'toolCall 徽标 = warn 软底').toContain('bg-warn-soft')
  const kvText = await page.getByTestId('trace-inspector-block-kv').innerText()
  expect(kvText).toContain('toolName')
  expect(kvText).toContain('bash')
  expect(kvText).toContain('toolCallId')
  await expect(page.getByTestId('trace-inspector-arguments-card')).toBeVisible()
  const argsText = await page.getByTestId('trace-inspector-block-arguments').innerText()
  expect(argsText).toContain('trace-bash-out')
  const jump = page.getByTestId('trace-inspector-jump-tool-result')
  await expect(jump).toContainText('查看该工具结果 →')
  await jump.click()
  await expect(page.getByTestId('drawer-tab-toolCall')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
  await expect(page.getByTestId('tool-call-detail')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('tool-call-detail-count')).toHaveText('1 / 1')
  await expect(page.getByTestId('tool-call-detail-meta')).toContainText('bash')
}

/** T4 节：真实派发 3 子代理实例（可续聊/已停止/只读）→ cancel 回执 → SubagentTab 二级 tab/续聊/模型弹层/关闭与重开。 */
async function verifySubagentInstancesAndTabs(page: Page, port: number, sessionId: string, listen: DrawerListen): Promise<void> {
  // ── 子代理：真实派发（faux 第三轮）→ 3 实例（可续聊 / 已停止 / 只读）→ 入口与 SubagentTab ──
  await sendMessage(port, sessionId, listen.events, '派发子代理', 't4-m3')
  let rpcSeq = 0
  const readSubagents = async (): Promise<Array<Record<string, unknown>>> => {
    const id = `t4-subs-${++rpcSeq}`
    const reply = await wsRoundTrip(port, { type: 'session.getSubagents', id, payload: { sessionId } }, id, 10_000)
    return (reply.payload?.subagents as Array<Record<string, unknown>> | undefined) ?? []
  }
  await expect.poll(async () => (await readSubagents()).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2)
  await expect.poll(async () => (await readSubagents()).find((r) => r.slug === 't4-worker')?.status, { timeout: 30_000 }).toBe('idle')
  await expect.poll(async () => (await readSubagents()).find((r) => r.slug === 't4-stopped')?.status, { timeout: 30_000 }).toBe('running')
  // 运行中实例经真实 session.subagentAction(cancel) 停止 → 记录落 interrupted（已停止判据）
  const stoppedRecord = (await readSubagents()).find((r) => r.slug === 't4-stopped')!
  const cancelReply = await wsRoundTrip(port, {
    type: 'session.subagentAction',
    id: 't4-cancel',
    payload: { sessionId, action: 'cancel', subagentId: stoppedRecord.subagentId },
  }, 't4-cancel', 10_000)
  expect(cancelReply.type, `cancel 应成功：${JSON.stringify(cancelReply).slice(0, 200)}`).not.toBe('error')
  await expect.poll(async () => (await readSubagents()).find((r) => r.slug === 't4-stopped')?.stopReason, { timeout: 30_000 }).toBe('interrupted')
  const subRecords = await readSubagents()
  const worker = subRecords.find((r) => r.slug === 't4-worker')
  expect(worker?.agent).toBe('general-purpose')
  expect(worker?.stopReason).toBe('stop')
  const stoppedRec = subRecords.find((r) => r.slug === 't4-stopped')
  expect(stoppedRec?.stopReason).toBe('interrupted')

  // 真实入口：展开第三轮过程聚合 → 三个子代理块（SUBAGENT_TOOL_NAMES 委派 SubagentRow）
  await expandTurnAggregate(page, '3')
  const subBlocks = page.getByTestId('subagent-block')
  await expect(subBlocks).toHaveCount(2, { timeout: 10_000 })
  const blockTexts = (await subBlocks.allInnerTexts()).join('\n').toLowerCase()
  expect(blockTexts).toContain('t4-worker')
  expect(blockTexts).toContain('t4-stopped')

  // 点击第一个子代理块 → drawer subagent tab（真实 openSubagent 链）
  await subBlocks.nth(0).click()
  await ensureDrawerOpen(page)
  await expect(page.getByTestId('drawer-tab-subagent')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 })
  await expect(page.getByTestId('drawer-subagent-tab')).toBeVisible({ timeout: 10_000 })
  const subTab = page.getByTestId('drawer-subagent-tab')

  // ① 删除重复面板头（不再渲染 agent 徽标） + 复用 MessageStream
  expect(await subTab.locator('[data-testid="drawer-subagent-head-agent"]').count()).toBe(0)
  await expect(subTab.getByTestId('message-stream')).toBeVisible({ timeout: 10_000 })
  await expect.poll(async () => subTab.getByTestId('message-stream').innerText(), { timeout: 15_000 }).toContain('subagent reply')
  expect(await subTab.getByTestId('message-stream').innerText()).toContain('say sub hello')

  // ② 二级 tab 条：44 高 / 项 30 / mono 12 / 关闭叉 20 / title `agent · slug` / 短名 slug
  const subStripRect = await getRect(page, 'drawer-subagent-tab-strip')
  expect(subStripRect.height).toBeCloseTo(44, 1)
  const subItemRect = await getRect(page, 'drawer-subagent-tab-item', 0)
  expect(subItemRect.height).toBeCloseTo(30, 1)
  const subCloseRect = await getRect(page, 'drawer-subagent-tab-close', 0)
  expect(subCloseRect.width, '子代理二级 tab 关闭叉 20px').toBeCloseTo(20, 1)
  expect(subCloseRect.height, '子代理二级 tab 关闭叉 20px').toBeCloseTo(20, 1)
  await expect(page.getByTestId('drawer-subagent-tab-label-0')).toHaveText('t4-worker')
  expect(await page.getByTestId('drawer-subagent-tab-item').first().getAttribute('title')).toBe('general-purpose · t4-worker')
  const subLabelStyle = await page.getByTestId('drawer-subagent-tab-label-0').evaluate((el) => {
    const cs = getComputedStyle(el)
    return { fontSize: cs.fontSize, fontFamily: cs.fontFamily }
  })
  expect(subLabelStyle.fontSize, 'tab 短名 12px').toBe('12px')
  expect(subLabelStyle.fontFamily.toLowerCase(), 'tab 短名 mono').toMatch(/mono|menlo|monaco|courier/)

  // ③ composer 同构：同一 band 壳 + 同一 Composer（subagent 通道）
  const subBand = page.getByTestId('drawer-subagent-composer-band')
  await expect(subBand).toBeVisible({ timeout: 10_000 })
  await expect(subBand.getByTestId('composer-box')).toBeVisible()
  // 无 btw / 托盘 / 子代理 / 工作流按钮
  expect(await subBand.locator('[data-testid="composer-btw-button"], [data-testid="composer-tray"], [data-testid="tray-builtin-button"], [data-testid="tray-widget-button"]').count()).toBe(0)
  // 无指标/统计行（T015 裁决③：维持改造前现状；身份由二级 tab 短名 + title `general-purpose · t4-worker` 承载）
  expect(await subBand.locator('[data-testid="subagent-composer-stats"], [data-testid="subagent-composer-identity"], [data-testid="subagent-composer-elapsed"]').count(), '子代理 composer 无统计行').toBe(0)
  // 空输入发送禁用
  const subInput = subBand.locator('[data-testid="composer-box"] [contenteditable="true"]').first()
  const subSend = subBand.getByTestId('composer-send-btn')
  await expect(subSend).toBeDisabled()
  // 续聊：输入并发送 → 用户消息追加进嵌套 MessageStream（事实回显）
  await subInput.click()
  await page.keyboard.type('follow up hello')
  await expect(subSend).toBeEnabled()
  await subSend.click()
  await expect.poll(async () => subTab.getByTestId('message-stream').innerText(), { timeout: 15_000 }).toContain('follow up hello')

  // ④ 模型弹层（真实 ModelSelectPopover + ModelPickerPanel）：切换 → 标签/覆盖徽标同步
  const subTrigger = page.getByTestId('subagent-model-trigger')
  await expect(subTrigger).toBeVisible()
  const triggerRect = await getRect(page, 'subagent-model-trigger')
  expect(triggerRect.height, '模型触发器 28px').toBeCloseTo(28, 1)
  await expect(page.getByTestId('subagent-model-source-badge')).toBeVisible()
  await subTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  const subPickerRows = page.locator('[data-testid^="model-picker-item-"]')
  await expect(subPickerRows.filter({ hasText: 'Faux 1 B' })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('model-picker-panel')).toBeHidden({ timeout: 5_000 })
  await subTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  await subPickerRows.filter({ hasText: 'Faux 1 C' }).click()
  await expect(page.getByTestId('model-picker-panel')).toBeHidden({ timeout: 5_000 })
  await expect(subTrigger).toContainText(/faux 1 c|faux-1-c/i, { timeout: 10_000 })
  await expect(page.getByTestId('subagent-override-badge')).toBeVisible({ timeout: 10_000 })

  // ⑤ 多实例 tab：点第二个块（已停止）→ 第二 tab；点第三个块（只读）→ 第三 tab
  await subBlocks.nth(1).click()
  await expect.poll(async () => page.getByTestId('drawer-subagent-tab-item').count(), { timeout: 10_000 }).toBe(2)
  await expect(page.getByTestId('drawer-subagent-tab-label-1')).toHaveText('t4-stopped')
  await expect.poll(async () => page.getByTestId('drawer-subagent-tab-item').nth(1).getAttribute('data-active'), { timeout: 10_000 }).toBe('true')
  // 已停止实例仍渲染 composer（发送时拒绝 + err toast）
  const stoppedBand = page.getByTestId('drawer-subagent-composer-band')
  await expect(stoppedBand).toBeVisible({ timeout: 10_000 })
  const stoppedInput = stoppedBand.locator('[data-testid="composer-box"] [contenteditable="true"]').first()
  await stoppedInput.click()
  await page.keyboard.type('send to stopped')
  const stoppedSend = stoppedBand.getByTestId('composer-send-btn')
  await expect(stoppedSend).toBeEnabled()
  await stoppedSend.click()
  await expect(page.getByTestId('toast-container')).toContainText('该子代理已停止', { timeout: 10_000 })

  await page.getByTestId('drawer-subagent-tab-item').nth(0).click()
  await expect.poll(async () => page.getByTestId('drawer-subagent-tab-item').nth(0).getAttribute('data-active'), { timeout: 10_000 }).toBe('true')
  await expect.poll(async () => subTab.getByTestId('message-stream').innerText(), { timeout: 15_000 }).toContain('subagent reply')
  // 切回后模型切换回执仍在（非乐观假象）：标签 faux-1-c + 覆盖徽标
  await expect(page.getByTestId('subagent-model-trigger')).toContainText(/faux 1 c|faux-1-c/i, { timeout: 10_000 })
  await expect(page.getByTestId('subagent-override-badge')).toBeVisible()

  for (let remaining = 2; remaining > 0; remaining--) {
    await expect.poll(async () => page.getByTestId('drawer-subagent-tab-close').count(), { timeout: 10_000 }).toBe(remaining)
    await page.getByTestId('drawer-subagent-tab-close').first().click()
  }
  await expect(page.getByTestId('drawer-subagent-empty')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('drawer-subagent-tab-strip')).toBeVisible()
  await expect(page.getByTestId('drawer-subagent-tab-item')).toHaveCount(0)
  await expect(page.getByTestId('drawer-subagent-empty')).toContainText('未选中子代理')
  await expect(page.getByTestId('drawer-subagent-empty')).toContainText('点击对话中的子代理块查看详情')
  // 空态时抽屉仍打开（关空不关抽屉）
  await expect(page.getByTestId('drawer-panel')).toBeVisible()
  const reopen = page.getByTestId('drawer-subagent-reopen')
  await expect(reopen).toBeVisible({ timeout: 10_000 })
  await expect(reopen).toContainText('重新打开')
  await reopen.click()
  await expect.poll(async () => page.getByTestId('drawer-subagent-tab-item').count(), { timeout: 10_000 }).toBe(1)
  await expect(page.getByTestId('drawer-subagent-empty')).toHaveCount(0)
  await expect(subTab.getByTestId('message-stream')).toBeVisible({ timeout: 10_000 })

}


// ══════════════════════════════════════════════════════════════════════════════
// T5 — 计划产物 / 后台命令 / 旁路提问
// ══════════════════════════════════════════════════════════════════════════════

test('T5 后台命令面板与两段式终止、计划产物 tab/meta/修订中/划选评论、旁路提问 chip/快照/新建/空态', async () => {
  test.setTimeout(240_000)
  const cwd = makeTempDir('taiji-drawer-t5cwd-')
  const cwdReal = fs.realpathSync(cwd)
  const planDir = path.join(cwdReal, '.tmp', 'plans', 'drawer-restyle')
  const writeDesign = `mkdir -p '${planDir}' && printf '# 设计文档\\n\\n设计文档正文段落\\n' > '${planDir}/design.md'`
  const writeImpl = `printf '# 实现计划\\n\\n实现计划正文\\n' > '${planDir}/impl-plan.md'`
  const bgCmd = `head -c 40000 /dev/zero | tr '\\0' 'x'; printf '\\n✓ pass one\\nFAIL bad line\\n$ echo hi\\n> hint line\\nRUN v1.0\\nTests 1 passed\\n'; sleep 60`
  const mainSteps = [
    { toolCalls: [{ name: 'plan', args: { action: 'enter', requirement: 'Drawer Restyle' } }] },
    { toolCalls: [{ name: 'bash', args: { command: writeDesign } }] },
    { toolCalls: [{ name: 'plan', args: { action: 'register-doc', fileName: 'design.md', sourceSkill: 'refactoring-ui' } }] },
    { toolCalls: [{ name: 'bash', args: { command: writeImpl } }] },
    { toolCalls: [{ name: 'plan', args: { action: 'register-doc', fileName: 'impl-plan.md', sourceSkill: 'refactoring-ui' } }] },
    { toolCalls: [{ name: 'plan', args: { action: 'submit-review', selfReview: 'self review text' } }] },
    { text: 'revising ack' },
    { toolCalls: [{ name: 'bash', args: { command: bgCmd, background: true } }] },
    { text: 'bg started' },
  ]
  const { app, page, port, cleanup } = await launchDrawerApp(mainSteps)
  let listen: { ws: { close: () => void }; events: WsFrame[] } | undefined
  let sessionIdForCleanup = ''
  try {
    await expect(page).toHaveTitle(/太极/)
    await focusAppWindow(app, page)
    const { sessionId } = await createSession(port, cwd, 'drawer-t5')
    sessionIdForCleanup = sessionId
    await activateSession(page, sessionId, 'drawer-t5')
    listen = await openListenWs(port, sessionId)

    // ── ① 计划产物：enter → 写文档 → register-doc ×2 → submit-review → 审阅条 ──
    const sendBase = listen.events.filter((e) => e.type === 'message.complete').length
    const sendReply = await wsRoundTrip(port, { type: 'message.send', id: 't5-go', payload: { sessionId, content: 'go plan' } }, 't5-go', 30_000)
    expect(sendReply.type).not.toBe('error')
    await expect(page.getByTestId('plan-review-bar')).toBeVisible({ timeout: 20_000 })
    // plan 自动开抽屉 + plan 一级 tab
    await ensureDrawerOpen(page)
    await selectDrawerTab(page, 'plan')
    const planPanel = page.getByTestId('plan-docs-panel')
    await expect(planPanel).toBeVisible({ timeout: 10_000 })

    // 二级 tab：条 44 / 项 30 / mono 12 / 圆角 6 / 文件名+vN / 无关闭叉
    const planTabsInfo = await page.evaluate(() => {
      const strip = document.querySelector('[data-testid="plan-docs-tabs"]')!
      const tabs = Array.from(document.querySelectorAll('[data-testid="plan-docs-tab"]'))
      const t = tabs[0]
      const cs = getComputedStyle(t)
      const scs = getComputedStyle(strip)
      return {
        stripH: strip.getBoundingClientRect().height,
        stripBorder: scs.borderBottomWidth,
        count: tabs.length,
        texts: tabs.map((el) => (el as HTMLElement).innerText),
        tabH: t.getBoundingClientRect().height,
        tabRadius: cs.borderRadius,
        tabFont: cs.fontSize,
        tabMono: cs.fontFamily.toLowerCase().includes('mono'),
        versions: Array.from(document.querySelectorAll('[data-testid="plan-docs-tab-version"]')).map((e) => e.textContent),
        closeButtons: strip.querySelectorAll('button[aria-label="关闭"]').length,
      }
    })
    expect(planTabsInfo.stripH, '计划产物二级 tab 条 44px').toBeCloseTo(44, 1)
    expect(planTabsInfo.stripBorder).toBe('1px')
    expect(planTabsInfo.count).toBe(2)
    expect(planTabsInfo.texts.join('|')).toContain('design.md')
    expect(planTabsInfo.texts.join('|')).toContain('impl-plan.md')
    expect(planTabsInfo.tabH, '计划二级 tab 项 30px').toBeCloseTo(30, 1)
    expect(planTabsInfo.tabRadius).toBe('6px')
    expect(planTabsInfo.tabFont).toBe('12px')
    expect(planTabsInfo.tabMono).toBe(true)
    expect(planTabsInfo.versions).toEqual(['v1', 'v1'])
    expect(planTabsInfo.closeButtons, '计划产物 tab 无关闭叉').toBe(0)

    // meta 行（替代 phead）：来源 chip accent + 绝对路径 + 复制路径钮 28px
    await expect(page.getByTestId('plan-docs-meta')).toBeVisible()
    const designAbs = path.join(planDir, 'design.md')
    const implAbs = path.join(planDir, 'impl-plan.md')
    const skillChip = page.getByTestId('plan-docs-meta-skill')
    await expect(skillChip).toHaveText('来源 · refactoring-ui')
    const skillChipInfo = await skillChip.evaluate((el) => {
      const cs = getComputedStyle(el)
      return { color: cs.color, cls: el.className }
    })
    expect(skillChipInfo.cls).toContain('bg-accent-soft')
    expect(skillChipInfo.color).toBe(C.accent)
    await expect(page.getByTestId('plan-docs-meta-path')).toHaveText(designAbs)
    await expect(page.getByTestId('plan-docs-meta-path')).toHaveAttribute('title', designAbs)
    const metaPathFont = await getComputed(page, 'plan-docs-meta-path', 'font-size')
    expect(metaPathFont).toBe('12px')
    const copyPathBtn = page.getByTestId('plan-docs-meta-copy-path')
    const copyPathRect = await copyPathBtn.evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { w: r.width, h: r.height }
    })
    expect(copyPathRect.w).toBeCloseTo(28, 1)
    expect(copyPathRect.h).toBeCloseTo(28, 1)
    await copyPathBtn.click()
    await expectClipboard(app, designAbs)

    // 正文渲染 + 切 tab 重渲染正文与 meta
    await expect(page.getByTestId('plan-docs-content')).toContainText('设计文档正文')
    await page.locator('[data-testid="plan-docs-tab"]').filter({ hasText: 'impl-plan.md' }).click()
    await expect(page.getByTestId('plan-docs-meta-path')).toHaveText(implAbs)
    await expect(page.getByTestId('plan-docs-content')).toContainText('实现计划正文')
    await page.locator('[data-testid="plan-docs-tab"]').filter({ hasText: 'design.md' }).click()
    await expect(page.getByTestId('plan-docs-content')).toContainText('设计文档正文')

    // 既有划选评论保留（F36）：划选正文 → 浮条 → 添加评论 → 草稿列表
    expect(await selectTextIn(page, 'plan-docs-content-area', '设计文档正文段落'), 'plan 正文划选应命中').toBe(true)
    await expect(page.getByTestId('plan-comment-popover')).toBeVisible({ timeout: 5_000 })
    await page.getByTestId('plan-comment-trigger').click()
    await page.getByTestId('plan-comment-input').fill('请补充细节')
    await page.getByTestId('plan-comment-save').click()
    await expect(page.getByTestId('plan-comment-draft-item')).toHaveCount(1, { timeout: 5_000 })
    await expect(page.getByTestId('plan-comment-drafts')).toContainText('请补充细节')

    // 提交修订 → revise 边落 planning（8→5 领域收窄：revising 不再是用户可见独立态，
    // 无修订中专属 UI——审阅条不外显、无 tab 修订点/meta chip）
    const reviseBase = listen.events.filter((e) => e.type === 'message.complete').length
    await page.getByTestId('plan-review-revise').click()
    await expect(page.getByTestId('plan-review-bar')).toHaveCount(0, { timeout: 10_000 })
    await expect.poll(async () => {
      const reply = await wsRoundTrip(port, { type: 'session.getPlanState', id: 't5-plan', payload: { sessionId } }, 't5-plan')
      return (reply.payload?.planState as { state?: string } | undefined)?.state
    }, { timeout: 10_000 }).toBe('planning')
    // 修订 steer 回合收尾
    await waitForCondition(() => listen!.events.filter((e) => e.type === 'message.complete').length > reviseBase, 30_000)
    expect(listen.events.filter((e) => e.type === 'message.complete').length).toBeGreaterThan(sendBase)

    // ── ② 后台命令：真实 background bash 任务（>32KB 截断 + 逐行着色 + 两段式终止）──
    await verifyBackgroundCommandPanel(page, port, sessionId, listen!)
    // ── ③ 旁路提问：无线程空态（composer 隐藏）→ 新建线程（toast/聚焦/快照 chip）→ 新建第二个 ──
    await ensureDrawerClosed(page)
    await page.getByTestId('composer-btw-button').click()
    await expect(page.getByTestId('drawer-tab-btw')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    await expect(page.getByTestId('btw-empty')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('btw-empty')).toContainText('还没有旁路线')
    await expect(page.getByTestId('btw-empty')).toContainText('点「新建提问」，带着主对话当前进度开问。')
    await expect(page.getByTestId('btw-composer')).toHaveCount(0)
    await expect(page.getByTestId('btw-new-thread')).toHaveCount(0)
    await page.getByTestId('btw-empty-new').click()
    const chip = page.getByTestId('btw-thread-chip')
    await expect(chip).toHaveCount(1, { timeout: 15_000 })
    await expect(chip.first()).toContainText('btw-1')
    await expect(page.getByTestId('toast-container')).toContainText('已新建旁路线 btw-1', { timeout: 5_000 })
    await expect(page.getByTestId('btw-composer')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('btw-fork-pill')).toContainText('已含主对话快照')
    const focusedInComposer = await page.evaluate(() => {
      const active = document.activeElement
      return !!active && !!active.closest('[data-testid="btw-composer"]')
    })
    expect(focusedInComposer, '新建旁路线后聚焦输入框').toBe(true)
    // G4 统一二级 tab 范式：条 44 / 项 30 / mono 12 / 圆角 6 / 新建钮 28px
    const btwBarInfo = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="btw-thread-bar"]')!
      const c = document.querySelector('[data-testid="btw-thread-chip"]')!
      const btn = document.querySelector('[data-testid="btw-new-thread"]')!
      const ccs = getComputedStyle(c)
      return {
        barH: bar.getBoundingClientRect().height,
        chipH: c.getBoundingClientRect().height,
        chipRadius: ccs.borderRadius,
        chipFont: ccs.fontSize,
        chipMono: ccs.fontFamily.toLowerCase().includes('mono'),
        newBtnH: btn.getBoundingClientRect().height,
        newBtnW: btn.getBoundingClientRect().width,
      }
    })
    expect(btwBarInfo.barH).toBeCloseTo(44, 1)
    expect(btwBarInfo.chipH).toBeCloseTo(30, 1)
    expect(btwBarInfo.chipRadius).toBe('6px')
    expect(btwBarInfo.chipFont).toBe('12px')
    expect(btwBarInfo.chipMono).toBe(true)
    expect(btwBarInfo.newBtnH, '新建提问钮 28px').toBeCloseTo(28, 1)
    // composer：附件/引用/技能入口 + 模型触发器 + 发送；无 btw/subagent/workflow 递归入口
    const btwComposer = page.getByTestId('btw-composer')
    await expect(btwComposer.locator('[data-testid="composer-box"]')).toBeVisible()
    await expect(btwComposer.locator('[data-testid="composer-send-btn"]')).toBeVisible()
    await expect(btwComposer.locator('[data-testid="composer-btw-button"]')).toHaveCount(0)
    expect(await btwComposer.locator('button').count()).toBeGreaterThan(2)
    // 新建第二个线程：追加 + 激活 + toast + 聚焦
    await page.getByTestId('btw-new-thread').click()
    await expect(page.getByTestId('btw-thread-chip')).toHaveCount(2, { timeout: 15_000 })
    await expect(page.getByTestId('toast-container')).toContainText('已新建旁路线 btw-2', { timeout: 5_000 })
    const chipStates = await page.getByTestId('btw-thread-chip').evaluateAll((els) => els.map((el) => ({ text: el.textContent ?? '', selected: el.getAttribute('aria-selected') })))
    expect(chipStates[1].selected).toBe('true')
    expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="btw-composer"]'))).toBe(true)

    // ── ④ 计划产物空态（新会话无计划状态）──
    const cwd2 = makeTempDir('taiji-drawer-t5cwd2-')
    try {
      await ensureDrawerClosed(page)
      const { sessionId: sid2 } = await createSession(port, cwd2, 'drawer-t5-empty')
      await activateSession(page, sid2, 'drawer-t5-empty')
      await ensureDrawerOpen(page)
      await selectDrawerTab(page, 'plan')
      await expect(page.getByTestId('plan-docs-empty')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('plan-docs-empty')).toContainText('暂无计划产物')
      await expect(page.getByTestId('plan-docs-empty')).toContainText('输入 /plan 开始规划，agent 产出的文档会显示在这里')
    } finally {
      rmrf(cwd2)
    }

  } finally {
    // 清理后台任务（避免测试遗留 sleep 进程）
    await killRunningBackgroundTasks(port, sessionIdForCleanup, 't5')
    listen?.ws.close()
    await cleanup()
    rmrf(cwd)
  }
})
/** T5 节：真实 background bash 任务（>32KB 截断 + 逐行着色 + 两段式终止 + 终止后 UI/文件收尾）。 */
async function verifyBackgroundCommandPanel(page: Page, port: number, sessionId: string, listen: DrawerListen): Promise<void> {
  // ── ② 后台命令：真实 background bash 任务（>32KB 截断 + 逐行着色 + 两段式终止）──
  await ensureDrawerClosed(page)
  const bgBase = listen.events.filter((e) => e.type === 'message.complete').length
  await wsRoundTrip(port, { type: 'message.send', id: 't5-bg', payload: { sessionId, content: 'start bg' } }, 't5-bg', 30_000)
  await waitForCondition(() => listen!.events.filter((e) => e.type === 'message.complete').length > bgBase, 30_000)
  // 等任务登记（真实 backgroundTask.list RPC）
  const task = await waitForCondition(async () => {
    const reply = await wsRoundTrip(port, { type: 'backgroundTask.list', id: 't5-bglist', payload: { sessionId } }, 't5-bglist')
    const tasks = (reply.payload?.tasks as Array<Record<string, unknown>> | undefined) ?? []
    return tasks.find((t) => String(t.command ?? '').includes('head -c 40000')) ?? undefined
  }, 20_000) as unknown as Record<string, unknown>
  const taskId = String(task.taskId)
  expect(task.state).toBe('running')
  await ensureDrawerClosed(page)
  const bashTrayBtn = page.locator('[data-testid="tray-builtin-button"][data-kind="bash"]')
  await expect(bashTrayBtn).toBeVisible({ timeout: 10_000 })
  await bashTrayBtn.click()
  const trayRow = page.getByTestId('tray-bash-row').first()
  await expect(trayRow).toBeVisible({ timeout: 5_000 })
  await trayRow.click()
  await expect(page.getByTestId('drawer-tab-bashTask')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
  await expect(page.getByTestId('bash-task-detail')).toBeVisible({ timeout: 10_000 })

  // phead：44px（--panel-head-h 方案 C 调值）/ 运行中 accent 软底 + 脉冲点 / 任务 ID mono 12 / 不重复「后台命令」标题
  const pheadInfo = await page.evaluate(() => {
    const phead = document.querySelector('[data-testid="bash-task-phead"]')!
    const pill = document.querySelector('[data-testid="bash-task-status-pill"]')!
    const dot = document.querySelector('[data-testid="bash-task-status-dot"]')!
    const tid = document.querySelector('[data-testid="bash-task-meta-taskid"]')!
    return {
      h: phead.getBoundingClientRect().height,
      pillText: (pill.textContent ?? '').trim(),
      pillCls: pill.className,
      pillColor: getComputedStyle(pill).color,
      dotCls: dot.className,
      dotW: dot.getBoundingClientRect().width,
      tidText: (tid.textContent ?? '').trim(),
      tidFont: getComputedStyle(tid).fontSize,
      detailText: document.querySelector('[data-testid="bash-task-detail"]')!.textContent ?? '',
    }
  })
  expect(pheadInfo.h, 'phead 44px（--panel-head-h，方案 C 调值）').toBeCloseTo(44, 1)
  expect(pheadInfo.pillText).toBe('运行中')
  expect(pheadInfo.pillCls).toContain('bg-accent-soft')
  expect(pheadInfo.pillColor).toBe(C.accent)
  expect(pheadInfo.dotCls).toContain('animate-pulse-dot')
  expect(pheadInfo.dotCls).toContain('bg-accent')
  expect(pheadInfo.tidText).toBe(taskId)
  expect(pheadInfo.tidFont).toBe('12px')
  expect(pheadInfo.detailText).not.toContain('后台命令')

  // 命令卡 + 2×3 kv-grid + 输出终端卡（截断提示/路径行/逐行着色/bg-stage）+ 底部状态行
  await expect(page.getByTestId('bash-task-command-card')).toContainText('命令')
  await expect(page.getByTestId('bash-task-command')).toContainText('head -c 40000')
  const kvCells = await page.getByTestId('bash-task-kv-grid').locator(':scope > div').count()
  expect(kvCells).toBe(6)
  await expect(page.getByTestId('bash-task-meta-pid')).toContainText(/^pid \d+$/)
  await expect(page.getByTestId('bash-task-meta-started')).toHaveText(/^\d{2}:\d{2}:\d{2}$/)
  await expect(page.getByTestId('bash-task-meta-duration')).toHaveText(/^\d{2}:\d{2}(:\d{2})?$/)
  await expect(page.getByTestId('bash-task-meta-exit')).toContainText('—')
  await expect(page.getByTestId('bash-task-meta-reason')).toHaveText('—')
  const outputCard = page.getByTestId('bash-task-output-card')
  await expect(outputCard).toBeVisible()
  const outputCardBg = await outputCard.evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(outputCardBg, '输出终端卡背景 --bg-stage').toBe(C.bgStage)
  await expect(page.getByTestId('bash-task-output-truncated')).toHaveText('输出超过 32KB，仅显示尾部', { timeout: 15_000 })
  await expect(page.getByTestId('bash-task-output-scope')).toHaveText('仅显示尾部')
  await expect(page.getByTestId('bash-task-output-file-row')).toBeVisible()
  await expect(page.getByTestId('bash-task-output-file')).toHaveText(String(task.outputFile))
  // 逐行着色（按文本节点；无 ANSI 转义残留）
  await expect.poll(() => page.getByTestId('bash-task-output-line').count(), { timeout: 15_000 }).toBeGreaterThan(5)
  const lines = await page.getByTestId('bash-task-output-line').evaluateAll((els) => els.map((el) => {
    const cs = getComputedStyle(el)
    return { text: el.textContent ?? '', color: cs.color, weight: cs.fontWeight }
  }))
  const lineOf = (substr: string) => lines.find((l) => l.text.includes(substr))
  const okLine = lineOf('✓ pass one')
  const errLine = lineOf('FAIL bad line')
  const cmdLine = lineOf('$ echo hi')
  const hintLine = lineOf('> hint line')
  const sumLine = lineOf('RUN v1.0')
  const sumLine2 = lineOf('Tests 1 passed')
  expect(okLine?.color, '✓ 行 success').toBe(C.success)
  expect(errLine?.color, 'FAIL 行 danger').toBe(C.danger)
  expect(cmdLine?.color, '$ 行 accent').toBe(C.accent)
  expect(hintLine?.color, '> 行 dim').toBe(C.neutralDim)
  expect(Number(sumLine?.weight), '汇总行加粗').toBeGreaterThanOrEqual(600)
  expect(Number(sumLine2?.weight)).toBeGreaterThanOrEqual(600)
  expect(lines.map((l) => l.text).join('\n')).not.toMatch(/\u001b\[/)
  await expect(page.getByTestId('bash-task-output-line').filter({ hasText: '^C' })).toHaveCount(0)
  await expect(page.getByTestId('bash-task-output-line').filter({ hasText: '进程已终止' })).toHaveCount(0)

  // 底部状态行 + 两段式终止
  await expect(page.getByTestId('bash-task-foot-text')).toHaveText('输出跟随文件尾部')
  const killBtn = page.getByTestId('bash-task-kill')
  await expect(killBtn).toBeVisible()
  const linesBeforeKill = lines.map((l) => l.text)
  await killBtn.click()
  const armed = await page.evaluate(() => {
    const b = document.querySelector('[data-testid="bash-task-kill"]')!
    return {
      text: (b.textContent ?? '').trim(),
      cls: b.className,
      focused: document.activeElement === b,
      foot: document.querySelector('[data-testid="bash-task-foot-text"]')?.textContent ?? '',
    }
  })
  expect(armed.text).toBe('确认终止')
  expect(armed.cls).toContain('bg-danger-soft')
  expect(armed.cls).toContain('text-danger')
  expect(armed.focused, '首点确认后聚焦确认按钮').toBe(true)
  expect(armed.foot).toBe('再次点击确认终止该后台命令')
  // 未终止（仍 running）
  const stillRunning = await wsRoundTrip(port, { type: 'backgroundTask.list', id: 't5-bgcheck', payload: { sessionId } }, 't5-bgcheck')
  const runningTask = ((stillRunning.payload?.tasks as Array<Record<string, unknown>>) ?? []).find((t) => t.taskId === taskId)
  expect(runningTask?.state).toBe('running')
  // 二次点击 → 终止（runtime 侧 exited；UI 应跟随回执）
  await killBtn.click()
  await expect(page.getByTestId('toast-container')).toContainText('已终止后台命令', { timeout: 10_000 })
  await waitForCondition(async () => {
    const reply = await wsRoundTrip(port, { type: 'backgroundTask.list', id: 't5-bgend', payload: { sessionId } }, 't5-bgend')
    const list = (reply.payload?.tasks as Array<Record<string, unknown>>) ?? []
    const hit = list.find((t) => t.taskId === taskId)
    return hit?.state === 'exited' ? hit : undefined
  }, 15_000)
  await expect.poll(async () => {
    const info = await page.evaluate(() => ({
      pill: (document.querySelector('[data-testid="bash-task-status-pill"]')?.textContent ?? '').trim(),
      exit: (document.querySelector('[data-testid="bash-task-meta-exit"]')?.textContent ?? '').trim(),
      reason: (document.querySelector('[data-testid="bash-task-meta-reason"]')?.textContent ?? '').trim(),
      foot: (document.querySelector('[data-testid="bash-task-foot-text"]')?.textContent ?? '').trim(),
      killCount: document.querySelectorAll('[data-testid="bash-task-kill"]').length,
    }))
    return info
  }, { timeout: 3000 }).toMatchObject({ pill: '已结束' }).catch(() => undefined)
  const endedUi = await page.evaluate(() => {
    const pill = document.querySelector('[data-testid="bash-task-status-pill"]')!
    const pcs = getComputedStyle(pill)
    return {
      pillText: (pill.textContent ?? '').trim(),
      pillCls: pill.className,
      pillColor: pcs.color,
      exit: (document.querySelector('[data-testid="bash-task-meta-exit"]')?.textContent ?? '').trim(),
      reason: (document.querySelector('[data-testid="bash-task-meta-reason"]')?.textContent ?? '').trim(),
      foot: (document.querySelector('[data-testid="bash-task-foot-text"]')?.textContent ?? '').trim(),
      killCount: document.querySelectorAll('[data-testid="bash-task-kill"]').length,
    }
  })
  expect.soft(endedUi.pillText, '终止后状态改「已结束」').toBe('已结束')
  expect.soft(endedUi.pillCls, '已结束 pill = surface-hover 底').toContain('bg-surface-hover')
  expect.soft(endedUi.pillColor).toBe(C.neutralMid)
  expect.soft(endedUi.exit, '退出码显示 —').toContain('—')
  expect.soft(endedUi.exit).not.toMatch(/exit \d+/)
  expect.soft(endedUi.reason, '终止原因 = 手动终止').toBe('手动终止')
  expect.soft(endedUi.foot, '底部「任务已结束 · 手动终止」').toBe('任务已结束 · 手动终止')
  expect.soft(endedUi.killCount, '结束后终止按钮消失').toBe(0)
  const linesAfterKill = await page.getByTestId('bash-task-output-line').evaluateAll((els) => els.map((el) => el.textContent ?? ''))
  expect(linesAfterKill, '终止后不向输出文件追写追加行').toEqual(linesBeforeKill)

}


// ══════════════════════════════════════════════════════════════════════════════
// T6 — Composer 密度 / 模型弹层三处统一 / 减少动效与焦点 / 外壳保持 / F36 回归
// ══════════════════════════════════════════════════════════════════════════════

interface ComposerSnapshot { // oe-exempt:20261217:framework:e2e 密度/模型弹层快照形状（单 spec 消费契约）
  fit: string | null
  left: string | null
  metrics: string | null
  mt: string | null
  anchorProtected: boolean
  flexWrap: string
  barHeight: number
  barScrollW: number
  barClientW: number
  modelText: string | null
  modelHasTruncate: boolean
  aggModel: boolean
  metricsAgg: boolean
  addBtn: boolean
  btwBtn: boolean
  sendBtn: boolean
}

async function readComposer(page: Page): Promise<ComposerSnapshot> {
  return page.evaluate(() => {
    const bar = document.querySelector('[data-testid="composer-bar"]') as HTMLElement | null
    if (!bar) throw new Error('composer-bar missing')
    const cs = getComputedStyle(bar)
    const trigger = bar.querySelector('[title="切换模型"]') as HTMLElement | null
    const leftCluster = bar.querySelector('[data-composer-cluster="left"]') as HTMLElement | null
    const rightCluster = bar.querySelector('[data-composer-cluster="right"]') as HTMLElement | null
    const overflow = Math.max(
      (leftCluster?.scrollWidth ?? 0) > (leftCluster?.clientWidth ?? 0) + 1 ? 1 : 0,
      (rightCluster?.scrollWidth ?? 0) > (rightCluster?.clientWidth ?? 0) + 1 ? 1 : 0,
    )
    return {
      fit: bar.getAttribute('data-fit'),
      left: bar.getAttribute('data-slot-left-cluster'),
      metrics: bar.getAttribute('data-slot-metrics'),
      mt: bar.getAttribute('data-slot-model-thinking'),
      anchorProtected: bar.getAttribute('data-anchor-protected') === 'true',
      flexWrap: cs.flexWrap,
      barHeight: bar.getBoundingClientRect().height,
      barScrollW: bar.scrollWidth + overflow,
      barClientW: bar.clientWidth,
      modelText: trigger ? (trigger.textContent ?? '').trim() : null,
      modelHasTruncate: trigger ? !!trigger.querySelector('[class*="truncate"]') : false,
      aggModel: !!bar.querySelector('[data-testid="composer-model-thinking-aggregate"]'),
      metricsAgg: !!bar.querySelector('[data-testid="composer-metrics-aggregate"]'),
      addBtn: !!bar.querySelector('button[aria-label^="添加内容"]'),
      btwBtn: !!bar.querySelector('[data-testid="composer-btw-button"]'),
      sendBtn: !!bar.querySelector('[data-testid="composer-send-btn"]'),
    }
  })
}

async function settleComposer(page: Page): Promise<ComposerSnapshot> {
  let prev = ''
  await expect.poll(async () => {
    const current = JSON.stringify(await readComposer(page))
    const stable = prev !== '' && current === prev
    prev = current
    return stable
  }, { timeout: 6_000, intervals: [60] }).toBe(true)
  return readComposer(page)
}

type DensitySnapshot = { width: number; snap: ComposerSnapshot }

/** T6 ⑤：外壳保持（PanelHeader 40px / --content-max-w / drawer 百分比宽度 / 关闭焦点回 composer）。 */
async function verifyShellContract(page: Page): Promise<void> {
  // ── ⑤ F33/F34 外壳保持：PanelHeader 40px + drawer 初始关闭 / 百分比宽度 / 开合控制态 ──
  const headerInfo = await page.evaluate(() => {
    const header = Array.from(document.querySelectorAll('header')).find((h) => Math.round(h.getBoundingClientRect().height) === 40)
    if (!header) return null
    const cs = getComputedStyle(header)
    return { h: header.getBoundingClientRect().height, borderBottom: cs.borderBottomWidth }
  })
  expect(headerInfo?.h, 'PanelHeader 40px').toBeCloseTo(40, 1)
  expect(headerInfo?.borderBottom).toBe('1px')
  const contentMaxW = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--content-max-w').trim())
  expect(contentMaxW).toBe('min(720px, 100%)')
  await expect(page.getByTestId('drawer-panel')).toHaveCount(0)
  await ensureDrawerOpen(page)
  const drawerWidthInfo = await page.evaluate(() => {
    const area = document.querySelector('[data-testid="drawer-area"]') as HTMLElement
    const handle = document.querySelector('[data-testid="drawer-resize-handle"]')!
    return { styleWidth: area.style.width, role: handle.getAttribute('role'), valueNow: handle.getAttribute('aria-valuenow') }
  })
  expect(drawerWidthInfo.styleWidth, '抽屉宽度百分比控制（默认 50%）').toBe('50%')
  expect(drawerWidthInfo.role).toBe('separator')
  expect(drawerWidthInfo.valueNow).toBe('50')
  // 抽屉关闭焦点回 composer（focusComposer 契约）
  await page.getByTestId('drawer-tab-git').click()
  await page.getByTestId('drawer-close').click()
  await expect(page.getByTestId('drawer-panel')).toHaveCount(0)
  const focusAfterClose = await page.evaluate(() => {
    const active = document.activeElement
    return { inComposer: !!active?.closest('[data-testid="composer-box"]'), contentEditable: active?.getAttribute('contenteditable') }
  })
  expect(focusAfterClose.inComposer, '抽屉关闭焦点回 composer').toBe(true)
  expect(focusAfterClose.contentEditable).toBe('true')

}

/** T6 ① 前半：宽态全展开断言 + 窗口三级收窄（1040/920/800）快照采集。返回宽态完整模型名。 */
async function verifyInitialDensityAndProbeWidths(app: ElectronApplication, page: Page, snapshots: DensitySnapshot[]): Promise<{ fullModelName: string; initialBounds: { x: number; y: number; width: number; height: number } }> {
  // ── ① G15/F28 底栏密度：宽态完整模型名 → 缩窄逐级聚合（L1→L2→L3→L4 锚点保护）──
  const initialBounds = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return win.getBounds()
  })
  const initialSnap = await settleComposer(page)
  snapshots.push({ width: initialBounds.width, snap: initialSnap })
  expect(initialSnap.fit, '宽态 fit=0 全展开').toBe('0')
  expect(initialSnap.left).toBe('expanded')
  expect(initialSnap.metrics).toBe('expanded')
  expect(initialSnap.mt).toBe('expanded')
  const fullModelName = initialSnap.modelText ?? ''
  expect(fullModelName, '宽态模型名完整展示').toContain('Faux 1 (reasoning off)')
  expect(initialSnap.btwBtn).toBe(true)
  expect(initialSnap.addBtn).toBe(true)
  expect(initialSnap.sendBtn).toBe(true)
  // 既有指标组（F29/F30 保留）：TTFT / 速度 / 缓存 / 容量环
  await expect(page.getByTestId('genstats-ttft-value')).toBeVisible()
  await expect(page.getByTestId('genstats-cache-value')).toBeVisible()
  await expect(page.getByTestId('context-usage-ring')).toBeVisible()

  const setWindowWidth = async (width: number): Promise<ComposerSnapshot> => {
    await app.evaluate(({ BrowserWindow }, w) => {
      const win = BrowserWindow.getAllWindows()[0]
      const b = win.getBounds()
      win.setSize(w, b.height)
    }, width)
    const snap = await settleComposer(page)
    snapshots.push({ width, snap })
    return snap
  }
  for (const w of [1040, 920, 800]) {
    await setWindowWidth(w)
  }
  return { fullModelName, initialBounds }
}

/** T6 ① 中段：抽屉 resize handle 键盘逐步变宽/变窄（50%→60%→20%→48%）逐级采集密度快照。 */
async function probeDrawerResizeDensity(
  app: ElectronApplication,
  page: Page,
  snapshots: DensitySnapshot[],
  initialBounds: { x: number; y: number; width: number; height: number },
): Promise<Locator> {
  // 抽屉打开后经 resize handle 键盘逐步收窄（50% → 20%，主窗口 composer 逐步变窄）：
  // 实测溢出回路逐级收敛，观察 L1/L2/L3。
  await app.evaluate(({ BrowserWindow }, b) => {
    BrowserWindow.getAllWindows()[0].setBounds(b)
  }, initialBounds)
  await settleComposer(page)
  await ensureDrawerOpen(page)
  const handle = page.getByTestId('drawer-resize-handle')
  await handle.focus()
  // 抽屉逐步变宽（50% → 60%）：主窗口 composer 逐步变窄
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('ArrowRight')
    const pct = Number(await handle.getAttribute('aria-valuenow'))
    const snap = await settleComposer(page)
    snapshots.push({ width: pct, snap })
    if (pct >= 60) break
  }
  // 抽屉逐步变窄（60% → 20%）：宽度回升，退化逐级解除
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press('ArrowLeft')
    const pct = Number(await handle.getAttribute('aria-valuenow'))
    const snap = await settleComposer(page)
    snapshots.push({ width: pct, snap })
    if (pct <= 20) break
  }
  // 抽屉 48%（L1 观测点）下以 4px 步进收窄窗口，寻找 L2（左簇聚合）稳定窗口
  for (let i = 0; i < 40; i++) {
    const pct = Number(await handle.getAttribute('aria-valuenow'))
    if (pct >= 48) break
    await page.keyboard.press('ArrowRight')
  }
  // 若越过 48（步长 2%），回退到 48
  for (let i = 0; i < 10; i++) {
    const pct = Number(await handle.getAttribute('aria-valuenow'))
    if (pct <= 48) break
    await page.keyboard.press('ArrowLeft')
  }
  return handle
}

/** T6 ① 后段：窗口逐 px 收窄找 L2、抽屉拉满 + 窗口收窄 + 侧栏拉宽 → 最窄 L4，随后恢复各宽度并采集快照。 */
async function probeNarrowDensity(
  app: ElectronApplication,
  page: Page,
  snapshots: DensitySnapshot[],
  initialBounds: { x: number; y: number; width: number; height: number },
  handle: Locator,
): Promise<void> {
  const currentBounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())
  for (let w = currentBounds.width; w >= currentBounds.width - 80; w -= 1) {
    await app.evaluate(({ BrowserWindow }, width) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.setSize(width, win.getBounds().height)
    }, w)
    const snap = await settleComposer(page)
    snapshots.push({ width: w, snap })
  }
  await app.evaluate(({ BrowserWindow }, b) => {
    BrowserWindow.getAllWindows()[0].setBounds(b)
  }, currentBounds)
  // 抽屉恢复最大宽度（60%）+ 窗口收窄 + 侧栏拉宽到最大（480px）→ 最窄 composer（L4）
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press('ArrowRight')
    if (Number(await handle.getAttribute('aria-valuenow')) >= 60) break
  }
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setSize(980, win.getBounds().height)
  })
  await settleComposer(page)
  const sidebarHandle = page.getByTestId('sidebar-resize-handle')
  await sidebarHandle.focus()
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('ArrowRight')
    if (Number(await sidebarHandle.getAttribute('aria-valuenow')) >= 480) break
  }
  const narrowSnap = await settleComposer(page)
  snapshots.push({ width: 980, snap: narrowSnap })
  // 侧栏恢复默认宽度（282，为 16 的倍数近似：282→290 内 clamp 可接受，逐次 ArrowLeft 到 <=282）
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('ArrowLeft')
    if (Number(await sidebarHandle.getAttribute('aria-valuenow')) <= 282) break
  }
  // 恢复初始窗口 / 抽屉宽度（50%）并关闭抽屉
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('ArrowLeft')
    const pct = Number(await handle.getAttribute('aria-valuenow'))
    if (pct <= 50) break
  }
  await ensureDrawerClosed(page)
  await app.evaluate(({ BrowserWindow }, b) => {
    BrowserWindow.getAllWindows()[0].setBounds(b)
  }, initialBounds)
  await settleComposer(page)

}

/** T6 ① 判定：L1/L2/L3/L4 全 observe + 全快照 nowrap/锚点恒在/零溢出/展开态模型名完整。 */
function verifyDensityInvariants(snapshots: DensitySnapshot[], fullModelName: string): void {
  const hasL1 = snapshots.some(({ snap }) => snap.metrics === 'aggregated' && snap.left === 'expanded')
  const hasL2 = snapshots.some(({ snap }) => snap.left === 'aggregated' && snap.mt === 'expanded')
  const hasL3 = snapshots.some(({ snap }) => snap.mt === 'aggregated' && !snap.anchorProtected)
  const hasL4 = snapshots.some(({ snap }) => snap.anchorProtected && snap.metrics === 'absent' && snap.left === 'absent')
  expect(hasL1, `应观察到 L1 指标聚合（单图标）——快照：${JSON.stringify(snapshots.map((s) => [s.width, s.snap.fit, s.snap.left, s.snap.metrics, s.snap.mt, s.snap.anchorProtected]))}`).toBe(true)
  expect(hasL2, '应观察到 L2 左簇聚合').toBe(true)
  expect(hasL3, '应观察到 L3 模型+思考聚合').toBe(true)
  expect(hasL4, '应观察到 L4 锚点保护（指标/左簇隐藏）').toBe(true)
  for (const { snap, width } of snapshots) {
    expect(snap.flexWrap, `宽度 ${width}: 底栏 flex-nowrap 无换行`).toBe('nowrap')
    expect(snap.addBtn, `宽度 ${width}: + 锚点恒不退化`).toBe(true)
    expect(snap.btwBtn, `宽度 ${width}: btw 锚点恒不退化`).toBe(true)
    expect(snap.sendBtn, `宽度 ${width}: 发送锚点恒不退化`).toBe(true)
    expect(snap.barScrollW, `宽度 ${width}: 底栏内容不溢出挤压`).toBeLessThanOrEqual(snap.barClientW + 2)
    if (snap.mt === 'expanded') {
      expect(snap.modelText, `宽度 ${width}: 展开态模型名完整`).toBe(fullModelName)
      expect(snap.modelHasTruncate, `宽度 ${width}: 模型名无截断中间态`).toBe(false)
      expect(snap.aggModel).toBe(false)
    } else if (snap.mt === 'aggregated') {
      expect(snap.aggModel, `宽度 ${width}: 聚合态单图标按钮`).toBe(true)
    }
  }

}

/** T6 ②：模型触发器规格 + 真实 ModelPickerPanel 弹层规格/交互（点当前仅关/Esc/外点/键盘/搜索空态/切换回执）。 */
async function verifyModelPickerSpec(page: Page): Promise<void> {
  // ── ② G16/F31 模型弹层（真实 ModelSelectPopover/ModelPickerPanel）规格与交互 ──
  const modelTrigger = page.getByTitle('切换模型').first()
  await expect(modelTrigger).toBeVisible({ timeout: 10_000 })
  const triggerInfo = await modelTrigger.evaluate((el) => {
    const cs = getComputedStyle(el)
    const chevron = el.querySelector('svg')
    return {
      h: el.getBoundingClientRect().height,
      radius: cs.borderRadius,
      cls: el.className,
      fontSize: cs.fontSize,
      tokenXs: (() => {
        // --text-xs 计算值是 calc 表达式（非解析 px），用同域探针元素读有效 px
        const probe = document.createElement('span')
        probe.style.cssText = 'position:absolute;visibility:hidden;font-size:var(--text-xs)'
        el.parentElement!.appendChild(probe)
        const px = getComputedStyle(probe).fontSize
        probe.remove()
        return px
      })(),
      weight: cs.fontWeight,
      chevronW: chevron?.getBoundingClientRect().width,
      chevronH: chevron?.getBoundingClientRect().height,
      text: (el.textContent ?? '').trim(),
    }
  })
  expect(triggerInfo.h, '模型触发器高 28px').toBeCloseTo(28, 1)
  expect(triggerInfo.radius).toBe('4px')
  expect(triggerInfo.cls, '触发器 px-2 / rounded-xs / text-xs 类').toContain('px-2')
  expect(triggerInfo.cls).toContain('rounded-[var(--radius-xs)]')
  expect(triggerInfo.weight).toBe('600')
  // 触发器字号 12px 设计基准：实现消费 --text-xs token（分区字号档位生效，默认 chat=small→0.9）
  expect(parseFloat(triggerInfo.fontSize), '触发器字号与 --text-xs token 同源').toBeCloseTo(parseFloat(triggerInfo.tokenXs), 2)
  expect(parseFloat(triggerInfo.tokenXs), 'chat 默认字号档 small = 12px × 0.9').toBeCloseTo(12 * 0.9, 2)
  expect(triggerInfo.chevronW, 'chevron 9px').toBeCloseTo(9, 1)
  if (triggerInfo.chevronH !== undefined) expect(triggerInfo.chevronH).toBeCloseTo(9, 1)

  await modelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  const popInfo = await page.getByTestId('model-picker-panel').evaluate((panel) => {
    const content = panel.parentElement as HTMLElement
    const cs = getComputedStyle(content)
    const r = content.getBoundingClientRect()
    const trig = document.querySelector('[title="切换模型"]')!.getBoundingClientRect()
    const search = document.querySelector('[data-testid="model-picker-search"]') as HTMLElement
    const searchRow = search.parentElement as HTMLElement
    const searchRowCs = getComputedStyle(searchRow)
    const searchRowClass = searchRow.className
    const list = document.querySelector('[data-testid="model-picker-list"]') as HTMLElement
    const groupTitle = document.querySelector('[data-testid="model-picker-group-title"]') as HTMLElement
    const row = content.querySelector('[data-testid^="model-picker-item-"]') as HTMLElement
    const rowCs = row ? getComputedStyle(row) : null
    return {
      contentClass: content.className,
      minWidth: cs.minWidth,
      radius: cs.borderRadius,
      padding: cs.padding,
      width: r.width,
      right: r.right,
      bottom: r.bottom,
      trigTop: trig.top,
      trigRight: trig.right,
      searchRowPad: searchRowCs.padding,
      searchRowClass,
      searchRowBorderBottom: searchRowCs.borderBottomWidth,
      searchH: search.getBoundingClientRect().height,
      listMaxH: getComputedStyle(list).maxHeight,
      groupTitle: groupTitle
        ? {
            text: groupTitle.textContent?.trim(),
            fontSize: getComputedStyle(groupTitle).fontSize,
            letterSpacing: getComputedStyle(groupTitle).letterSpacing,
            transform: getComputedStyle(groupTitle).textTransform,
            fontFamily: getComputedStyle(groupTitle).fontFamily,
            color: getComputedStyle(groupTitle).color,
          }
        : null,
      row: row
        ? {
            h: row.getBoundingClientRect().height,
            fontSize: rowCs?.fontSize,
            paddingTop: rowCs?.paddingTop,
            paddingLeft: rowCs?.paddingLeft,
            bg: rowCs?.backgroundColor,
          }
        : null,
      activeTestId: document.activeElement?.getAttribute('data-testid'),
    }
  })
  expect(popInfo.contentClass, '弹层 min-w 190/rounded-lg/p-1').toContain('min-w-[190px]')
  expect(popInfo.contentClass).toContain('rounded-lg')
  expect(popInfo.contentClass).toContain('p-1')
  expect(popInfo.minWidth).toBe('190px')
  expect(popInfo.radius).toBe('12px')
  expect(popInfo.contentClass, '弹层 p-1 类').toContain('p-1')
  expect(popInfo.width).toBeGreaterThanOrEqual(190)
  expect(popInfo.bottom, '弹层向上开（side=top）').toBeLessThanOrEqual(popInfo.trigTop)
  expect(Math.abs(popInfo.right - popInfo.trigRight), '弹层右锚（align=end）').toBeLessThanOrEqual(2)
  expect(popInfo.searchRowBorderBottom, '搜索行 border-b hairline').toBe('1px')
  expect(popInfo.searchRowClass, '搜索行 p-1 + border-b hairline 类').toContain('p-1')
  expect(popInfo.searchRowClass).toContain('border-b')
  expect(popInfo.searchRowClass).toContain('border-hairline')
  expect(popInfo.activeTestId, '弹层打开焦点进入搜索框').toBe('model-picker-search')
  expect(popInfo.listMaxH, '列表 max-h 280px').toBe('280px')
  expect(popInfo.groupTitle?.text).toBe('faux')
  expect(popInfo.groupTitle?.fontSize).toBe('10px')
  expect(popInfo.groupTitle?.transform).toBe('uppercase')
  expect(popInfo.groupTitle?.fontFamily.toLowerCase()).toContain('mono')
  expect(popInfo.groupTitle?.color).toBe(C.neutralDim)
  expect(parseFloat(popInfo.groupTitle?.letterSpacing ?? '0')).toBeCloseTo(0.8, 1)
  expect(popInfo.row?.h, '模型行 min-h 28px').toBeGreaterThanOrEqual(28)
  expect(popInfo.row?.fontSize).toBe('12px')
  expect(popInfo.row?.paddingTop).toBe('5px')
  // 选中行 = 行尾 Check 13px（无选中底色）
  const selectedRow = page.locator('[data-testid^="model-picker-item-"]').filter({ hasText: 'Faux 1 (reasoning off)' }).first()
  const checkInfo = await selectedRow.evaluate((el) => {
    const svg = el.querySelector('svg')!
    const cs = getComputedStyle(el)
    return { checkW: svg.getBoundingClientRect().width, checkOpacity: getComputedStyle(svg).opacity, bg: cs.backgroundColor }
  })
  expect(checkInfo.checkW).toBeCloseTo(13, 1)
  expect(checkInfo.checkOpacity).toBe('1')
  expect(checkInfo.bg === 'rgba(0, 0, 0, 0)' || checkInfo.bg === 'transparent', '选中行无底色').toBe(true)
  await expect(page.getByTestId('model-picker-default-tag')).toBeVisible()
  // 点当前项仅关闭（不切换：不进入 switching 转圈，模型名不变）
  const currentModelName = (await modelTrigger.innerText()).trim()
  await page.evaluate(() => {
    const btn = document.querySelector('[title="切换模型"]')!
    const flag: Record<string, unknown> = window as unknown as Record<string, unknown>
    flag['__t6SpinnerSeen'] = false
    const observer = new MutationObserver(() => {
      if (document.querySelector('[title="切换模型"] .animate-spin')) flag['__t6SpinnerSeen'] = true
    })
    observer.observe(btn, { subtree: true, childList: true, attributes: true })
  })
  await selectedRow.click()
  await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })
  await expect.poll(async () => (await page.getByTitle('切换模型').first().innerText()).trim(), { timeout: 5_000 }).toBe(currentModelName)
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>)['__t6SpinnerSeen'] === true), '点当前项仅关闭，不应触发 switching').toBe(false)

  // Esc 关闭 + 焦点回触发器
  await modelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })
  expect(await page.evaluate(() => document.activeElement?.getAttribute('title'))).toBe('切换模型')
  // 点外部关闭
  await modelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  await page.getByTestId('panel-session-label').click()
  await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })
  // 键盘导航（G16）：Home/End 跳首尾行、ArrowDown/ArrowUp 逐行移动高亮（data-active）
  await modelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  const pickerItemIds = await page.locator('[data-testid^="model-picker-item-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid') ?? ''))
  expect(pickerItemIds.length).toBeGreaterThan(1)
  await page.keyboard.press('End')
  await expect(page.locator('[data-testid^="model-picker-item-"][data-active="true"]')).toHaveCount(1)
  await expect(page.locator('[data-testid^="model-picker-item-"][data-active="true"]')).toHaveAttribute('data-testid', pickerItemIds[pickerItemIds.length - 1]!)
  await page.keyboard.press('Home')
  await expect(page.locator('[data-testid^="model-picker-item-"][data-active="true"]')).toHaveAttribute('data-testid', pickerItemIds[0]!)
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('[data-testid^="model-picker-item-"][data-active="true"]')).toHaveAttribute('data-testid', pickerItemIds[1]!)
  await page.keyboard.press('ArrowUp')
  await expect(page.locator('[data-testid^="model-picker-item-"][data-active="true"]')).toHaveAttribute('data-testid', pickerItemIds[0]!)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })
  // 搜索无结果空态 + 键盘（Enter 选第一项并关闭）
  await modelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  await page.getByTestId('model-picker-search').fill('zzz-no-such-model')
  await expect(page.getByTestId('model-picker-empty')).toHaveText('无匹配模型')
  await page.getByTestId('model-picker-search').fill('Faux 1 B')
  await expect(page.locator('[data-testid^="model-picker-item-"]').filter({ hasText: 'Faux 1 B' })).toHaveCount(1)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('model-picker-panel'), '搜索框内 Enter 选第一项并关闭').toHaveCount(0, { timeout: 3_000 })
  // 点击切换模型（faux-1-b）→ 模型名与徽标同步
  await modelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  const itemB = page.locator('[data-testid^="model-picker-item-"]').filter({ hasText: 'Faux 1 B' }).first()
  await itemB.click()
  await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })
  await expect.poll(async () => (await page.getByTitle('切换模型').first().innerText()).trim(), { timeout: 10_000 }).toContain('Faux 1 B')
  // 切回默认模型
  await modelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  await page.locator('[data-testid^="model-picker-item-"]').filter({ hasText: 'Faux 1 (reasoning off)' }).first().click()
  await expect.poll(async () => (await page.getByTitle('切换模型').first().innerText()).trim(), { timeout: 10_000 }).toBe(currentModelName)

}

/** T6 旁路：btw composer 与主窗口同一 Composer + 真实模型弹层（无 btw 锚点 / 输入无框 / toast info 语调）。 */
async function verifyBtwComposerUniformity(page: Page): Promise<void> {
  // ── 三处 composer 统一：主窗口/旁路共用同一 Composer + 真实 ModelSelectPopover（子代理入口缺失见 T4）──
  await page.getByTestId('composer-btw-button').click()
  await ensureDrawerOpen(page)
  await page.getByTestId('btw-empty-new').click()
  const btwComposer = page.getByTestId('btw-composer')
  await expect(btwComposer).toBeVisible({ timeout: 15_000 })
  await expect(btwComposer.locator('[data-testid="composer-box"]')).toBeVisible()
  await expect(btwComposer.locator('[data-testid="composer-btw-button"]')).toHaveCount(0)
  const btwModelTrigger = btwComposer.locator('[title="切换模型"], [data-testid="composer-model-thinking-aggregate"]').first()
  await expect(btwModelTrigger).toBeVisible({ timeout: 10_000 })
  await btwModelTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })
  // 抽屉输入无框（input focus-visible 无 outline/box-shadow）
  const btwInput = btwComposer.locator('[contenteditable="true"]').first()
  await btwInput.click()
  const inputFocus = await btwInput.evaluate((el) => {
    const cs = getComputedStyle(el)
    return { outline: cs.outlineStyle, shadow: cs.boxShadow }
  })
  expect(inputFocus.outline === 'none' || inputFocus.shadow === 'none', '抽屉输入聚焦无框').toBe(true)
  // 旁路 composer 无 subagent/workflow 入口迹象（-）
  expect(await btwComposer.locator('[data-testid="composer-btw-button"]').count()).toBe(0)
  // toast 三语调呈现（info 实测：中性边框 + 正文色）
  const toastMessage = page.locator('[data-testid^="toast-message-"]').first()
  await expect(toastMessage).toBeVisible({ timeout: 5_000 })
  const toastInfo = await toastMessage.evaluate((el) => {
    const cs = getComputedStyle(el)
    const card = el.parentElement?.parentElement
    return { color: cs.color, cardClass: card?.className ?? '' }
  })
  expect(toastInfo.color).toBe(C.neutralFg)
  expect(toastInfo.cardClass).toContain('border-border')

}

/** T6 ④：减少动效双通道（OS emulateMedia + data-reduce-motion）动画压零 + button focus-visible inset。 */
async function verifyReducedMotionChannels(page: Page): Promise<void> {
  // ── ④ G17/F32 减少动效双通道 + focus-visible inset 1px --border-strong ──
  const slotAnim = async (): Promise<{ anim: string; transition: string }> => {
    return page.evaluate(() => {
      const slot = document.querySelector('[data-testid="drawer-panel-slot"]') as HTMLElement
      const header = document.querySelector('[data-testid="drawer-panel"] > div') as HTMLElement
      const scs = slot ? getComputedStyle(slot) : null
      const hcs = header ? getComputedStyle(header) : null
      return { anim: scs?.animationDuration ?? '', transition: hcs?.transitionDuration ?? '' }
    })
  }
  // 触发面板方向滑入动画类（切 tab）
  await page.getByTestId('drawer-tab-git').click()
  await page.getByTestId('drawer-tab-files').click()
  const toMs = (v: string): number => (v.endsWith('ms') ? parseFloat(v) : parseFloat(v) * 1000)
  const normalMotion = await slotAnim()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByTestId('drawer-tab-btw').click()
  await page.getByTestId('drawer-tab-files').click()
  const reducedMedia = await slotAnim()
  expect(toMs(reducedMedia.anim), `OS reduce 通道动画压至 0.001ms 级（got ${reducedMedia.anim}）`).toBeLessThan(0.02)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.evaluate(() => document.documentElement.setAttribute('data-reduce-motion', 'on'))
  await page.getByTestId('drawer-tab-btw').click()
  await page.getByTestId('drawer-tab-files').click()
  const reducedAttr = await slotAnim()
  expect(toMs(reducedAttr.anim), `应用开关通道动画压至 0.001ms 级（got ${reducedAttr.anim}）`).toBeLessThan(0.02)
  await page.evaluate(() => document.documentElement.removeAttribute('data-reduce-motion'))
  expect(normalMotion.anim).not.toBe(reducedAttr.anim)
  // button focus-visible inset 1px --border-strong + outline-none
  await page.getByTestId('drawer-tab-files').focus()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowRight')
  const focusRing = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement
    const cs = getComputedStyle(el)
    return { testid: el.getAttribute('data-testid'), shadow: cs.boxShadow, outline: cs.outlineStyle, outlineColor: cs.outlineColor }
  })
  expect(focusRing.testid, '键盘焦点落在 tab').toBe('drawer-tab-files')
  expect(focusRing.shadow, 'button focus-visible inset 1px --border-strong').toContain('inset')
  expect(focusRing.shadow).toContain('rgba(255, 255, 255, 0.13)')
  expect(
    focusRing.outline === 'none' || focusRing.outlineColor === 'rgba(0, 0, 0, 0)',
    `outline-none（Tailwind outline-none = 2px solid transparent；got ${focusRing.outline} / ${focusRing.outlineColor}）`,
  ).toBe(true)

}

/** T6 ⑥：工具调用 Markdown 渲染/源码切换 + Trace 主窗口列表回归。 */
async function verifyF36Regression(page: Page): Promise<void> {
  // ── ⑥ F36 回归：工具调用 Markdown 切换 + Trace 主窗口列表 ──
  await ensureDrawerClosed(page)
  await page.getByTestId('trace-view-toggle-chat').click()
  await expect(page.getByTestId('message-stream')).toBeVisible({ timeout: 10_000 })
  await expandTurnAggregate(page, '1')
  const aggRows = page.getByTestId('agg-tool-row')
  await expect(aggRows.first()).toBeVisible({ timeout: 10_000 })
  await aggRows.nth(0).click()
  await expect(page.getByTestId('drawer-tab-toolCall')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
  await expect(page.getByTestId('tool-call-detail')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('tool-call-detail-meta')).toContainText('read')
  await expect(page.getByTestId('tool-call-detail-md-toggle')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('tool-call-detail-markdown')).toContainText('F36 标题')
  await page.getByTestId('tool-call-detail-md-source').click()
  await expect(page.getByTestId('tool-call-detail-code')).toContainText('# F36 标题')
  await page.getByTestId('tool-call-detail-md-rendered').click()
  await expect(page.getByTestId('tool-call-detail-markdown')).toContainText('F36 markdown 正文')
  // Trace 主窗口列表回归（鼠标移开 toast 悬停区让其自动消失，避免遮挡顶栏右侧切换钮）
  await ensureDrawerClosed(page)
  await page.mouse.move(400, 400)
  await expect.poll(() => page.locator('[data-testid^="toast-message-"]').count(), { timeout: 8_000 }).toBe(0)
  await page.getByTestId('trace-view-toggle-trace').click()
  await expect(page.getByTestId('trace-list')).toBeVisible({ timeout: 10_000 })
  await expect.poll(() => page.locator('[data-testid^="trace-row-"]').count(), { timeout: 10_000 }).toBeGreaterThan(2)

}

/** T6 ⑦：对话流子代理块 → SubagentTab → 同一 Composer/密度槽位/模型弹层规格。 */
async function verifySubagentComposerUniformity(page: Page, port: number, sessionId: string, listen: DrawerListen, dataDir: string): Promise<void> {
  // ── ⑦ 子代理 composer 三处统一：真实入口（对话流 subagent 块）→ SubagentTab → 同一 Composer / 模型弹层 ──
  await page.getByTestId('trace-view-toggle-chat').click()
  await expect(page.getByTestId('message-stream')).toBeVisible({ timeout: 10_000 })
  // 主 pi 进程已加载统一队列（内存）；子代理 pi 子进程新起时读到按模型选队脚本 → 干净单步回复
  // （不带主首轮工具步骤，避免子进程再次执行后台 sleep 占用清理）。
  fs.writeFileSync(
    path.join(dataDir, 'agent', 'faux-responses.json'),
    JSON.stringify({ 'faux/faux-1-b': [{ text: 't6 sub reply' }] }),
  )
  await sendMessage(port, sessionId, listen.events, 't6 dispatch subagent', 't6-sub')
  await expandTurnAggregate(page, '2')
  const t6SubBlocks = page.getByTestId('subagent-block')
  await expect(t6SubBlocks).toHaveCount(1, { timeout: 10_000 })
  await t6SubBlocks.first().click()
  await ensureDrawerOpen(page)
  await expect(page.getByTestId('drawer-tab-subagent')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 })
  const t6SubBand = page.getByTestId('drawer-subagent-composer-band')
  await expect(t6SubBand).toBeVisible({ timeout: 10_000 })
  await expect.poll(async () => page.getByTestId('drawer-subagent-tab').getByTestId('message-stream').innerText(), { timeout: 15_000 }).toContain('t6 sub reply')
  // 同一 Composer 单源（composer-box / composer-bar 密度槽位）；子代理无 btw 锚点，+ / 发送保留
  await expect(t6SubBand.getByTestId('composer-box')).toBeVisible()
  const t6SubBar = await t6SubBand.getByTestId('composer-bar').evaluate((el) => ({
    fit: el.getAttribute('data-fit'),
    left: el.getAttribute('data-slot-left-cluster'),
    metrics: el.getAttribute('data-slot-metrics'),
    mt: el.getAttribute('data-slot-model-thinking'),
    flexWrap: getComputedStyle(el).flexWrap,
  }))
  expect(t6SubBar.fit).not.toBeNull()
  expect(t6SubBar.flexWrap, '子代理底栏 flex-nowrap').toBe('nowrap')
  expect(['expanded', 'aggregated', 'absent']).toContain(t6SubBar.mt)
  expect(await t6SubBand.locator('[data-testid="composer-btw-button"]').count()).toBe(0)
  expect(await t6SubBand.locator('[data-testid="composer-tray"]').count()).toBe(0)
  await expect(t6SubBand.getByTestId('composer-send-btn')).toBeVisible()
  // 子代理模型触发器 = 同一 PopoverTriggerButton 规格 + 同一 ModelPickerPanel 弹层
  const t6SubTrigger = page.getByTestId('subagent-model-trigger')
  await expect(t6SubTrigger).toBeVisible()
  // 与主 composer 同一密度回路：展开态 = 文本 trigger 28px，聚合态 = 单图标 trigger 30×30
  await expect(page.getByTestId('drawer-subagent-composer-band').getByTestId('composer-bar')).toHaveAttribute('data-slot-model-thinking', /expanded|aggregated/)
  const t6SubTriggerInfo = await t6SubTrigger.evaluate((el) => {
    const cs = getComputedStyle(el)
    const bar = el.closest('[data-testid="composer-bar"]')
    return {
      w: el.getBoundingClientRect().width,
      h: el.getBoundingClientRect().height,
      radius: cs.borderRadius,
      weight: cs.fontWeight,
      cls: el.className,
      mt: bar?.getAttribute('data-slot-model-thinking') ?? null,
    }
  })
  if (t6SubTriggerInfo.mt === 'aggregated') {
    expect(t6SubTriggerInfo.w, '聚合态模型 trigger 30×30').toBeCloseTo(30, 1)
    expect(t6SubTriggerInfo.h, '聚合态模型 trigger 30×30').toBeCloseTo(30, 1)
  } else {
    expect(t6SubTriggerInfo.h, '子代理模型触发器高 28px').toBeCloseTo(28, 1)
    expect(t6SubTriggerInfo.radius).toBe('4px')
    expect(t6SubTriggerInfo.weight, '模型触发器字重 600').toBe('600')
    expect(t6SubTriggerInfo.cls).toContain('px-2')
  }
  await t6SubTrigger.click()
  await expect(page.getByTestId('model-picker-panel')).toBeVisible({ timeout: 5_000 })
  const t6SubPopInfo = await page.getByTestId('model-picker-panel').evaluate((panel) => {
    const content = panel.parentElement as HTMLElement
    const cs = getComputedStyle(content)
    const search = panel.querySelector('[data-testid="model-picker-search"]') as HTMLElement
    const list = panel.querySelector('[data-testid="model-picker-list"]') as HTMLElement
    const row = panel.querySelector('[data-testid^="model-picker-item-"]') as HTMLElement
    return {
      contentClass: content.className,
      minWidth: cs.minWidth,
      radius: cs.borderRadius,
      padding: cs.padding,
      listMaxH: getComputedStyle(list).maxHeight,
      activeTestId: document.activeElement?.getAttribute('data-testid'),
      searchClass: search.className,
      rowH: row ? row.getBoundingClientRect().height : 0,
    }
  })
  expect(t6SubPopInfo.contentClass, '子代理弹层 p-1/rounded-lg/min-w 类').toContain('p-1')
  expect(t6SubPopInfo.contentClass).toContain('rounded-lg')
  expect(t6SubPopInfo.minWidth, '子代理弹层 min-w 190px').toBe('190px')
  expect(t6SubPopInfo.radius).toBe('12px')
  expect(t6SubPopInfo.listMaxH).toBe('280px')
  expect(t6SubPopInfo.activeTestId, '子代理弹层搜索框聚焦').toBe('model-picker-search')
  expect(t6SubPopInfo.searchClass).toContain('h-7')
  expect(t6SubPopInfo.rowH, '子代理弹层行 min-h 28px').toBeGreaterThanOrEqual(28)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('model-picker-panel')).toHaveCount(0, { timeout: 5_000 })

}

test('T6 composer 密度聚合与锚点保护、模型弹层规格与交互、减少动效/焦点、外壳与 F36 回归', async () => {
  test.setTimeout(240_000)
  const cwd = makeTempDir('taiji-drawer-t6cwd-')
  const mdPath = path.join(cwd, 'f36.md')
  fs.writeFileSync(mdPath, '# F36 标题\n\nF36 markdown 正文\n')
  // 统一队列（数组）：同一实例内后续创建旁路空白线（btw.create 的 pi 子进程无 --model argv，
  // model-keyed 对象会让 faux 扩展拒载）——主与派发子代理各自从队首消费，T6 只需子代理块入口。
  const { app, page, port, dataDir, cleanup } = await launchDrawerApp([
    { toolCalls: [
      { name: 'read', args: { path: mdPath } },
      { name: 'bash', args: { command: 'sleep 60', background: true } },
      { name: 'todo', args: { action: 'add', texts: ['t6 todo one', 't6 todo two'] } },
    ] },
    { text: 'f36 done' },
    { toolCalls: [{ name: 'subagent_start', args: { task: 't6 sub task', slug: 't6-sub', model: 'faux/faux-1-b' } }] },
    { text: 't6 subagent dispatched' },
  ])
  let listen: { ws: { close: () => void }; events: WsFrame[] } | undefined
  let sessionIdForCleanup = ''
  try {
    await expect(page).toHaveTitle(/太极/)
    await focusAppWindow(app, page)
    const { sessionId } = await createSession(port, cwd, 'drawer-t6')
    sessionIdForCleanup = sessionId
    await activateSession(page, sessionId, 'drawer-t6')
    listen = await openListenWs(port, sessionId)
    // 先发一轮（read md + 后台 bash 任务）→ 过程卡（F36 回归）+ 托盘条目（左簇实体内容：密度聚合 Level 可观察）
    await sendMessage(port, sessionId, listen.events, 'f36 please', 't6-f36')
    await expect(page.locator('[data-testid="tray-builtin-button"][data-kind="bash"]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid="tray-widget-button"][data-widget-key="todo"]')).toBeVisible({ timeout: 15_000 })

    // ── ⑤ F33/F34 外壳保持：PanelHeader 40px + drawer 初始关闭 / 百分比宽度 / 开合控制态 ──
    await verifyShellContract(page)
    // ── ① G15/F28 底栏密度：宽态完整模型名 → 缩窄逐级聚合（L1→L2→L3→L4 锚点保护）──
    const snapshots: DensitySnapshot[] = []
    const { fullModelName, initialBounds } = await verifyInitialDensityAndProbeWidths(app, page, snapshots)
    const drawerHandle = await probeDrawerResizeDensity(app, page, snapshots, initialBounds)
    await probeNarrowDensity(app, page, snapshots, initialBounds, drawerHandle)
    verifyDensityInvariants(snapshots, fullModelName)
    // ── ② G16/F31 模型弹层（真实 ModelSelectPopover/ModelPickerPanel）规格与交互 ──
    await verifyModelPickerSpec(page)
    // ── 三处 composer 统一：主窗口/旁路共用同一 Composer + 真实 ModelSelectPopover（子代理入口缺失见 T4）──
    await verifyBtwComposerUniformity(page)
    // ── ④ G17/F32 减少动效双通道 + focus-visible inset 1px --border-strong ──
    await verifyReducedMotionChannels(page)
    // ── ⑥ F36 回归：工具调用 Markdown 切换 + Trace 主窗口列表 ──
    await verifyF36Regression(page)
    // ── ⑦ 子代理 composer 三处统一：真实入口（对话流 subagent 块）→ SubagentTab → 同一 Composer / 模型弹层 ──
    await verifySubagentComposerUniformity(page, port, sessionId, listen!, dataDir)
  } finally {
    // 清理后台任务（避免测试遗留 sleep 进程）
    await killRunningBackgroundTasks(port, sessionIdForCleanup, 't6')
    listen?.ws.close()
    await cleanup()
    rmrf(cwd)
  }
})

// ── T7 子代理实时流：task pi stdout → 主 pi bridge sender（串行 chain）→ host-bridge
// subagent.raw_stdout → runtime SubagentStreamHub tee → WS（subagent.stream_chunk /
// session.subagentEntriesAppended）→ drawer 实时分帧渲染。faux 全局 tps=10（≈4 chars/token）
// 把 ≈1219 chars 长回复拉成 ≈30s 流式窗口，而主轮派发 turn 在子代理流结束前收敛——
// 中间态观察窗确定存在，不靠任何盲等。

const T7_STREAM_UNIT = 'stream-probe-frame '
const T7_STREAM_TAIL_MARK = 'STREAM-FULLY-DONE'

/** readSubagents 闭包工厂（RPC 往返 + 兜底空数组；rpcSeq 会话内递增）。 */
function makeSubagentsReader(port: number, sessionId: string): () => Promise<Array<Record<string, unknown>>> {
  let rpcSeq = 0
  return async () => {
    const id = `t7-subs-${++rpcSeq}`
    const reply = await wsRoundTrip(port, { type: 'session.getSubagents', id, payload: { sessionId } }, id, 10_000)
    return (reply.payload?.subagents as Array<Record<string, unknown>> | undefined) ?? []
  }
}

function countNonEmptyStreamChunks(events: WsFrame[]): number {
  return events.filter(
    (e) => e.type === 'subagent.stream_chunk' && typeof e.payload?.delta === 'string' && (e.payload.delta as string).length > 0,
  ).length
}

/** stdout tee 实时转发帧断言（虚拟会话 id 形态 + 抽帧时子代理仍在途）。 */
async function expectStreamChunkFrames(listen: DrawerListen | undefined, readSubagents: () => Promise<Array<Record<string, unknown>>>): Promise<void> {
  const chunkFrames = (listen?.events ?? []).filter((e) => e.type === 'subagent.stream_chunk')
  expect(String(chunkFrames[0]?.payload?.sessionId), 'stream_chunk 应挂在 subagent: 虚拟会话 id').toMatch(/^subagent:/)
  expect((await readSubagents()).find((r) => r.slug === 't7-stream')?.status, '抽帧时子代理应仍在途').toBe('running')
}

/**
 * 实时性核心观察窗（条件轮询 + deadline，非盲等）：首标记已渲染而尾哨未到 = 全文到达前
 * 已有分帧内容上屏；随后尾哨到达 = run 收敛全文完整。
 */
async function pollPartialStreamObservation(page: Page, liveStream: Locator): Promise<void> {
  let sawPartial = false
  const partialDeadline = Date.now() + 30_000
  for (;;) {
    const text = await liveStream.innerText().catch(() => '')
    const hasFull = text.includes(T7_STREAM_TAIL_MARK)
    if (!hasFull && text.includes(T7_STREAM_UNIT.trim())) sawPartial = true
    if (hasFull || Date.now() > partialDeadline) break
    await page.waitForTimeout(150)
  }
  expect(sawPartial, '全文到达前应至少观测到一次部分文本（实时分帧，非 turn 末一次性上屏）').toBe(true)
}

/** 收敛终态遥测断言：entriesAppended 至少 1 帧、主会话 id、无降级 / resync 广播。 */
function expectCleanStreamTelemetry(listen: DrawerListen | undefined, sessionId: string): void {
  const appended = (listen?.events ?? []).filter((e) => e.type === 'session.subagentEntriesAppended')
  expect(appended.length, '消息终态应推 session.subagentEntriesAppended').toBeGreaterThan(0)
  expect(String(appended[0]?.payload?.sessionId), 'entriesAppended.sessionId 应为主会话 id').toBe(sessionId)
  expect((listen?.events ?? []).filter((e) => e.type === 'session.subagentStreamDegraded').length, '正常收敛不应产生 tee 放弃降级广播').toBe(0)
  expect((listen?.events ?? []).filter((e) => e.type === 'session.subagentStreamResync').length, '正常收敛不应产生 resync 重同步广播').toBe(0)
}

test('T7 子代理实时流：running 期间 WS 分帧到达、drawer 部分文本先于全文、无降级标记', async () => {
  test.setTimeout(180_000)
  const cwd = makeTempDir('taiji-drawer-t7cwd-')
  const fullText = T7_STREAM_UNIT.repeat(Math.ceil(1200 / T7_STREAM_UNIT.length)) + T7_STREAM_TAIL_MARK
  const { app, page, port, cleanup } = await launchDrawerApp(
    {
      'faux/faux-1': [
        { toolCalls: [{ name: 'subagent_start', args: { task: 'stream the long reply', slug: 't7-stream', model: 'faux/faux-1-b' } }] },
        { text: '派发完成' },
      ],
      'faux/faux-1-b': [{ text: fullText }],
    },
    { tps: 10 },
  )
  let listen: { ws: { close: () => void }; events: WsFrame[] } | undefined
  let sessionIdForCleanup = ''
  try {
    await expect(page).toHaveTitle(/太极/)
    await focusAppWindow(app, page)
    const { sessionId } = await createSession(port, cwd, 'drawer-t7')
    sessionIdForCleanup = sessionId
    await activateSession(page, sessionId, 'drawer-t7')
    listen = await openListenWs(port, sessionId)
    await ensureDrawerOpen(page)

    // 主轮（toolCall 派发 + 收尾文本）先行收敛；子代理 faux 流窗口 ≈30s 仍开放
    await sendMessage(port, sessionId, listen.events, '派发子代理', 't7-m1')

    const readSubagents = makeSubagentsReader(port, sessionId)
    // running 判定先落定，后续帧/中间态断言全部处于子代理在途窗口内
    await expect.poll(async () => (await readSubagents()).find((r) => r.slug === 't7-stream')?.status, { timeout: 30_000 }).toBe('running')

    // stdout tee 实时转发：running 期间必有非空 delta 的 stream_chunk（非 turn 末合成）
    await expect.poll(() => countNonEmptyStreamChunks(listen?.events ?? []), { timeout: 30_000 }).toBeGreaterThan(0)
    await expectStreamChunkFrames(listen, readSubagents)

    // drawer 实时分帧：展开过程聚合 → 子代理块 → 子代理 tab message-stream
    await expandTurnAggregate(page, '1')
    const subBlocks = page.getByTestId('subagent-block')
    await expect(subBlocks).toHaveCount(1, { timeout: 10_000 })
    await subBlocks.click()
    await expect(page.getByTestId('drawer-tab-subagent')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 })
    const liveStream = page.getByTestId('drawer-subagent-tab').getByTestId('message-stream')
    await expect(liveStream).toBeVisible({ timeout: 10_000 })

    // 实时性核心断言（条件轮询 + deadline，非盲等）+ 收敛尾哨
    await pollPartialStreamObservation(page, liveStream)
    await expect(liveStream).toContainText(T7_STREAM_TAIL_MARK, { timeout: 30_000 })

    // 收敛终态：子代理 idle、主会话侧消息终态 entriesAppended 至少 1 帧、无降级标记
    await expect.poll(async () => (await readSubagents()).find((r) => r.slug === 't7-stream')?.status, { timeout: 30_000 }).toBe('idle')
    expectCleanStreamTelemetry(listen, sessionId)
  } finally {
    await killRunningBackgroundTasks(port, sessionIdForCleanup, 't7')
    listen?.ws.close()
    await cleanup()
    rmrf(cwd)
  }
})
