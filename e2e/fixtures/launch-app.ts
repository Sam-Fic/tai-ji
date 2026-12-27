/**
 * Playwright _electron launch fixture —— E2E harness 核心。
 *
 * 设计依据（见 execution-plan W0）：
 * - main entry = apps/electron/dist/main/main.cjs（vite 打包后），Electron 读 apps/electron/package.json 的 `main` 字段
 * - E2E 走构建产物 + mock 注入，env：
 *   - VITE_E2E=true → renderer 构建期注入 sample-project cwd + mock 层注入 e2eTestSession（见 renderer/vite.config.ts define）
 *   - VITE_MOCK=true → renderer mock API（不走 transport/ws-client）
 *   - TAIJI_MOCK=1 → main 跳过 runtime spawn（不起 pi 子进程）
 *   - TAIJI_E2E=1 → window-factory.ts 跳过 waitForVite 直接 loadFile 构建产物
 *   - TAIJI_AGENT_DATA_DIR → 隔离数据目录（避免污染 dev/prod 的 ~/.taiji[-dev]）
 *
 * session 注入路径：renderer mock 层（VITE_MOCK=true 时 fixtureSessions + e2eTestSession 经 buildGroups 注入）。
 * 不走 Electron IPC（main 无 session 创建通道），不起 runtime（TAIJI_MOCK=1）。
 */
import { test as base, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ELECTRON_DIR = path.join(REPO_ROOT, 'apps/electron')

// pnpm hoisted 模式（node-linker=hoisted）下 electron 包提升到 root node_modules/electron，
// 但 createRequire 需要以 workspace 子包目录为起点才能正确解析 workspace 依赖。
// 用 createRequire 在 apps/electron 上下文解析 electron 包导出的可执行文件路径
// （Node 向上查找会命中 root node_modules/electron；跨平台路径计算由 electron/index.js 负责）。
const requireFromElectronDir = createRequire(path.join(ELECTRON_DIR, 'noop.js'))
const ELECTRON_EXECUTABLE = requireFromElectronDir('electron') as string

/** renderer 产物 assets 目录（main 进程 loadFile 目标；mock/真实进程层共用同一 outDir）。 */
export const RENDERER_DIST_ASSETS = path.join(REPO_ROOT, 'apps', 'electron', 'renderer', 'dist', 'assets')

/**
 * mock 构建的标记串：mock fixture session 名（packages/core/src/transport/mock/data.ts
 * fixtureSessions 的 s4.label）。real 构建（不传 VITE_MOCK）下 mock 模块链随
 * `import.meta.env.VITE_MOCK === 'true'` 死分支摇除——实测（2026-09-16，138 个 assets/*.js）：
 * mock 构建命中 1 个文件，real 构建（VITE_E2E 传与不传两档）零命中。故本串是
 * 「当前产物是 mock 构建」的判据（而非 mock 代码是否存在）。
 */
export const MOCK_BUNDLE_MARKER = 'Promise 代码评审'

/**
 * pre-flight：确认当前 renderer 产物是 mock bundle（real 产物在场即 fail-fast）。
 *
 * 与 launch-app-real.ts 的 assertRealRendererBundle 对称。背景：两种形态共用
 * apps/electron/renderer/dist（构建期 VITE_MOCK define）。e2e globalSetup 已做形态
 * 感知构建（按 argv 请求的构建形态自动重建形态不符的产物），本 pre-flight 是运行期第二道
 * 防线（混合信号运行 / 手工重建后的形态漂移）：若 renderer 走 real transport 链路
 * （无 mock 层/无 fixture session），所有 mock spec 的 session 断言会以 30s 超时呈现，
 * 失败信号不指向恢复动作。此处把该前置条件变成带恢复命令的响亮失败。
 */
function assertMockRendererBundle(): void {
  if (!fs.existsSync(RENDERER_DIST_ASSETS)) {
    throw new Error(
      `[launch-mock] renderer 产物缺失（${RENDERER_DIST_ASSETS}）——先构建 mock bundle：` +
        'VITE_E2E=true VITE_MOCK=true pnpm run build:e2e',
    )
  }
  // assets 约 8MB / 138 个 js——逐文件 includes 约几十毫秒，launch 次数个位数，不必加缓存
  const mockAsset = fs
    .readdirSync(RENDERER_DIST_ASSETS)
    .filter((f) => f.endsWith('.js'))
    .find((f) => fs.readFileSync(path.join(RENDERER_DIST_ASSETS, f), 'utf8').includes(MOCK_BUNDLE_MARKER))
  if (!mockAsset) {
    throw new Error(
      `[launch-mock] 未检出 mock renderer bundle（assets 无 mock fixture 标记「${MOCK_BUNDLE_MARKER}」）；` +
        '当前产物疑为 real 构建（构建时未传 VITE_MOCK）。rebuild with: ' +
        'VITE_E2E=true VITE_MOCK=true pnpm run build:e2e，再重跑本 spec',
    )
  }
}

/**
 * 行为 E2E 的标准窗口几何（renderer 视口尺寸，DIP）。
 *
 * 行为 spec 按标准三栏布局（侧栏可见）编写，该布局只在窗口宽于窄窗断点
 * （renderer useNarrowWindowCollapse：matchMedia max-width = @taiji/shared NARROW_WINDOW_MAX_WIDTH_PX）
 * 时存在。窗口几何不钉死时它取决于 runner 的主屏：主进程首启默认尺寸按 workArea 比例取值、
 * 宽度下限 1000（window-state.ts defaultSizeFor，高于断点），但主屏 workArea 宽不足 1000 的
 * runner 上窗口被压进屏内仍会落入窄窗断点 → 侧栏被视口强制折叠，凡断言侧栏内元素的用例整批失败。
 * 1200×800 = 行为 spec 既有用例的验证基准几何。
 */
const E2E_WINDOW_CONTENT_SIZE = { width: 1200, height: 800 } as const

/**
 * 视口宽度的安全值：高于窄窗断点 960 并留余量。标准几何放得下时视口宽 1200；主屏更窄时视口宽
 * 取主屏宽，不低于此值即进入标准布局。
 */
const E2E_MIN_VIEWPORT_WIDTH = 1000

/**
 * 把主窗口钉到标准窗口几何，并等 renderer 视口宽达到安全值。
 *
 * 期望尺寸先按主屏 workArea 取 min。macOS 在窗口首次上屏时把窗口约束到 workArea 内（宽、高都裁，
 * 隐藏期不裁）：请求超过 workArea 的尺寸，窗口上屏前是请求值、上屏后是被裁值，任何「窗口等于
 * 某个精确尺寸」的等待都会与上屏时点竞速。先裁到放得下，上屏就不再改尺寸。
 * 时点 = firstWindow 返回后：启动期只有这一个 BrowserWindow，resize 请求落在 renderer 装载产物
 * 期间，窄窗布局不来得及呈现。走 setContentSize 而非预置 window-state.json：后者把 harness 绑到
 * 持久化文件契约上，且只对走恢复通道的主窗口生效。
 *
 * 等待条件取「视口宽 ≥ 安全值」而不是「等于裁剪后的目标」：行为 spec 依赖的前置条件只有「不窄」，
 * 高度不是任何用例的前置条件；窗口的精确尺寸由平台在上屏时决定，把等待绑在精确值上等于把前置
 * 条件绑在平台的上屏行为上。主屏窄于安全值时按主屏全让并 warn 披露（该显示器上标准布局前置条件
 * 不成立）。末尾等的是视口尺寸事实，超时属测试基建的断言语义超时。
 */
async function pinStandardWindowSize(app: ElectronApplication, page: Page): Promise<void> {
  const { target, workArea } = await app.evaluate(({ BrowserWindow, screen }, size) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) throw new Error('[launch-mock] 启动期无 BrowserWindow，无法钉死窗口几何')
    const workArea = screen.getPrimaryDisplay().workAreaSize
    const target = {
      width: Math.min(size.width, workArea.width),
      height: Math.min(size.height, workArea.height),
    }
    win.setContentSize(target.width, target.height)
    return { target, workArea }
  }, E2E_WINDOW_CONTENT_SIZE)

  if (target.width < E2E_MIN_VIEWPORT_WIDTH) {
    console.warn(
      `[launch-mock] 视口宽 ${target.width} 低于安全视口宽 ${E2E_MIN_VIEWPORT_WIDTH}（窄窗断点 960；期望 ` +
        `${E2E_WINDOW_CONTENT_SIZE.width}，主屏 workArea ${workArea.width}×${workArea.height}）：` +
        '行为 spec 的标准布局前置条件在此不成立，断言侧栏的用例会失败；换更宽的显示器运行。',
    )
  }
  await page.waitForFunction(
    (minWidth) => window.innerWidth >= minWidth,
    Math.min(target.width, E2E_MIN_VIEWPORT_WIDTH),
  )
}

/**
 * 启动 TaiJi Electron app（构建产物 + mock 模式）。
 *
 * 每次启动创建独立临时数据目录（TAIJI_AGENT_DATA_DIR），避免跨用例污染。
 * 调用方负责 close（经返回的 cleanup 或 Playwright fixture afterAll）。
 *
 * @param opts.dataDir 覆盖数据目录（默认 mkdtemp）——「main whenReady 启动期逻辑」
 *   用例需要 seed 预置 dataDir 时传入；传入后 cleanup 不删目录（由调用方管理）。
 * @returns app ElectronApplication + 首个窗口 Page + cleanup 闭包
 */
export async function launchApp(opts: { dataDir?: string } = {}): Promise<{
  app: ElectronApplication
  page: Page
  dataDir: string
  cleanup: () => Promise<void>
}> {
  assertMockRendererBundle()
  const tmpDataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-e2e-'))

  // 子进程 env：继承 process.env 后剥离 ELECTRON_RUN_AS_NODE。
  // 该变量（打包模式注入，agent bash / Electron 宿主内可见）会让 electron 二进制
  // 退化成纯 node 模式，不认 --remote-debugging-port → 全部用例 electron.launch
  // `Process failed to launch!` + `Electron: bad option: --remote-debugging-port=0`。
  // 构造性免疫该已知坑（排障记录见 docs/TROUBLESHOOTING.md「electron 层在 agent bash 里全灭」条目）。
  const childEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') childEnv[key] = value
  }
  Object.assign(childEnv, {
    // renderer 侧：mock API + E2E 注入（Vite 构建期 define 已把 sample-project cwd 打进 bundle）
    VITE_MOCK: 'true',
    VITE_E2E: 'true',
    // main 侧：跳过 runtime spawn + 跳过 Vite 轮询直接 loadFile
    TAIJI_MOCK: '1',
    TAIJI_E2E: '1',
    // 隔离数据目录，防 Chromium LevelDB LOCK 竞争 + 不污染 dev/prod
    TAIJI_AGENT_DATA_DIR: tmpDataDir,
  })
  delete childEnv.ELECTRON_RUN_AS_NODE

  const app = await electron.launch({
    // 显式指定 electron 可执行文件（hoisted 模式下在 root node_modules/electron）
    executablePath: ELECTRON_EXECUTABLE,
    // Electron 进程的 cwd 指向 apps/electron（含 package.json 的 main 字段），
    // app.getAppPath() 会解析到此处，dist/main/main.cjs + dist/preload/preload.cjs + renderer/dist 都在此树下
    cwd: ELECTRON_DIR,
    env: childEnv,
    // 用 @playwright/test 自带的 electron（node_modules/.bin/electron）；
    // 不指定 executablePath 时 _electron 默认走 playwright 解析的 electron
    // CI 额外启动参数（env 注入，如 Linux runner 的 `--no-sandbox`：无用户命名空间沙箱能力）；
    // 本地默认空，保持原参数。
    args: [
      ...(process.env.E2E_ELECTRON_EXTRA_ARGS ?? '').split(/\s+/).filter(Boolean),
      '.',
    ],
  })

  // 等待首个窗口（ready-to-show 后 BrowserWindow.show，E2E 用 firstWindow 拿渲染页）
  const page = await app.firstWindow()
  await pinStandardWindowSize(app, page)
  // 给 renderer 一点时间完成 mock 连接 + session.list 拉取（mock sleep TIMING.ack ≈ 40ms，留余量）
  await page.waitForLoadState('domcontentloaded')

  const cleanup = async (): Promise<void> => {
    try {
      await app.close()
    } finally {
      // 仅清理自建的临时目录（opts.dataDir 传入的由调用方管理）
      if (!opts.dataDir) {
        fs.rmSync(tmpDataDir, { recursive: true, force: true })
      }
    }
  }

  return { app, page, dataDir: tmpDataDir, cleanup }
}

/**
 * 扩展 Playwright test fixture：每个 test 自动启动 + 清理 Electron app。
 *
 * 用法：
 *   import { test, expect } from './fixtures/launch-app'
 *   test('xxx', async ({ electronApp, page }) => { ... })
 *
 * 每个用例独立 app 实例（Electron 不宜跨用例复用，状态隔离更可靠）。
 * worker 级 fixture 也可（app 启动慢），但 TaiJi 有大量 localStorage/sessionStorage 状态，
 * per-test 重启更安全。后续若启动成为瓶颈可改 worker fixture + beforeEach clearStorage。
 */
export const test = base.extend<{ electronApp: ElectronApplication; page: Page }>({
  electronApp: async ({}, use) => {
    const { app, cleanup } = await launchApp()
    await use(app)
    await cleanup()
  },
  // 覆盖默认 page fixture：用 Electron 的首个窗口而非独立 browser context
  page: async ({ electronApp }, use) => {
    const page = await electronApp.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await use(page)
  },
})

export { expect }
