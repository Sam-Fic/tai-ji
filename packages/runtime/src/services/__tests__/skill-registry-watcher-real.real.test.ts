/** @real-impl src/services/skill-registry.ts */
/**
 * SkillRegistry watcher 真实 fs 集成测试（real chokidar，不 mock）。
 *
 * 验证不变量：watcher 在「已 watch 的 skill 目录下新建子目录」时必须触发 rescan。
 *
 * [HISTORICAL] 背景（2026-07-27 预存 bug）：chokidar v4 移除 native fsevents 绑定，macOS 上
 * 退化为纯 Node fs.watch，对「新建子目录 / 新文件」事件不可靠（nodejs/node#52601），实测触发率
 * ~40%（flaky）。2026-08-28 复测该缺陷在当前 Node 不再复现，曾改走原生事件。
 * 2026-12-08 dev-merge 质量门证伪（coverage 插桩 + 3 worker 满并行跑全套件时 W5a/W5b 双双 12s
 * 零事件、其余 9787 用例全绿；隔离跑亚秒级全绿）——产品实现改回 darwin 轮询
 *（skill-registry.ts WATCH_OPTIONS，2026-12-08 裁决），本测试继续作为「新建子目录必触发 rescan」
 * 契约的回归检查。
 * 2026-12-09 独立复现（Node v24）：缺陷形态为「订阅静默窗」——chokidar 'ready' 后底层 fs.watch 对
 * 「watch 时已非空的目录」的后续变更整窗静默（探针矩阵：watch 后 0/50ms 变更 6/6 全丢、300ms
 * 残余 1/3 丢，空目录稳定）；'ready' 不再是充分前置。产品侧同缺陷已由 darwin 轮询（WATCH_OPTIONS）
 * 处置。本测试经 watchOptions 注入显式短轮询（usePolling + interval 50ms）——轮询的 stat 扫描只可能
 * 迟到、不可能丢事件，故原「探针 touch 握手（confirmWatcherAlive）」随注入落地退役；等待改事件驱动
 * （onChange 到达即 resolve），WATCH_DETECT_DEADLINE_MS 仅作失败兜底 deadline。断言本体不变。
 *
 * 本文件不 mock chokidar（顶层的 vi.mock('chokidar') 仅作用于 skill-registry.test.ts 同文件作用域，
 * 独立 test 文件默认走真实 chokidar），用真实磁盘 + 跨进程 spawn 创建 skill 子目录，验证 onChange 被触发。
 *
 * 集成门控（2026-10-22 单测层极端测试整治）：真实 fs.watch 事件到达在满并行下无确定性完成信号
 * （判据第三档，只能挂钟 deadline 观测），整组经 TAIJI_TEST_INTEGRATION 门控（SSOT =
 * test-guard/integration-gate.ts）——本地默认跳过，CI 与按改动范围触发时真跑；文件已登记在
 * packages/runtime/vitest.config.ts 的 INTEGRATION_TESTS（integration 受控并行尾组）。
 * 「watcher 事件 → rescan / onChange 通知」的逻辑面由 test/skill-registry.test.ts 的
 * chokidar 假 watcher 桩覆盖（U3 onChange 触发通知 / W3 补挂重扫 / D8-a 批内事件合并 rescan）。
 *
 * 运行：TAIJI_TEST_INTEGRATION=1 npx vitest run src/services/__tests__/skill-registry-watcher-real.real.test.ts
 *
 * P5 落盘（bucket B42）：源文件 test/skill-registry-watcher-real.test.ts 迁入本目标（相对路径已按目录深度重算），
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { FSWatcher } from 'chokidar'
import type { SkillInfo } from '@taiji/shared'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'

/**
 * watcher 触发检测的挂钟轮询 deadline（reviewer-D WARNING-4 加固）。
 *
 * 检测是事件驱动（亚秒级），12000ms 仅为 CI 抖动留缓冲。
 * 配合 it() timeout（30000ms）确保测试本身不会先于 deadline 超时。
 */
const WATCH_DETECT_DEADLINE_MS = 12000

/**
 * 注入 chokidar 短轮询选项：轮询（usePolling）对「新建子目录」只可能迟到、不可能丢事件
 * （fs.watch 静默窗形态见文件头），故无需探针握手即可等事件本身；50ms 间隔让事件到达亚秒级。
 */
const TEST_WATCH_OPTIONS = { usePolling: true, interval: 50, binaryInterval: 50 } as const

/**
 * 简易 scanFn：把 skill 容器目录下的子目录当作 skill 返回（每个含 SKILL.md 的子目录一项）。
 * 用于让 onChange 触发后的 globalCache 有可观察内容，不依赖真实 ConfigService 扫描逻辑。
 */
function makeScanFn(skillDir: string) {
  return async (): Promise<SkillInfo[]> => {
    let entries: string[] = []
    try {
      entries = readdirSync(skillDir, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
    } catch {
      entries = []
    }
    return entries.map(name => ({ id: name, name } as SkillInfo))
  }
}

/**
 * 跨进程创建 skill 子目录（模拟用户从 shell / Finder 创建 skill，不经 settings）。
 * 直接用 Node fs 在同进程创建也可，但跨进程更贴近真实场景且能暴露 fs.watch 的进程外事件丢失问题。
 *
 * 用 spawnSync（非 spawn）：spawn 不等待子进程完成也不跟踪 child 引用，测试失败/超时清理时
 * 子进程可能变僵尸（reviewer-D WARNING-5）。创建目录是同步操作，spawnSync 等待完成更简单可靠。
 */
function createSkillSubdir(parentDir: string, skillName: string): void {
  spawnSync('sh', ['-c', `mkdir -p ${join(parentDir, skillName)} && echo body > ${join(parentDir, skillName, 'SKILL.md')}`], { encoding: 'utf-8' })
}

/**
 * 事件驱动等待 + 失败兜底 deadline：signal（onChange 到达）先 resolve 即返回；
 * WATCH_DETECT_DEADLINE_MS 到点只判失败（不是等待窗，事件亚秒级到达）。
 */
function waitForEvent(signal: Promise<void>, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}: watcher event not arrived within ${WATCH_DETECT_DEADLINE_MS}ms`))
    }, WATCH_DETECT_DEADLINE_MS)
    signal.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

describe.skipIf(
  !INTEGRATION_TESTS_ENABLED,
)(`SkillRegistry watcher real fs (W5: 新建 skill 子目录触发 rescan)${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  let tempRoot: string
  let skillDir: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'skill-reg-w5-real-'))
    skillDir = join(tempRoot, 'skills')
    mkdirSync(skillDir, { recursive: true })
    // 预置一个已存在 skill，让 watch 初始非空
    mkdirSync(join(skillDir, 'existing-skill'), { recursive: true })
    writeFileSync(join(skillDir, 'existing-skill', 'SKILL.md'), '---\nname: existing-skill\n---\nbody\n')
  })

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('W5a: 全局 watcher 在已扫描目录下新建 skill 子目录时触发 onChange（rescan + 通知）', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const reg = new SkillRegistry({
      configStore: { getSkillPaths: () => [skillDir], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [skillDir] }) } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => ['sid-w5a'] } as never,
      _scanFn: makeScanFn(skillDir),
      watchOptions: TEST_WATCH_OPTIONS,
    } as never)
    try {
      await reg.initGlobal()
      // initGlobal 扫到 1 个 skill（existing-skill）
      expect(reg.getGlobalSkills()).toHaveLength(1)

      // 等 watcher 建立监听的确定性信号 = chokidar 'ready' 事件（初始扫描完成）。
      // [HISTORICAL] 原 300ms 墙钟余量源自 polling 时代的 first-tick baseline 竞态
      // （新建文件若先于 first-tick 落盘会被 baseline 吞掉）；原生事件路径无此竞态，
      // 'ready' 是建立监听完成的事件化形态，不再依赖墙钟余量。
      const globalWatcher = (reg as unknown as { globalWatcher: FSWatcher | null }).globalWatcher
      expect(globalWatcher, 'global watcher should be attached by initGlobal').not.toBeNull()
      await new Promise<void>((resolve, reject) => {
        globalWatcher!.once('ready', () => resolve())
        globalWatcher!.once('error', reject)
      })

      // 注册 onChange：事件到达即 resolve（等待源 = 通知本身）；events 捕获通知供断言
      const events: Array<{ scope: string; affectedSessionIds: string[] }> = []
      let signalChange!: () => void
      const changed = new Promise<void>((resolve) => { signalChange = resolve })
      reg.onChange(e => {
        events.push({ scope: e.scope, affectedSessionIds: e.affectedSessionIds })
        signalChange()
      })

      // 跨进程新建 skill 子目录（不经 settings，模拟用户直接磁盘操作）
      createSkillSubdir(skillDir, 'new-skill-w5a')

      // 等 watcher 触发（事件驱动，亚秒级）；WATCH_DETECT_DEADLINE_MS 仅作失败兜底 deadline
      await waitForEvent(changed, 'W5a global onChange')

      // 核心断言：watcher 触发了 rescan → onChange 收到 global scope 通知
      expect(events[0]).toMatchObject({ scope: 'global', affectedSessionIds: ['sid-w5a'] })
      // rescan 后 globalCache 含新 skill
      const skills = reg.getGlobalSkills()
      expect(skills.some(s => s.id === 'new-skill-w5a')).toBe(true)
    } finally {
      reg.dispose()
    }
  }, 30000)

  it('W5b: 项目 watcher 在已扫描目录下新建 skill 子目录时触发 onChange（scope=project）', async () => {
    const { SkillRegistry } = await import('../skill-registry.js')
    const cwd = mkdtempSync(join(tmpdir(), 'skill-reg-w5b-cwd-'))
    const projectSkillDir = join(cwd, '.taiji', 'skills')
    mkdirSync(projectSkillDir, { recursive: true })
    // 预置一个已存在项目 skill：让 watch 初始非空（与 W5a 对称）
    mkdirSync(join(projectSkillDir, 'existing-proj-skill'), { recursive: true })
    writeFileSync(join(projectSkillDir, 'existing-proj-skill', 'SKILL.md'), '---\nname: existing-proj-skill\n---\nbody\n')
    try {
      const reg = new SkillRegistry({
        configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
        configDir: '/cfg',
        sessionService: {
          getActiveSessionIds: () => ['sid-w5b'],
          getSessionCwd: (sid: string) => (sid === 'sid-w5b' ? cwd : undefined),
        } as never,
        _scanFn: makeScanFn(projectSkillDir),
        watchOptions: TEST_WATCH_OPTIONS,
      } as never)
      try {
        await reg.getProjectSkills(cwd)

        // 等 watcher 建立监听（同 W5a：chokidar 'ready' 事件，建立监听完成的确定性信号）
        const projectWatchers = (reg as unknown as { projectWatchers: Map<string, FSWatcher> }).projectWatchers
        const projectWatcher = projectWatchers.get(cwd)
        expect(projectWatcher, 'project watcher should be attached by getProjectSkills').toBeDefined()
        await new Promise<void>((resolve, reject) => {
          projectWatcher!.once('ready', () => resolve())
          projectWatcher!.once('error', reject)
        })

        const events: Array<{ scope: string; cwd?: string }> = []
        let signalChange!: () => void
        const changed = new Promise<void>((resolve) => { signalChange = resolve })
        reg.onChange(e => {
          events.push({ scope: e.scope, cwd: e.cwd })
          signalChange()
        })

        // 跨进程新建项目 skill 子目录
        createSkillSubdir(projectSkillDir, 'new-proj-skill')

        await waitForEvent(changed, 'W5b project onChange')

        expect(events[0]).toMatchObject({ scope: 'project', cwd })
        const skills = await reg.getProjectSkills(cwd)
        expect(skills.some(s => s.id === 'new-proj-skill')).toBe(true)
      } finally {
        reg.dispose()
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  }, 30000)
})
