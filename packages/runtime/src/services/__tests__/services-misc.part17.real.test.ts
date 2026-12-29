/** @real-impl src/infra/artifact-http.ts, src/infra/pi/pi-paths.ts, src/infra/pi/session-file-utils.ts, src/infra/system/trash.ts, src/services/artifact-service.ts, src/services/extension-filter.ts, src/services/extension-service.ts, src/services/extension-timeout-manager.ts, src/services/ports/installer.ts, src/services/skill-registry.ts, src/transport/extension-message-handler.ts, src/transport/message-broker.ts */
/**
 * services-misc 合并目标 part 17（gated 真实文件系统层，源：test/skill-registry-fallback-rescan.test.ts、
 * test/artifact-ownership-fs.test.ts、test/preset-sidecar-io.test.ts、test/extension-bundle.test.ts）。
 *
 * 机械合并产物（P5 落盘，bucket B41 part 17）；源文件保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算；各源 vi.mock 合并为文件级统一 mock（node:fs 读侧按
 * extension-filter 的目录名约定返回假 package.json，其余路径透传真实实现并计数）。
 */
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { execFileSync } from 'node:child_process'
import type { ClientMessage, ServerMessage, SkillInfo } from '@taiji/shared'
import { SkillRegistry, type SkillRegistrySessionService, type SkillScanFn } from '../skill-registry.js'
import type { BrokerServices, ClientPool } from '../../transport/message-broker.js'
import { ArtifactService } from '../artifact-service.js'
import { createArtifactHttpHandler } from '../../infra/artifact-http.js'
import {
  persistPresetBinding,
  persistProjectBinding,
  persistAgentBinding,
  readPresetBinding,
  presetSidecarPath,
  scanPiSessions,
  invalidateScanDirCache,
  _resetSessionMetaCacheForTest,
} from '../../infra/pi/session-file-utils.js'
import { trash } from '../../infra/system/trash.js'
import { applyPresetMode, resolveExtension, resolveExtensions, type ResolvedExtension } from '../extension-filter.js'
import { ExtensionInstallError } from '../extension-service.js'
import { ExtensionTimeoutManager } from '../extension-timeout-manager.js'
import type { DiscoveredExtension } from '../ports/installer.js'
import { ExtensionMessageHandler } from '../../transport/extension-message-handler.js'

// ======================================================================
// 共享 hoisted 状态
// ======================================================================

const fsState = vi.hoisted(() => ({ readCount: 0 }))
const pathsMock = vi.hoisted(() => ({ getSessionsDir: vi.fn(() => '/fake/sessions') }))

// ── chokidar 桩（fallback-rescan 源；声明提升到文件层以匹配 vi.mock 工厂提升后的作用域）──
interface FakeWatcher extends EventEmitter { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  close: ReturnType<typeof vi.fn>
}

/** 每次 chokidar.watch() 产物按序记录（熔断/LRU 驱逐断言按位取 watcher；各节 beforeEach 清空） */
const createdWatchers: FakeWatcher[] = []

vi.mock('chokidar', () => ({
  watch: vi.fn((): FakeWatcher => {
    const ee = new EventEmitter() as FakeWatcher
    ee.close = vi.fn(() => Promise.resolve())
    createdWatchers.push(ee)
    return ee
  }),
}))

// 拦截 node:fs readFileSync：按目录名返回 mock package.json（extension-bundle 源语义）；
// 其余路径透传真实实现并计数（preset-sidecar-io 源的缓存命中验证用）
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const readFileSyncImpl = (...args: unknown[]): unknown => {
    const path = args[0]
    const dir = typeof path === 'string' ? path : ''
    // infrastructure mandatory
    if (dir.includes('pi-pending-notifications')) {
      return JSON.stringify({ name: '@zhushanwen/pi-notify', version: '1.0.0' })
    }
    if (dir.includes('pi-base-tools')) {
      return JSON.stringify({ name: '@zhushanwen/pi-base-tools', version: '1.0.0' })
    }
    // feature mandatory
    if (dir.includes('pi-permission')) {
      return JSON.stringify({ name: '@zhushanwen/pi-permission', version: '1.0.0' })
    }
    if (dir.includes('pi-goal')) {
      return JSON.stringify({ name: '@zhushanwen/pi-goal', version: '1.0.0' })
    }
    // 普通包
    if (dir.includes('normal-ext')) {
      return JSON.stringify({ name: 'normal-ext', version: '1.0.0' })
    }
    if (dir.includes('disabled-ext')) {
      return JSON.stringify({ name: 'disabled-ext', version: '1.0.0' })
    }
    // S8：畸形 name（非 string）—— resolveExtension 用 typeof 检查 fallback 到 basename
    if (dir.includes('malformed-name-ext')) {
      return JSON.stringify({ name: 123, version: '1.0.0' })
    }
    fsState.readCount++
    return (actual.readFileSync as unknown as (...a: unknown[]) => unknown)(...args)
  }
  return {
    ...actual,
    readFileSync: readFileSyncImpl as unknown as typeof actual.readFileSync,
  }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: vi.fn() }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, platform: () => 'darwin' }
})

vi.mock('../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../infra/pi/pi-paths.js')>()
  return { ...actual, getSessionsDir: pathsMock.getSessionsDir }
})


// ======================================================================
// ← test/skill-registry-fallback-rescan.test.ts
// ======================================================================

// ════════════════ 来源: skill-registry-watcher-lru.test.ts ════════════════
describe('skill-registry-watcher-lru', () => {
  /**
   * [G4 / u10] SkillRegistry projectWatcher LRU 驱逐单测（2026-09-14 内存审计）。
   *
   * 锁定（内存审计 ADR-0069 G4；原文档已删除 git 可追溯）：
   *  - L1 容量：distinct cwd 超过 MAX_PROJECT_WATCHERS（8）时驱逐最久未访问 cwd 的 watcher
   *    （close 释放 OS fd——worktree 工作方式下 distinct cwd 持续增长，无界即 EMFILE 同族风险）
   *  - L2 recency：getProjectSkills 缓存命中刷新 recency——活跃 cwd 不被挤出，驱逐落到次旧
   *  - L3 自愈：被驱逐 cwd 再次访问经缓存命中路径的「应 watch 无 watcher」补挂（W3）重挂
   *    watcher，不因驱逐永久失明；重挂本身也 touch（挤出的驱逐链继续滚动）
   *
   * mock 策略对齐 test/skill-registry.test.ts：vi.mock('chokidar') 捕获每次 watch() 产物
   * （close 用 per-instance spy 断言驱逐）；扫描走 _scanFn mock；真实 mkdtemp 目录提供
   * .taiji/skills（resolveProjectSkillDirs 解析出非空 dirs → 挂 watcher）。
   *
   * 运行：cd packages/runtime && npx vitest run test/skill-registry-watcher-lru.test.ts
   */

  /** LRU 容量常量镜像断言用（与 skill-registry.ts MAX_PROJECT_WATCHERS 同值） */
  const MAX_PROJECT_WATCHERS = 8

  function makeRegistry(): SkillRegistry {
    return new SkillRegistry({
      configStore:
        {
          getSkillPaths: () => [],
          getPiAgentDir: () => '/pi',
          getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }),
        } as never,
      configDir: '/cfg',
      sessionService: { getActiveSessionIds: () => [] } as never,
      _scanFn: vi.fn().mockResolvedValue([]),
    } as never)
  }

  /** mkdtemp 一个含 .taiji/skills 的 cwd（挂 watcher 的最小形态） */
  function makeCwd(tag: string): string {
    const cwd = mkdtempSync(join(tmpdir(), `skill-lru-${tag}-`))
    mkdirSync(join(cwd, '.taiji', 'skills'), { recursive: true })
    return cwd
  }

  describe('skillRegistry projectWatcher LRU（G4/u10）', () => {
    let cwds: string[]

    beforeEach(() => {
      createdWatchers.length = 0
      cwds = []
    })
    afterEach(() => {
      for (const cwd of cwds) rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it(`L1: 第 ${MAX_PROJECT_WATCHERS + 1} 个 distinct cwd 挂载驱逐最旧 watcher（close 释放），最新 ${MAX_PROJECT_WATCHERS} 个存活`, async () => {
      const reg = makeRegistry()
      for (let i = 0; i < MAX_PROJECT_WATCHERS + 1; i++) {
        const cwd = makeCwd(`a${i}`)
        cwds.push(cwd)
        await reg.getProjectSkills(cwd)
      }

      expect(createdWatchers).toHaveLength(MAX_PROJECT_WATCHERS + 1)
      // 最旧（第 1 个 cwd）被驱逐：close 恰一次
      expect(createdWatchers[0].close).toHaveBeenCalledTimes(1)
      // 其余 watcher 存活（close 未被调）
      for (let i = 1; i <= MAX_PROJECT_WATCHERS; i++) {
        expect(createdWatchers[i].close).not.toHaveBeenCalled()
      }
      reg.dispose()
    })

    it('L2: 缓存命中刷新 recency——被 touch 的最旧 cwd 存活，驱逐落到次旧', async () => {
      const reg = makeRegistry()
      for (let i = 0; i < MAX_PROJECT_WATCHERS; i++) {
        const cwd = makeCwd(`b${i}`)
        cwds.push(cwd)
        await reg.getProjectSkills(cwd)
      }
      // touch 最旧（缓存命中路径，不新建 watcher）
      await reg.getProjectSkills(cwds[0])
      expect(createdWatchers).toHaveLength(MAX_PROJECT_WATCHERS)

      const ninth = makeCwd('b-new')
      cwds.push(ninth)
      await reg.getProjectSkills(ninth)

      expect(createdWatchers).toHaveLength(MAX_PROJECT_WATCHERS + 1)
      // 被 touch 的 cwd[0] 存活；驱逐落到次旧 cwd[1]
      expect(createdWatchers[0].close).not.toHaveBeenCalled()
      expect(createdWatchers[1].close).toHaveBeenCalledTimes(1)
      reg.dispose()
    })

    it('L3: 被驱逐 cwd 再次访问经 W3 补挂路径重挂 watcher（自愈；重挂 touch 继续滚动驱逐）', async () => {
      const reg = makeRegistry()
      for (let i = 0; i < MAX_PROJECT_WATCHERS + 1; i++) {
        const cwd = makeCwd(`c${i}`)
        cwds.push(cwd)
        await reg.getProjectSkills(cwd)
      }
      expect(createdWatchers[0].close).toHaveBeenCalledTimes(1) // cwd[0] 已被驱逐

      // 缓存命中 + 无 watcher → refreshProjectWatcher 补挂（setupProjectWatcher 同步先行）
      const before = createdWatchers.length
      await reg.getProjectSkills(cwds[0])
      expect(createdWatchers).toHaveLength(before + 1) // 重挂新 watcher

      // 重挂 touch 使 LRU 超容 → 滚动驱逐次旧（cwd[1] 的 watcher）
      expect(createdWatchers[1].close).toHaveBeenCalledTimes(1)
      reg.dispose()
    })
  })
});

// ════════════════ 来源: skill-cache-invalidation-integration.test.ts ════════════════
describe('skill-cache-invalidation-integration', () => {
  /**
   * 契约 4 端到端集成测试：config.skillCacheInvalidated 广播链路（reviewer-D WARNING-1）。
   *
   * 背景：契约 4 此前被切成三段分别测，**中间真实 broker 广播从未被串联执行**：
   *   - skill-registry.test.ts TC4b：止于 registry 层（验 rebuildGlobal → onChange({scope:'global'})，不触达 broker）
   *   - settings-message-handler.test.ts TC5：mock 掉 registry，handler → ctx.broadcastSkillCacheInvalidated('project')
   *     （onChange 路径未走，只是 handler 直调 ctx）
   *   - command-popover-landing.test.ts TC5（renderer 侧）：人造 dispatchGlobal 验 DOM，非真实 broker 广播
   *
   * 本文件补的 gap：真实 SkillRegistry + 真实 ServerMessageBroker，手动复刻 index.ts:326-331 的组合根连线
   * （registry.onChange → broker.broadcastSkillCacheInvalidated），驱动 rebuildGlobal / notifyProjectChange，
   * 断言 broker.broadcast 收到 { type:'config.skillCacheInvalidated', payload:{ scope, cwd } } 消息。
   *
   * 这是「registry 层 onChange 测了、renderer 层 dispatchGlobal 测了、但中间 broker 广播没串」的典型
   * 「测试绿但集成断」gap——本测试把三段连成一条线，确保 payload 字段（scope/cwd）从 registry 一路透传到 WS 消息体。
   *
   * 不验真实 WS 发送（broker.broadcast 内部遍历 pool.clients 调 ws.send 是 message-broker.test.ts 的 U9 职责），
   * 这里只 spy broker.broadcast 验消息构造正确。
   */

  /** 构造真实 ServerMessageBroker，返回 broker + 捕获 broadcast 消息的 spy。 */
  async function makeRealBroker() {
    const { ServerMessageBroker } = await import('../../transport/message-broker.js')
    // 空连接池：broadcast 仍会序列化 msg 并遍历 clients（空集 → 无 ws.send），构造路径完整执行。
    // 我们 spy broadcast 入口验消息，不依赖真实 ws。
    const pool: ClientPool = { clients: new Set() }
    const services = {
      sessionService: { listPersistedSessions: () => [] },
      configService: {
        listProviders: () => [],
        getDefaultModel: () => null,
        loadSkills: () => [],
        loadAgents: () => [],
        getSkillDirs: () => [],
        getAgentDirs: () => [],
        getExtensionDirs: () => [],
      },
      modelService: { aggregateModels: () => [] },
      pluginService: undefined,
      extensionService: undefined,
      projectRoot: '/proj',
      appInfo: { appVersion: '0.0.0', piVersion: '0.0.0' },
    } as unknown as BrokerServices
    const broker = new ServerMessageBroker(pool, services)
    const broadcastSpy = vi.spyOn(broker, 'broadcast')
    return { broker, broadcastSpy }
  }

  /**
   * 从 broadcastSpy 调用记录里捞出所有 config.skillCacheInvalidated 消息。
   * （broker 其他广播 helper 不在本测试链路触发，这里防御性过滤 type。）
   */
  function skillCacheInvalidatedCalls(spy: ReturnType<typeof vi.spyOn>): ServerMessage[] {
    return spy.mock.calls
      .map(([msg]: [ServerMessage]) => msg)
      .filter((msg: ServerMessage) => msg.type === 'config.skillCacheInvalidated')
  }

  describe('skill cache invalidation 端到端广播（契约 4 集成）', () => {
    it('rebuildGlobal → onChange → broker 广播 config.skillCacheInvalidated scope=global', async () => {
      const { SkillRegistry } = await import('../skill-registry.js')
      const { broker, broadcastSpy } = await makeRealBroker()

      const reg = new SkillRegistry({
        configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
        configDir: '/cfg',
        // 真实 sessionService：返回活跃 session（notifyGlobalChange 会读它填 affectedSessionIds）
        sessionService: { getActiveSessionIds: () => ['s1'] } as never,
        _scanFn: vi.fn().mockResolvedValue([]),
      } as never)

      try {
        // 复刻 index.ts:326-331 的组合根连线：registry.onChange → broker.broadcastSkillCacheInvalidated
        // 这条线是契约 4 的真实集成点——此前三段单测各自 mock，从未串联执行过。
        reg.onChange((event) => {
          broker.broadcastSkillCacheInvalidated(event.scope, event.cwd)
        })

        // 触发 rebuildGlobal：内部 scanFn 重扫 → notifyGlobalChange → 上面注册的 onChange handler
        // → broker.broadcastSkillCacheInvalidated('global') → broker.broadcast(msg)
        await reg.rebuildGlobal()

        const calls = skillCacheInvalidatedCalls(broadcastSpy)
        // 核心断言：真实 broker.broadcast 被以正确的 config.skillCacheInvalidated 消息调用
        expect(calls).toHaveLength(1)
        expect(calls[0]).toMatchObject({
          type: 'config.skillCacheInvalidated',
          payload: { scope: 'global' },
        })
        // scope=global 时 cwd 缺省（不应误带 cwd 字段污染前端路由判断）
        expect((calls[0].payload as { cwd?: string }).cwd).toBeUndefined()
        // id 是 broker.nextPushId 生成的 push_<n>（验消息体结构完整，非裸 payload）
        expect(typeof calls[0].id).toBe('string')
        expect(calls[0].id).toMatch(/^push_\d+$/)
      } finally {
        reg.dispose()
      }
    })

    it('notifyProjectChange(cwd) → onChange → broker 广播 scope=project + cwd', async () => {
      const { SkillRegistry } = await import('../skill-registry.js')
      const { broker, broadcastSpy } = await makeRealBroker()

      const cwd = '/proj'
      const reg = new SkillRegistry({
        configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
        configDir: '/cfg',
        sessionService: {
          getActiveSessionIds: () => ['s1', 's2'],
          // s1 绑定 cwd，s2 绑定别的（验 affectedSessionIds 按 cwd 过滤，但广播 payload 只关心 scope/cwd）
          getSessionCwd: (sid: string) => (sid === 's1' ? cwd : '/other'),
        } as never,
        _scanFn: vi.fn().mockResolvedValue([]),
      } as never)

      try {
        // 同样复刻 index.ts:326-331 连线
        reg.onChange((event) => {
          broker.broadcastSkillCacheInvalidated(event.scope, event.cwd)
        })

        // 触发 notifyProjectChange：project scope + cwd 透传到 broker 广播
        await reg.notifyProjectChange(cwd)

        const calls = skillCacheInvalidatedCalls(broadcastSpy)
        expect(calls).toHaveLength(1)
        expect(calls[0]).toMatchObject({
          type: 'config.skillCacheInvalidated',
          payload: { scope: 'project', cwd },
        })
        expect(calls[0].id).toMatch(/^push_\d+$/)
      } finally {
        reg.dispose()
      }
    })

    it('rebuildGlobal + notifyProjectChange 连续触发 → broker 广播两条消息（global 后 project），payload 互不串扰', async () => {
      // 防御性：连续广播下 broker 内部 pushId 自增 + payload 字段不交叉污染
      const { SkillRegistry } = await import('../skill-registry.js')
      const { broker, broadcastSpy } = await makeRealBroker()

      const cwd = '/proj-2'
      const reg = new SkillRegistry({
        configStore: { getSkillPaths: () => [], getPiAgentDir: () => '/pi', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) } as never,
        configDir: '/cfg',
        sessionService: {
          getActiveSessionIds: () => ['s1'],
          getSessionCwd: (sid: string) => (sid === 's1' ? cwd : undefined),
        } as never,
        _scanFn: vi.fn().mockResolvedValue([]),
      } as never)

      try {
        reg.onChange((event) => {
          broker.broadcastSkillCacheInvalidated(event.scope, event.cwd)
        })

        await reg.rebuildGlobal()
        await reg.notifyProjectChange(cwd)

        const calls = skillCacheInvalidatedCalls(broadcastSpy)
        expect(calls).toHaveLength(2)
        // 第一条 global（rebuildGlobal 触发），第二条 project（notifyProjectChange 触发）
        expect(calls[0]).toMatchObject({ type: 'config.skillCacheInvalidated', payload: { scope: 'global' } })
        expect(calls[1]).toMatchObject({ type: 'config.skillCacheInvalidated', payload: { scope: 'project', cwd } })
        // 两条 id 各自独立自增（非复用同一 id）
        expect(calls[0].id).not.toBe(calls[1].id)
      } finally {
        reg.dispose()
      }
    })

    it('RT-1#9: partial=true 透传进广播 payload（rebuildGlobal 失败分支的降级补发标注）', async () => {
      const { broker, broadcastSpy } = await makeRealBroker()

      broker.broadcastSkillCacheInvalidated('global', undefined, true)
      broker.broadcastSkillCacheInvalidated('project')

      const calls = skillCacheInvalidatedCalls(broadcastSpy)
      expect(calls).toHaveLength(2)
      // partial 降级标注随 payload 下发；正常失效广播不携带该字段
      expect(calls[0]).toMatchObject({ payload: { scope: 'global', partial: true } })
      expect((calls[1].payload as { partial?: boolean }).partial).toBeUndefined()
    })
  })
});

// ════════════════ 来源: skill-registry-affected-sessions.test.ts ════════════════
describe('skill-registry-affected-sessions', () => {
  /**
   * getAffectedSessionIds 的 this 绑定锁定（skill-reload B4 真机事故回归）。
   *
   * 事故：skill-registry 曾以「解绑提取」消费 sessionService.getSessionCwd
   * （const fn = svc.getSessionCwd 后裸调用），真实 SessionService 是 class 原型方法，
   * 裸调用 this=undefined → watcher debounce 定时器内 TypeError → uncaughtException
   * 整机崩（supervisor 重启 → 全部 session 执行树被 destroyAll 带走）。
   * 单测未拦住的原因：彼时 stub 全部用箭头函数属性形态（不受解绑影响）。
   * 本文件以 class 原型方法形态的 stub 锁定：通知 payload 与 D8-a 归因日志共用的
   * affected 计算口径必须经宿主对象调用。
   */


  /** 真实 SessionService 同构：方法在 prototype 上（非箭头函数实例属性）——解绑即炸的形态。 */
  class ClassMethodSessionService {
    private readonly cwds = new Map<string, string | undefined>([
      ['s-proj', '/proj'],
      ['s-other', '/elsewhere'],
    ])
    getActiveSessionIds(): string[] {
      return [...this.cwds.keys()]
    }
    getSessionCwd(sessionId: string): string | undefined {
      return this.cwds.get(sessionId)
    }
  }

  function makeRegistry(sessionService: unknown): {
    registry: SkillRegistry
    seen: Array<{ scope: string; cwd?: string; affectedSessionIds: string[] }>
  } {
    const seen: Array<{ scope: string; cwd?: string; affectedSessionIds: string[] }> = []
    const registry = new SkillRegistry({
      configStore: { getPiAgentDir: () => '/tmp/agent', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) },
      configDir: '/tmp',
      sessionService: sessionService as never,
    })
    registry.onChange((e) => seen.push(e))
    return { registry, seen }
  }

  describe('SkillRegistry.getAffectedSessionIds（this 绑定锁定）', () => {
    test('class 原型方法形态的 sessionService：project 变更按 cwd 过滤且不炸（解绑提取回归测试）', async () => {
      const { registry, seen } = makeRegistry(new ClassMethodSessionService())

      await registry.notifyProjectChange('/proj')

      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ scope: 'project', cwd: '/proj', affectedSessionIds: ['s-proj'] })
    })

    test('getSessionCwd 未注入时降级为全部活跃 session（契约不变）', async () => {
      const { registry, seen } = makeRegistry({ getActiveSessionIds: () => ['s-proj', 's-other'] })

      await registry.notifyProjectChange('/proj')

      expect(seen).toHaveLength(1)
      expect(seen[0].affectedSessionIds).toEqual(['s-proj', 's-other'])
    })

    test('global 变更 = 全部活跃 session', async () => {
      const { registry, seen } = makeRegistry(new ClassMethodSessionService())

      await registry.notifyGlobalChange()

      expect(seen).toHaveLength(1)
      expect(seen[0].affectedSessionIds).toEqual(['s-proj', 's-other'])
    })

    test('未订阅 handler 时通知不炸（空 handlers）', async () => {
      const registry = new SkillRegistry({
        configStore: { getPiAgentDir: () => '/tmp/agent', getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }) },
        configDir: '/tmp',
        sessionService: new ClassMethodSessionService() as never,
      })

      await expect(registry.notifyProjectChange('/proj')).resolves.toBeUndefined()
    })
  })
});


// ======================================================================
// ← test/artifact-ownership-fs.test.ts
// ======================================================================

const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

/** mkdtemp 闭包树：`<tmp>/taiji-artifact-fs-XXX`（ext-sessions/<SID>/artifacts 全链自建自删）。 */
function makeTree(): { base: string; root: string; dataDir: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'taiji-artifact-fs-'))
  const dataDir = join(base, 'data')
  const root = join(dataDir, 'ext-sessions', SID, 'artifacts')
  mkdirSync(root, { recursive: true })
  return { base, root, dataDir, cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
}

function makeService(dataDir: string): ArtifactService {
  return new ArtifactService({ sessionExists: (s) => s === SID, dataDir })
}

/** 端点级驱动（进程内 stub req/res，同 artifact-http.test.ts 形态）：签票 + GET + 收集响应。 */
async function artifactHttpGet(svc: ArtifactService, rel: string): Promise<{ status: number | undefined; body: string }> {
  const { ticket } = svc.issueTicket(SID, 'conn-fs-http')
  const recorded: { status: number | undefined; body: string } = { status: undefined, body: '' }
  const req = { method: 'GET', url: `/artifact/${SID}/${ticket}/${rel}`, headers: { host: 'localhost:51337' } } as unknown as IncomingMessage
  const res = {
    writeHead: (status: number) => {
      recorded.status = status
    },
    end: (body?: unknown) => {
      recorded.body = String(body ?? '')
    },
  } as unknown as ServerResponse
  await createArtifactHttpHandler(svc)(req, res)
  return recorded
}

describe('归属校验真实文件系统（integration 门控；EP4 symlink 逃逸）', () => {
  it('树内合法文件放行（真 stat/realpath/readFile 全链）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      writeFileSync(join(root, 'index.html'), '<html>real-fs-marker</html>')
      const svc = makeService(dataDir)
      const verdict = svc.resolveOwnership(SID, 'index.html')
      expect(verdict.ok).toBe(true)
      if (verdict.ok) {
        expect(svc.readArtifact(verdict.absPath)?.toString()).toContain('real-fs-marker')
        expect(svc.statWithin(SID, verdict.absPath)).toMatchObject({ ok: true, isDirectory: false })
      }
    } finally {
      cleanup()
    }
  })

  it('树内 symlink 指向树外哨兵文件 → out_of_tree 拒绝', () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      // 哨兵放 mkdtemp 闭包内 artifacts 树外（base 根），避免触碰任何白名单外路径。
      const sentinelPath = join(base, 'outside-sentinel.txt')
      writeFileSync(sentinelPath, 'SENTINEL-CONTENT')
      symlinkSync(sentinelPath, join(root, 'leak.html'))
      const svc = makeService(dataDir)
      // 归属校验拒（realpath 落 artifacts 树外）
      expect(svc.resolveOwnership(SID, 'leak.html')).toEqual({ ok: false, reason: 'out_of_tree' })
      // 哨兵内容确实存在且与 artifacts 树不同盘区（自证场景成立）
      expect(readFileSync(sentinelPath).toString()).toBe('SENTINEL-CONTENT')
    } finally {
      cleanup()
    }
  })

  it('树内子目录 symlink 指向树外目录 → 子目录下穿越同样拒绝', () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      const outsideDir = join(base, 'outside-dir')
      mkdirSync(outsideDir)
      writeFileSync(join(outsideDir, 'secret.txt'), 'OUTSIDE-DIR-SECRET')
      symlinkSync(outsideDir, join(root, 'linked-dir'))
      const svc = makeService(dataDir)
      expect(svc.resolveOwnership(SID, 'linked-dir/secret.txt')).toEqual({ ok: false, reason: 'out_of_tree' })
    } finally {
      cleanup()
    }
  })

  it('树内 symlink 指向树内另一文件 → 放行（树内自引用不逃逸）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      writeFileSync(join(root, 'real.html'), '<html>inside</html>')
      symlinkSync(join(root, 'real.html'), join(root, 'alias.html'))
      const svc = makeService(dataDir)
      const verdict = svc.resolveOwnership(SID, 'alias.html')
      expect(verdict.ok).toBe(true)
      if (verdict.ok) {
        // realpath 归一形态比对（macOS tmpdir /var → /private/var 前缀差异，比 basename 前先归一）
        expect(resolve(verdict.absPath)).toBe(realpathSync(join(root, 'real.html')))
      }
    } finally {
      cleanup()
    }
  })

  it('树内不存在 → not_found（404 语义；与越界 403 区分）', () => {
    const { dataDir, cleanup } = makeTree()
    try {
      const svc = makeService(dataDir)
      expect(svc.resolveOwnership(SID, 'missing.html')).toEqual({ ok: false, reason: 'not_found' })
    } finally {
      cleanup()
    }
  })

  it('dataDir 自身是 symlink（root 在 symlink 链上）→ realpath 归一后 containment 仍成立', () => {
    const { base, root, cleanup } = makeTree()
    try {
      // dataDir 经 symlink 间接（data-link → base/data）：root 的 realpath 与 resolved 的
      // realpath 归一到同一真实根，containment 比对在归一后仍成立。
      const linkPath = join(base, 'data-link')
      symlinkSync(join(base, 'data'), linkPath)
      writeFileSync(join(root, 'index.html'), '<html>through-link</html>')
      const svc = makeService(linkPath)
      const verdict = svc.resolveOwnership(SID, 'index.html')
      expect(verdict).toEqual({ ok: true, absPath: realpathSync(join(root, 'index.html')) })
    } finally {
      cleanup()
    }
  })

  it('目录形态目标：树内 <dir>/index.html symlink 指向树外哨兵 → out_of_tree 拒绝（目录映射同一校验单点）', () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'sub'))
      // 哨兵放 mkdtemp 闭包内 artifacts 树外（base 根），避免触碰任何白名单外路径。
      const sentinelPath = join(base, 'outside-sentinel.txt')
      writeFileSync(sentinelPath, 'SENTINEL-CONTENT')
      symlinkSync(sentinelPath, join(root, 'sub', 'index.html'))
      const svc = makeService(dataDir)
      // 目录形态（尾随 /）：映射 sub/index.html 后 realpath 落树外 → 拒绝（MF-1：映射
      // 改写若放在校验之后由端点追加，statWithin/readArtifact 直服改写路径即穿透逃逸检测）
      expect(svc.resolveOwnership(SID, 'sub/')).toEqual({ ok: false, reason: 'out_of_tree' })
      // 直连文件形态对照：同一 symlink 不带目录映射同样拒绝（两形态同一校验单点）
      expect(svc.resolveOwnership(SID, 'sub/index.html')).toEqual({ ok: false, reason: 'out_of_tree' })
      // 哨兵内容确实存在且在 artifacts 树外（自证场景成立）
      expect(readFileSync(sentinelPath).toString()).toBe('SENTINEL-CONTENT')
    } finally {
      cleanup()
    }
  })

  it('目录形态 URL 端点级：树内 index.html symlink 逃逸 → 403，哨兵字节不出响应', async () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'sub'))
      const sentinelPath = join(base, 'outside-sentinel.txt')
      writeFileSync(sentinelPath, 'SENTINEL-CONTENT')
      symlinkSync(sentinelPath, join(root, 'sub', 'index.html'))
      const svc = makeService(dataDir)
      // 攻击面原形态：持票客户端请求目录形态 URL，修复前此处 200 返回哨兵字节
      const recorded = await artifactHttpGet(svc, 'sub/')
      expect(recorded.status).toBe(403)
      expect(recorded.body).not.toContain('SENTINEL-CONTENT')
      // 直连文件形态同拒绝
      const direct = await artifactHttpGet(svc, 'sub/index.html')
      expect(direct.status).toBe(403)
      expect(direct.body).not.toContain('SENTINEL-CONTENT')
    } finally {
      cleanup()
    }
  })

  it('目录形态目标：树内真实 index.html → 映射放行（absPath 落 index.html，全链可读）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'sub'))
      writeFileSync(join(root, 'sub', 'index.html'), '<html>dir-index-marker</html>')
      const svc = makeService(dataDir)
      const verdict = svc.resolveOwnership(SID, 'sub/')
      expect(verdict.ok).toBe(true)
      if (verdict.ok) {
        expect(svc.readArtifact(verdict.absPath)?.toString()).toContain('dir-index-marker')
        expect(svc.statWithin(SID, verdict.absPath)).toMatchObject({ ok: true, isDirectory: false })
      }
    } finally {
      cleanup()
    }
  })

  it('目录形态目标：目录存在但无 index.html → index_missing（404 语义，与树外逃逸区分）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'empty-dir'))
      const svc = makeService(dataDir)
      expect(svc.resolveOwnership(SID, 'empty-dir/')).toEqual({ ok: false, reason: 'index_missing' })
    } finally {
      cleanup()
    }
  })
})


// ======================================================================
// ← test/preset-sidecar-io.test.ts
// ======================================================================

const realFs = createRequire(import.meta.url)('fs') as typeof import('node:fs')

describe('presetSidecarPath helper · S-RT-3', () => {
  it('S-RT-3: presetSidecarPath 在 filePath 后追加 .preset.json 后缀', () => {
    expect(presetSidecarPath('/tmp/sessions/abc.jsonl')).toBe('/tmp/sessions/abc.jsonl.preset.json')
  })

  it('S-RT-3: persistPresetBinding 写入的路径等于 presetSidecarPath(filePath)', () => {
    const tmp = realFs.mkdtempSync(join(tmpdir(), 'sidecar-path-'))
    try {
      const filePath = join(tmp, 's9.jsonl')
      realFs.writeFileSync(filePath,
        JSON.stringify({ type: 'session', id: 's9', cwd: '/p', timestamp: '2025-01-01T00:00:00Z' }) + '\n',
        'utf-8',
      )
      persistPresetBinding(filePath, 'builtin:full')
      // 验证写入的 sidecar 路径就是 helper 计算的路径
      expect(realFs.existsSync(presetSidecarPath(filePath))).toBe(true)
      expect(readPresetBinding(filePath)).toBe('builtin:full')
    } finally {
      realFs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('preset sidecar IO', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = realFs.mkdtempSync(join(tmpdir(), 'preset-sidecar-'))
    fsState.readCount = 0
    _resetSessionMetaCacheForTest()
  })

  afterEach(() => {
    realFs.rmSync(tmpDir, { recursive: true, force: true })
  })

  /** 造一个真实 session JSONL 文件 */
  function makeSessionFile(id: string): string {
    const filePath = join(tmpDir, `${id}.jsonl`)
    const lines = [
      JSON.stringify({ type: 'session', id, cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
    ]
    realFs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
    return filePath
  }

  // ── persistPresetBinding ──

  it('tc1: persistPresetBinding 文件存在时写入 .preset.json sidecar', () => {
    const filePath = makeSessionFile('s1')
    persistPresetBinding(filePath, 'builtin:full')

    const sidecarPath = filePath + '.preset.json'
    expect(realFs.existsSync(sidecarPath)).toBe(true)
    const content = JSON.parse(realFs.readFileSync(sidecarPath, 'utf-8'))
    expect(content).toEqual({ presetId: 'builtin:full', version: 1 })
  })

  it('tc2: persistPresetBinding 文件不存在时跳过（规则 #6，绝不创建文件）', () => {
    const filePath = join(tmpDir, 'nonexistent.jsonl')
    expect(realFs.existsSync(filePath)).toBe(false)

    persistPresetBinding(filePath, 'builtin:full')

    // 既不创建 JSONL，也不创建 sidecar
    expect(realFs.existsSync(filePath)).toBe(false)
    expect(realFs.existsSync(filePath + '.preset.json')).toBe(false)
  })

  // ── V9-④ 从根源修复：create 路径 skipJsonlExistsGuard 放行 ──
  // 场景复现 Gate B fail：landing create 后 pi 延迟写入窗口内 .jsonl 未 flush
  //（文件不存在，路径由 pi SessionManager 构造时确定性生成），此前 existsSync 检查
  // 恒跳过且 preset/agent 无补偿写点 → sidecar 结构性永不落盘，重启后 preset 绑定
  // 回退 builtin:full。放行后 create 即落盘；sidecar 是 taiji 自有文件（atomicWrite，
  // 不触碰 .jsonl 本体），不违反规则 #6。tc2 同时守住非 create 路径默认跳过语义。

  it('tc2b: skipJsonlExistsGuard + .jsonl 未 flush（不存在）→ .preset.json 照常落盘且可读回（恢复源验证）', () => {
    // 不创建 .jsonl 本体——精确复刻 create 窗口（路径有值、文件不存在）
    const filePath = join(tmpDir, 'unflushed.jsonl')
    expect(realFs.existsSync(filePath)).toBe(false)

    persistPresetBinding(filePath, 'my-custom-preset', { skipJsonlExistsGuard: true })

    // 不触碰 .jsonl 本体（规则 #6 红线）+ sidecar 落盘
    expect(realFs.existsSync(filePath)).toBe(false)
    const sidecarPath = filePath + '.preset.json'
    expect(realFs.existsSync(sidecarPath)).toBe(true)
    expect(JSON.parse(realFs.readFileSync(sidecarPath, 'utf-8'))).toEqual({ presetId: 'my-custom-preset', version: 1 })
    // session 重访（restore/fork）的真实恢复源 = scanSessionMeta 第四读读回 sidecar
    expect(readPresetBinding(filePath)).toBe('my-custom-preset')
  })

  it('tc2c: skipJsonlExistsGuard 对 project/agent 家族同样放行；缺省（非 create 调用方）三家族均保持跳过', () => {
    const filePath = join(tmpDir, 'unflushed-family.jsonl')
    expect(realFs.existsSync(filePath)).toBe(false)

    // create 放行范围：project / agent 与 preset 同写点同根因
    persistProjectBinding(filePath, 'proj-9', { skipJsonlExistsGuard: true })
    expect(JSON.parse(realFs.readFileSync(filePath + '.project.json', 'utf-8'))).toEqual({ projectId: 'proj-9', version: 1 })
    persistAgentBinding(filePath, 'agent', 'pa-9', { skipJsonlExistsGuard: true })
    expect(JSON.parse(realFs.readFileSync(filePath + '.agent.json', 'utf-8'))).toEqual({ spawnSource: 'agent', parentAgentSessionId: 'pa-9', version: 1 })

    // 默认检查语义（fork/restore/setProject 等非 create 调用方不传 flag）保持跳过：
    // 新路径无 .jsonl → 不产生新 sidecar
    const otherPath = join(tmpDir, 'unflushed-other.jsonl')
    persistProjectBinding(otherPath, 'proj-x')
    persistAgentBinding(otherPath, 'user', undefined)
    persistPresetBinding(otherPath, 'preset-x')
    expect(realFs.existsSync(otherPath + '.project.json')).toBe(false)
    expect(realFs.existsSync(otherPath + '.agent.json')).toBe(false)
    expect(realFs.existsSync(otherPath + '.preset.json')).toBe(false)
  })

  it('tc3: persistPresetBinding 写入后失效 sessionMetaCache', () => {
    pathsMock.getSessionsDir.mockReturnValue(tmpDir)
    const filePath = makeSessionFile('s1')
    // 注意：scanPiSessions 要求文件在 sessionsDir 下且按 cwd 分组或顶层；
    // 此处直接造顶层 .jsonl，scanPiSessions 会扫到。
    realFs.utimesSync(filePath, new Date(1000), new Date(1000))

    // 第一次 scan 填充缓存（会读 preset sidecar，此时无 sidecar → launchPresetId undefined）
    let result = scanPiSessions()
    expect(result).toHaveLength(1)
    expect(result[0]?.launchPresetId).toBeUndefined()
    const readsAfterFirst = fsState.readCount
    expect(readsAfterFirst).toBeGreaterThan(0)

    // 第二次 scan 命中缓存（文件未变）→ readCount 不增加
    result = scanPiSessions()
    expect(fsState.readCount).toBe(readsAfterFirst)

    // persistPresetBinding 写 sidecar + 失效缓存
    persistPresetBinding(filePath, 'builtin:full')
    // W26（D9-1）适配：sidecar 写入只失效 per-file 层（sessionMetaCache）；目录列举层
    // 1s TTL 快照内 launchPresetId 仍为旧值。显式失效目录缓存（TTL 过期语义），
    // 隔离目录层后验证 per-file 层失效（tc3 核心断言）。
    invalidateScanDirCache()

    // 第三次 scan：缓存已失效 → 重新读 → launchPresetId 更新
    result = scanPiSessions()
    expect(result[0]?.launchPresetId).toBe('builtin:full')
    expect(fsState.readCount).toBeGreaterThan(readsAfterFirst)
  })

  // ── readPresetBinding ──

  it('tc4: readPresetBinding sidecar 存在且合法 → 返回 presetId', () => {
    const filePath = makeSessionFile('s2')
    realFs.writeFileSync(
      filePath + '.preset.json',
      JSON.stringify({ presetId: 'builtin:readonly', version: 1 }),
      'utf-8',
    )

    expect(readPresetBinding(filePath)).toBe('builtin:readonly')
  })

  it('tc5: readPresetBinding sidecar 不存在 → 返回 undefined（容错）', () => {
    const filePath = makeSessionFile('s3')
    // 不写 sidecar
    expect(realFs.existsSync(filePath + '.preset.json')).toBe(false)

    expect(readPresetBinding(filePath)).toBeUndefined()
  })

  it('tc6: readPresetBinding JSON 畸形 → 返回 undefined（容错）', () => {
    const filePath = makeSessionFile('s4')
    realFs.writeFileSync(filePath + '.preset.json', '{broken', 'utf-8')

    expect(readPresetBinding(filePath)).toBeUndefined()
  })

  it('tc7: readPresetBinding presetId 非字符串 → 返回 undefined（类型检查）', () => {
    const filePath = makeSessionFile('s5')
    realFs.writeFileSync(
      filePath + '.preset.json',
      JSON.stringify({ presetId: 123, version: 1 }),
      'utf-8',
    )

    expect(readPresetBinding(filePath)).toBeUndefined()
  })

  // ── scanSessionMeta 四读合一 ──

  it('tc8: scanSessionMeta 四读合一：launchPresetId 合并进 meta 且享受缓存', () => {
    pathsMock.getSessionsDir.mockReturnValue(tmpDir)
    const filePath = makeSessionFile('s6')
    realFs.writeFileSync(
      filePath + '.preset.json',
      JSON.stringify({ presetId: 'builtin:full', version: 1 }),
      'utf-8',
    )
    realFs.utimesSync(filePath, new Date(2000), new Date(2000))

    // 第一次 scan：miss → 读全部（含 sidecar）→ launchPresetId 填充
    let result = scanPiSessions()
    expect(result).toHaveLength(1)
    expect(result[0]?.launchPresetId).toBe('builtin:full')
    const readsAfterFirst = fsState.readCount
    expect(readsAfterFirst).toBeGreaterThan(0)

    // 第二次 scan：命中缓存（mtime/size 不变）→ readCount 不增加
    result = scanPiSessions()
    expect(result[0]?.launchPresetId).toBe('builtin:full')
    expect(fsState.readCount).toBe(readsAfterFirst)
  })
})


// ======================================================================
// ← test/extension-bundle.test.ts
// ======================================================================

// ======================================================================
// ← test/extension-message-handler-dispatch.test.ts
// ======================================================================

interface Captured {
  replies: { id: string | undefined; type: string; payload: Record<string, unknown> }[]
  errors: { id: string | undefined; code: string; message: string; details?: Record<string, unknown> }[]
  resolvedFrames: { sessionId: string; requestIds: string[]; reason: string }[]
}


interface HandlerOpts {  // oe-exempt:20261027:test:
  extensionService?: Record<string, ReturnType<typeof vi.fn>> | undefined
  getRpcClient?: ReturnType<typeof vi.fn> | undefined
  takePendingUiRequest?: ReturnType<typeof vi.fn> | undefined
}


function makeHandler(opts: HandlerOpts = {}) {
  const cap: Captured = { replies: [], errors: [], resolvedFrames: [] }
  const extensionTimeoutMgr = {
    // removeRequest 返回命中 entry（真签名形态）——clearExtensionTimeout 薄委托据其判
    // 摘除命中，mock 恒返 undefined 会把全部 respond 判成 miss（unknown_request 回错）
    removeRequest: vi.fn((id: string) => ({ requestId: id })),
    getPendingRequests: vi.fn().mockReturnValue([]),
  }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    sessionService: { getRpcClient: opts.getRpcClient ?? vi.fn().mockReturnValue(undefined) },
    extensionService: opts.extensionService,
    extensionTimeoutMgr,
    // N2 respond 口（extension-message-handler ctx 现行必选成员）：镜像 server-routes 装配——
    // 薄委托 timeoutMgr.removeRequest（fixture 无 summaryPublisher，省略 notify 分支），
    // 返回摘除是否命中；publishUiRequestsResolved 收集进 cap（responded 终结帧可断言）
    clearExtensionTimeout: (requestId: string) => extensionTimeoutMgr.removeRequest(requestId) !== undefined,
    publishUiRequestsResolved: (sessionId: string, requestIds: readonly string[], reason: string) => {
      cap.resolvedFrames.push({ sessionId, requestIds: [...requestIds], reason })
    },
    // 挂起 UI 请求摘除口（ctx 现行成员）：fixture 无挂起登记面 → 恒摘不到（undefined）
    takePendingUiRequest: opts.takePendingUiRequest ?? vi.fn().mockReturnValue(undefined),
  }
  const handler = new ExtensionMessageHandler(ctx as unknown as ConstructorParameters<typeof ExtensionMessageHandler>[0])
  return { ctx, cap, handler, extensionTimeoutMgr }
}


function msg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


const WS = {} as never


// ── extension.getPendingRequests 非破坏快照（自 extension-message-handler.test.ts 归并）──

// 模拟 getPendingRequests 解包后的样本数据（manager 已做 {...r, ...r.payload} 解包，
// renderer 的 ExtensionUIRequest 期望 title/message/options 等在顶层）
const sampleRequests = [
  { requestId: 'r1', sessionId: 's1', method: 'confirm', payload: { title: '确认操作？', confirmed: false }, receivedAt: 1_000, title: '确认操作？', confirmed: false },
  { requestId: 'r2', sessionId: 's1', method: 'ask-user', payload: { title: '选择一项', options: ['A', 'B'] }, receivedAt: 2_000, title: '选择一项', options: ['A', 'B'] },
]

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('extension-bundle', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('extension-filter', () => {
describe('resolveExtensions', () => {
  it('infrastructure 包无视 disabled 强加载（pi-pending-notifications）', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/pi-pending-notifications', source: 'npm' },
    ]
    const disabled = new Set(['npm:@zhushanwen/pi-notify'])
    const result = resolveExtensions(discovered, disabled)
    expect(result).toHaveLength(1)
    expect(result[0]!.loadable).toBe(true)
    expect(result[0]!.presetOverridable).toBe(false)
    expect(result[0]!.tier).toBe('infrastructure')
    expect(result[0]!.name).toBe('@zhushanwen/pi-notify')
  })

  it('infrastructure 包 pi-base-tools 同样强加载', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/pi-base-tools', source: 'npm' },
    ]
    const disabled = new Set(['npm:@zhushanwen/pi-base-tools'])
    const result = resolveExtensions(discovered, disabled)
    expect(result[0]!.loadable).toBe(true)
    expect(result[0]!.presetOverridable).toBe(false)
    expect(result[0]!.tier).toBe('infrastructure')
  })

  it('feature builtin 包受 disabled 控制（pi-permission 可禁）', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/pi-permission', source: 'npm' },
    ]
    const disabled = new Set(['npm:@zhushanwen/pi-permission'])
    const result = resolveExtensions(discovered, disabled)
    // feature 现在可禁：disabled set 含 pi-permission → loadable=false
    expect(result[0]!.loadable).toBe(false)
    // feature 可被 preset 覆盖（与 infrastructure 的绝对强加载区分）
    expect(result[0]!.presetOverridable).toBe(true)
    expect(result[0]!.tier).toBe('feature')
  })

  it('feature builtin 包 pi-goal 可被 disabled', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/pi-goal', source: 'npm' },
    ]
    const disabled = new Set(['npm:@zhushanwen/pi-goal'])
    const result = resolveExtensions(discovered, disabled)
    // feature 现在可禁：disabled set 含 pi-goal → loadable=false
    expect(result[0]!.loadable).toBe(false)
    expect(result[0]!.presetOverridable).toBe(true)
    expect(result[0]!.tier).toBe('feature')
  })

  it('普通包未 disabled 时加载', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/normal-ext', source: 'user' },
    ]
    const result = resolveExtensions(discovered, new Set())
    expect(result[0]!.loadable).toBe(true)
    expect(result[0]!.presetOverridable).toBe(true)
    expect(result[0]!.tier).toBeUndefined()
  })

  it('普通包 disabled 时排除（loadable=false）', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/disabled-ext', source: 'user' },
    ]
    const disabled = new Set(['npm:disabled-ext'])
    const result = resolveExtensions(discovered, disabled)
    expect(result[0]!.loadable).toBe(false)
    expect(result[0]!.presetOverridable).toBe(true)
    expect(result[0]!.tier).toBeUndefined()
  })

  it('混合批量保持输入顺序且各自判定正确', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/pi-pending-notifications', source: 'npm' }, // infra
      { path: '/ext/pi-goal', source: 'npm' }, // feature
      { path: '/ext/normal-ext', source: 'user' }, // normal
      { path: '/ext/disabled-ext', source: 'user' }, // disabled normal
    ]
    const disabled = new Set(['npm:disabled-ext'])
    const result = resolveExtensions(discovered, disabled)
    expect(result).toHaveLength(4)
    // 保持输入顺序
    expect(result.map(r => r.path)).toEqual([
      '/ext/pi-pending-notifications',
      '/ext/pi-goal',
      '/ext/normal-ext',
      '/ext/disabled-ext',
    ])
    // [0] infra 强加载
    expect(result[0]!.loadable).toBe(true)
    expect(result[0]!.tier).toBe('infrastructure')
    // [1] feature 强加载
    expect(result[1]!.loadable).toBe(true)
    expect(result[1]!.tier).toBe('feature')
    // [2] normal 未 disabled
    expect(result[2]!.loadable).toBe(true)
    expect(result[2]!.tier).toBeUndefined()
    // [3] normal 被 disabled
    expect(result[3]!.loadable).toBe(false)
    expect(result[3]!.tier).toBeUndefined()
  })

  it('空 discovered 返回空数组', () => {
    expect(resolveExtensions([], new Set())).toEqual([])
  })

  // S8：畸形 package.json name（非 string）fallback 到 basename
  it('S8: 畸形 package.json name（非 string）fallback 到 basename', () => {
    const dir = '/ext/malformed-name-ext'
    const result = resolveExtension(dir, 'user', new Set())
    // name 字段为 number（123），typeof 检查失败 → fallback 到 basename(dir)
    expect(result.name).toBe('malformed-name-ext')
    // basename 不是 mandatory 包 → 普通处理：未 disabled 则 loadable
    expect(result.loadable).toBe(true)
    expect(result.tier).toBeUndefined()
    expect(result.presetOverridable).toBe(true)
  })

  // #2：disabled key 跨源隔离——同名 discovery 扩展与 npm 扩展互不影响
  it('#2: discovery 扩展用 discovery: 前缀 disabled key，与同名 npm 扩展不串扰', () => {
    // 同名 normal-ext 分属 discovery 源与 user 源
    const discovered: DiscoveredExtension[] = [
      { path: '/disc/normal-ext', source: 'discovery' },
      { path: '/npm/normal-ext', source: 'user' },
    ]
    // 只禁用 npm 源（npm: 前缀）
    const disabled = new Set(['npm:normal-ext'])
    const result = resolveExtensions(discovered, disabled)
    // discovery 源：disabled key 是 discovery:normal-ext，不在 disabled 集合 → loadable
    expect(result[0]!.source).toBe('discovery')
    expect(result[0]!.loadable).toBe(true)
    // user 源：disabled key 是 npm:normal-ext，在 disabled 集合 → 不 loadable
    expect(result[1]!.source).toBe('user')
    expect(result[1]!.loadable).toBe(false)
  })

  it('#2: discovery 扩展禁用用 discovery: 前缀（反向验证）', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/disc/normal-ext', source: 'discovery' },
      { path: '/npm/normal-ext', source: 'user' },
    ]
    // 只禁用 discovery 源（discovery: 前缀）
    const disabled = new Set(['discovery:normal-ext'])
    const result = resolveExtensions(discovered, disabled)
    // discovery 源被禁用
    expect(result[0]!.source).toBe('discovery')
    expect(result[0]!.loadable).toBe(false)
    // user 源不受影响（npm: 前缀未在集合中）
    expect(result[1]!.source).toBe('user')
    expect(result[1]!.loadable).toBe(true)
  })

  // #4：mandatory 判定只对 npm 源生效——discovery 源扩展即使 name 命中 mandatory SSOT 也不当 mandatory
  it('#4: discovery 源扩展 name 命中 mandatory SSOT 不当 mandatory（tier undefined, presetOverridable true）', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/disc/pi-pending-notifications', source: 'discovery' },
      { path: '/disc/pi-goal', source: 'discovery' },
    ]
    // 即使把它们加入 disabled（discovery: 前缀），也应当被排除（不当 mandatory 强加载）
    const disabled = new Set([
      'discovery:@zhushanwen/pi-notify',
      'discovery:@zhushanwen/pi-goal',
    ])
    const result = resolveExtensions(discovered, disabled)
    // discovery 源的 mandatory 命中扩展不当 mandatory → tier undefined
    expect(result[0]!.tier).toBeUndefined()
    expect(result[1]!.tier).toBeUndefined()
    // 非 mandatory → 受 disabled 控制（loadable=false）
    expect(result[0]!.loadable).toBe(false)
    expect(result[1]!.loadable).toBe(false)
    // 非 mandatory → presetOverridable=true（可被 preset 覆盖）
    expect(result[0]!.presetOverridable).toBe(true)
    expect(result[1]!.presetOverridable).toBe(true)
  })

  it('#4: 对比 npm 源同名扩展当 builtin（infrastructure 强加载, feature 受 disabled 控制）', () => {
    const discovered: DiscoveredExtension[] = [
      { path: '/npm/pi-pending-notifications', source: 'npm' }, // infrastructure
      { path: '/npm/pi-goal', source: 'npm' }, // feature
    ]
    const disabled = new Set([
      'npm:@zhushanwen/pi-notify',
      'npm:@zhushanwen/pi-goal',
    ])
    const result = resolveExtensions(discovered, disabled)
    // npm 源 infrastructure builtin 无视 disabled 强加载
    expect(result[0]!.tier).toBe('infrastructure')
    expect(result[0]!.loadable).toBe(true)
    expect(result[0]!.presetOverridable).toBe(false)
    // feature builtin 受 disabled 控制（disabled set 含它 → loadable=false）
    expect(result[1]!.tier).toBe('feature')
    expect(result[1]!.loadable).toBe(false)
    expect(result[1]!.presetOverridable).toBe(true)
  })

  it('#4: settings 源（packages[] 安装）builtin 包仍当 builtin（infrastructure 强加载, feature 受 disabled 控制）', () => {
    // 生产场景：内置的 builtin 包经 packages[] → resolver 标 source='settings'
    const discovered: DiscoveredExtension[] = [
      { path: '/settings/pi-pending-notifications', source: 'settings' }, // infrastructure
      { path: '/settings/pi-goal', source: 'settings' }, // feature
    ]
    const disabled = new Set([
      'npm:@zhushanwen/pi-notify',
      'npm:@zhushanwen/pi-goal',
    ])
    const result = resolveExtensions(discovered, disabled)
    // settings 源 infrastructure builtin 无视 disabled 强加载（disabled key 用 npm: 前缀）
    expect(result[0]!.tier).toBe('infrastructure')
    expect(result[0]!.loadable).toBe(true)
    expect(result[0]!.presetOverridable).toBe(false)
    // settings 源 feature builtin 受 disabled 控制
    expect(result[1]!.tier).toBe('feature')
    expect(result[1]!.loadable).toBe(false)
    expect(result[1]!.presetOverridable).toBe(true)
  })
})
describe('applyPresetMode', () => {
  // 共享 fixture：三类包各一个，均已 resolve（loadable=true）
  // - pi-pending-notifications（infrastructure，presetOverridable=false）
  // - pi-goal（feature mandatory，presetOverridable=true）
  // - normal-ext（普通包，presetOverridable=true）
  const makeResolvedFixture = (): ResolvedExtension[] => {
    const discovered: DiscoveredExtension[] = [
      { path: '/ext/pi-pending-notifications', source: 'npm' },
      { path: '/ext/pi-goal', source: 'npm' },
      { path: '/ext/normal-ext', source: 'user' },
    ]
    // 不 disable 任何包 → 三者 loadable 都 true
    return resolveExtensions(discovered, new Set())
  }

  it('none 模式只保留 infrastructure', () => {
    const resolved = makeResolvedFixture()
    const result = applyPresetMode(resolved, 'none', [], [])
    expect(result).toHaveLength(1)
    expect(result[0]!.tier).toBe('infrastructure')
    expect(result[0]!.name).toBe('@zhushanwen/pi-notify')
    // 不含 feature / normal
    expect(result.some(r => r.name === '@zhushanwen/pi-goal')).toBe(false)
    expect(result.some(r => r.name === 'normal-ext')).toBe(false)
  })

  it('all 模式全保留', () => {
    const resolved = makeResolvedFixture()
    const result = applyPresetMode(resolved, 'all', [], [])
    expect(result).toHaveLength(3)
    expect(result.map(r => r.name)).toEqual([
      '@zhushanwen/pi-notify',
      '@zhushanwen/pi-goal',
      'normal-ext',
    ])
  })

  it('allowlist 模式 infrastructure 存活即使不在 allowlist', () => {
    const resolved = makeResolvedFixture()
    // allowlist 只含 normal-ext（不含 infra 也不含 feature）
    const result = applyPresetMode(resolved, 'allowlist', ['normal-ext'], [])
    const names = result.map(r => r.name)
    // infra 存活（不在 allowlist 也留）
    expect(names).toContain('@zhushanwen/pi-notify')
    // normal-ext 在 allowlist 内
    expect(names).toContain('normal-ext')
    // feature（pi-goal）不在 allowlist → 被排除
    expect(names).not.toContain('@zhushanwen/pi-goal')
    expect(result).toHaveLength(2)
  })

  it('allowlist 模式 feature 在 allowlist 内时保留', () => {
    const resolved = makeResolvedFixture()
    const result = applyPresetMode(resolved, 'allowlist', ['@zhushanwen/pi-goal', 'normal-ext'], [])
    expect(result).toHaveLength(3)
    expect(result.map(r => r.name)).toEqual([
      '@zhushanwen/pi-notify',
      '@zhushanwen/pi-goal',
      'normal-ext',
    ])
  })

  it('denylist 模式 infrastructure 存活即使被列入 denylist', () => {
    const resolved = makeResolvedFixture()
    // 三个都 deny
    const result = applyPresetMode(resolved, 'denylist', [], [
      '@zhushanwen/pi-notify',
      '@zhushanwen/pi-goal',
      'normal-ext',
    ])
    const names = result.map(r => r.name)
    // infra 扛住 denylist（即使被列入也留）
    expect(names).toContain('@zhushanwen/pi-notify')
    // feature / normal 被 deny
    expect(names).not.toContain('@zhushanwen/pi-goal')
    expect(names).not.toContain('normal-ext')
    expect(result).toHaveLength(1)
  })

  it('denylist 模式排除列出的 feature/normal', () => {
    const resolved = makeResolvedFixture()
    const result = applyPresetMode(resolved, 'denylist', [], ['@zhushanwen/pi-goal'])
    const names = result.map(r => r.name)
    // infra + normal 留；feature 被 deny
    expect(names).toContain('@zhushanwen/pi-notify')
    expect(names).toContain('normal-ext')
    expect(names).not.toContain('@zhushanwen/pi-goal')
    expect(result).toHaveLength(2)
  })

  it('空 allowlist + allowlist 模式只留 infrastructure', () => {
    const resolved = makeResolvedFixture()
    const result = applyPresetMode(resolved, 'allowlist', [], [])
    expect(result).toHaveLength(1)
    expect(result[0]!.tier).toBe('infrastructure')
  })

  // 本次重构最关键的保证：infrastructure 在所有 4 种 preset mode 下都绝对存活
  it('infrastructure 包在任何 preset mode 下都绝对存活（核心保证）', () => {
    const resolved = makeResolvedFixture()
    const infraPath = '/ext/pi-pending-notifications'
    const modes = ['none', 'allowlist', 'denylist', 'all'] as const
    for (const mode of modes) {
      // denylist 故意把 infra 也列进去，验证它扛住
      const result = applyPresetMode(resolved, mode, [], ['@zhushanwen/pi-notify'])
      const paths = result.map(r => r.path)
      expect(paths).toContain(infraPath)
    }
  })

  // #6b：applyPresetMode 不过滤 loadable——disabled 普通包（loadable=false）在 all 模式下
  // 仍被 applyPresetMode 返回，靠下游消费端 .filter(r => r.loadable) 排除。
  // 这验证了 disabled 过滤与 preset mode 过滤的职责分离。
  it('#6b: all 模式返回含 loadable=false 的项（applyPresetMode 不过滤 loadable，靠下游 filter）', () => {
    // 构造一个 loadable=false 的 ResolvedExtension（disabled 普通包）
    const disabledExt: ResolvedExtension = {
      path: '/ext/disabled-ext',
      name: 'disabled-ext',
      source: 'user',
      tier: undefined,
      loadable: false,
      presetOverridable: true,
      features: [],
    }
    // all 模式：applyPresetMode 全保留，不过滤 loadable
    const result = applyPresetMode([disabledExt], 'all', [], [])
    expect(result).toHaveLength(1)
    expect(result[0]!.loadable).toBe(false)
    // 证明 disabled 过滤职责在下游：applyPresetMode 返回后消费端需自己 .filter(r => r.loadable)
    expect(result.filter(r => r.loadable)).toHaveLength(0)
  })

  it('#6b: allowlist 模式也保留 loadable=false 的 allowlist 内项（preset 过滤与 disabled 过滤正交）', () => {
    const disabledExt: ResolvedExtension = {
      path: '/ext/disabled-ext',
      name: 'disabled-ext',
      source: 'user',
      tier: undefined,
      loadable: false,
      presetOverridable: true,
      features: [],
    }
    // allowlist 含 disabled-ext name → preset 层放行（presetOverridable 且 name 在 allowlist）
    // 但 loadable=false（disabled 层排除），两者正交
    const result = applyPresetMode([disabledExt], 'allowlist', ['disabled-ext'], [])
    expect(result).toHaveLength(1)
    expect(result[0]!.loadable).toBe(false)
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('extension-message-handler-dispatch', () => {
describe('ExtensionMessageHandler 分发路由（W1 表驱动重构回归锚定）', () => {
  describe('extension.ui_response 两路（无 client/正常转发）', () => {
    // [pi1-disposition-chat-flow D7②] bridge 请求短路用例随 plugin-bridge 退役删除（拦截分支已删）。

    it('挂起表 miss → unknownRequest 显式回错（N2 契约：摘除内聚在 takePendingUiRequest，handler 不清超时）', async () => {
      const { cap, handler, extensionTimeoutMgr } = makeHandler({ getRpcClient: vi.fn().mockReturnValue(undefined) })
      await handler.handleExtensionMessage(msg('extension.ui_response', { sessionId: 's1', requestId: 'r1', method: 'confirm', result: true }), WS)
      // miss = 真的未知/已终结：显式回错（不再静默写 pi），超时摘除由 takePendingUiRequest 实装承担
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'extension_response_unknown_request',
        details: { sessionId: 's1' },
      })
      expect(extensionTimeoutMgr.removeRequest).not.toHaveBeenCalled()
      expect(cap.resolvedFrames).toEqual([])
    })

    it('stdin 通道登记（无 respond 钩子）+ 无活跃 client → 终结帧 respond_undelivered + sendError(sendFailed)', async () => {
      const { cap, handler } = makeHandler({
        getRpcClient: vi.fn().mockReturnValue(undefined),
        takePendingUiRequest: vi.fn().mockReturnValue({ requestId: 'r1' }),
      })
      await handler.handleExtensionMessage(msg('extension.ui_response', { sessionId: 's1', requestId: 'r1', method: 'confirm', result: true }), WS)
      expect(cap.resolvedFrames).toEqual([{ sessionId: 's1', requestIds: ['r1'], reason: 'respond-undelivered' }])
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'extension_response_send_failed',
        message: 'No active session for extension response: s1',
        details: { sessionId: 's1' },
      })
    })

    it('正常路径 → client.sendExtensionUiResponse(requestId, result, method) + 终结帧 responded；result undefined 时第二参为 null（?? null）', async () => {
      // RT-2#8 契约：sendExtensionUiResponse 返 boolean（false=写 pi 失败），
      // 正常路径 mock 返 true；false→sendError(extension_response_send_failed) 路径
      // 由 extension-message-handler-ui-response.test.ts 覆盖
      const client = { sendExtensionUiResponse: vi.fn().mockReturnValue(true) }
      const { cap, handler } = makeHandler({
        getRpcClient: vi.fn().mockReturnValue(client),
        takePendingUiRequest: vi.fn().mockReturnValue({ requestId: 'r1' }),
      })
      await handler.handleExtensionMessage(msg('extension.ui_response', { sessionId: 's1', requestId: 'r1', method: 'confirm', result: true }), WS)
      expect(client.sendExtensionUiResponse).toHaveBeenCalledWith('r1', true, 'confirm')
      // 应答终结帧（reason='responded'）：另一侧壳据此摘除本地表单（双侧同步收起）
      expect(cap.resolvedFrames).toEqual([{ sessionId: 's1', requestIds: ['r1'], reason: 'responded' }])
      expect(cap.replies).toHaveLength(0)
      expect(cap.errors).toHaveLength(0)

      await handler.handleExtensionMessage(msg('extension.ui_response', { sessionId: 's1', requestId: 'r2', method: 'select' }), WS)
      expect(client.sendExtensionUiResponse).toHaveBeenCalledWith('r2', null, 'select')
      expect(cap.resolvedFrames).toHaveLength(2)
    })
  })

  describe('extension.list / extension.recommended 的 service 缺席空 reply（区别于 requireExt 报错路径）', () => {
    it('extension.list：service 未注入 → reply config.extensions { extensions: [] }（不报错）', async () => {
      const { cap, handler } = makeHandler({ extensionService: undefined })
      await handler.handleExtensionMessage(msg('extension.list', {}), WS)
      expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'config.extensions', payload: { extensions: [] } })
      expect(cap.errors).toHaveLength(0)
    })

    it('extension.list：service 注入 → reply scanExtensions() 结果', async () => {
      const scanExtensions = vi.fn().mockResolvedValue([{ id: 'e1' }])
      const { cap, handler } = makeHandler({ extensionService: { scanExtensions } })
      await handler.handleExtensionMessage(msg('extension.list', {}), WS)
      expect(cap.replies[0]).toMatchObject({ type: 'config.extensions', payload: { extensions: [{ id: 'e1' }] } })
    })

    it('extension.recommended：service 未注入 → reply { recommended: [] }（不报错）', async () => {
      const { cap, handler } = makeHandler({ extensionService: undefined })
      await handler.handleExtensionMessage(msg('extension.recommended', {}), WS)
      expect(cap.replies[0]).toMatchObject({ type: 'extension.recommended', payload: { recommended: [] } })
      expect(cap.errors).toHaveLength(0)
    })
  })

  describe('extension.toggle 错误透传', () => {
    it('领域错误 ExtensionInstallError → 透传 code + hint 进 details（如 infrastructure_cannot_disable）', async () => {
      const err = new ExtensionInstallError('infrastructure_cannot_disable', 'infra extension cannot be disabled', 'disable it in infrastructure group settings')
      const toggleExtension = vi.fn().mockRejectedValue(err)
      const { cap, handler } = makeHandler({ extensionService: { toggleExtension, scanExtensions: vi.fn() } })
      await handler.handleExtensionMessage(msg('extension.toggle', { name: 'system-prompt', enabled: false }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'infrastructure_cannot_disable',
        message: 'infra extension cannot be disabled',
        details: { hint: 'disable it in infrastructure group settings' },
      })
    })

    it('非领域错误 → fallback toggle_failed + toErrorMessage 文案，无 details', async () => {
      const toggleExtension = vi.fn().mockRejectedValue(new Error('fs exploded'))
      const { cap, handler } = makeHandler({ extensionService: { toggleExtension, scanExtensions: vi.fn() } })
      await handler.handleExtensionMessage(msg('extension.toggle', { name: 'x', enabled: true }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({ id: 'm1', code: 'toggle_failed', message: 'fs exploded' })
      expect(cap.errors[0].details).toBeUndefined()
    })
  })

  it('extension.installDir 空 path → sendError(invalid_payload, 文案逐字锚定)，不调 installLocalDirectory', async () => {
    const installLocalDirectory = vi.fn()
    const { cap, handler } = makeHandler({ extensionService: { installLocalDirectory } })
    await handler.handleExtensionMessage(msg('extension.installDir', { path: '' }), WS)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1',
      code: 'invalid_payload',
      message: 'extension.installDir requires a non-empty "path" string',
    })
    expect(installLocalDirectory).not.toHaveBeenCalled()
  })

  describe('extension.setAutoUpgrade 校验与错误分支', () => {
    it('autoUpgrade 非布尔 → sendError(invalid_payload, 文案逐字锚定)，不调 setAutoUpgrade', async () => {
      const setAutoUpgrade = vi.fn()
      const { cap, handler } = makeHandler({ extensionService: { setAutoUpgrade, scanExtensions: vi.fn() } })
      await handler.handleExtensionMessage(msg('extension.setAutoUpgrade', { name: 'x', autoUpgrade: 'yes' }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({
        id: 'm1',
        code: 'invalid_payload',
        message: 'extension.setAutoUpgrade requires "autoUpgrade" to be a boolean',
      })
      expect(setAutoUpgrade).not.toHaveBeenCalled()
    })

    it('service reject → sendError(set_auto_upgrade_failed) + toErrorMessage 文案', async () => {
      const setAutoUpgrade = vi.fn().mockRejectedValue(new Error('disk full'))
      const { cap, handler } = makeHandler({ extensionService: { setAutoUpgrade, scanExtensions: vi.fn() } })
      await handler.handleExtensionMessage(msg('extension.setAutoUpgrade', { name: 'x', autoUpgrade: true }), WS)
      expect(cap.errors).toHaveLength(1)
      expect(cap.errors[0]).toMatchObject({ id: 'm1', code: 'set_auto_upgrade_failed', message: 'disk full' })
    })
  })

  it('未知 type → 查表落空：sendError(handler_not_registered)，不发 reply（RT-1#6 显形）', async () => {
    const { cap, handler } = makeHandler()
    await expect(handler.handleExtensionMessage(msg('extension.nonexistent', {}), WS)).resolves.toBeUndefined()
    expect(cap.replies).toHaveLength(0)
    // 落空不再静默（RT-1#6）：显式 error 信封让前端 pending Promise 立即失败，而非等到泛化超时。
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({
      id: 'm1',
      code: 'handler_not_registered',
      message: expect.stringContaining('extension.nonexistent'),
    })
  })

  it('落空信封透传 payload.sessionId（session 隔离裁决：错误可归属）', async () => {
    const { cap, handler } = makeHandler()
    await handler.handleExtensionMessage(msg('extension.nonexistent', { sessionId: 's9' }), WS)
    expect(cap.errors[0]?.details).toEqual({ sessionId: 's9' })
  })
})
describe('ExtensionMessageHandler — extension.getPendingRequests（非破坏快照）', () => {
  it('调非破坏 getPendingRequests（不清缓存），reply extension.pendingRequests', async () => {
    const { cap, handler, extensionTimeoutMgr } = makeHandler()
    extensionTimeoutMgr.getPendingRequests.mockReturnValue(sampleRequests)

    await handler.handleExtensionMessage(msg('extension.getPendingRequests', { sessionId: 's1' }), WS)

    // 非破坏版被调一次，参数为 sessionId
    expect(extensionTimeoutMgr.getPendingRequests).toHaveBeenCalledTimes(1)
    expect(extensionTimeoutMgr.getPendingRequests).toHaveBeenCalledWith('s1')
    // reply 结构不变：type + { sessionId, requests }
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'extension.pendingRequests' })
    expect(cap.replies[0].payload).toEqual({ sessionId: 's1', requests: sampleRequests })
    expect(cap.errors).toHaveLength(0)
  })

  it('sessionId 缺失 → sendError(invalid_payload)，不调 extensionTimeoutMgr', async () => {
    const { cap, handler, extensionTimeoutMgr } = makeHandler()

    await handler.handleExtensionMessage(msg('extension.getPendingRequests', {}), WS)

    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0]).toMatchObject({ id: 'm1', code: 'invalid_payload' })
    // 缺 sessionId 时不得触碰 extensionTimeoutMgr
    expect(extensionTimeoutMgr.getPendingRequests).not.toHaveBeenCalled()
    expect(cap.replies).toHaveLength(0)
  })

  it('session 无 pending → getPendingRequests 返回空数组，reply requests: []（非抛错）', async () => {
    const { cap, handler, extensionTimeoutMgr } = makeHandler()
    extensionTimeoutMgr.getPendingRequests.mockReturnValue([])

    await handler.handleExtensionMessage(msg('extension.getPendingRequests', { sessionId: 'empty-session' }), WS)

    expect(extensionTimeoutMgr.getPendingRequests).toHaveBeenCalledWith('empty-session')
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0]).toMatchObject({ id: 'm1', type: 'extension.pendingRequests' })
    expect(cap.replies[0].payload).toEqual({ sessionId: 'empty-session', requests: [] })
    expect(cap.errors).toHaveLength(0)
  })

  it('多消费者两次拉取都拿到完整 pending（核心回归：非破坏语义）', async () => {
    const { cap, handler, extensionTimeoutMgr } = makeHandler()
    // 模拟非破坏快照：两次调用都返回完整列表（非破坏版本身不删缓存）
    extensionTimeoutMgr.getPendingRequests.mockReturnValue(sampleRequests)

    // 模拟前端两个消费者（Panel + ExtensionUIDialog）各发一个 RPC 连续拉取
    await handler.handleExtensionMessage(msg('extension.getPendingRequests', { sessionId: 's1' }, 'panel-req'), WS)
    await handler.handleExtensionMessage(msg('extension.getPendingRequests', { sessionId: 's1' }, 'dialog-req'), WS)

    // 两次拉取都拿到完整列表（破坏版下第二次会拿到空 → 卡死，这是回归保护点）
    expect(cap.replies).toHaveLength(2)
    expect(cap.replies[0].payload.requests).toHaveLength(2)
    expect(cap.replies[1].payload.requests).toHaveLength(2)
    expect(cap.replies[0].payload.requests).toEqual(sampleRequests)
    expect(cap.replies[1].payload.requests).toEqual(sampleRequests)

    // 非破坏版被调两次（每个消费者各拉一次，都拿到完整列表）
    expect(extensionTimeoutMgr.getPendingRequests).toHaveBeenCalledTimes(2)
    expect(cap.errors).toHaveLength(0)
  })
})
});
// ======================================================================
// ← test/extension-timeout-manager.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('extension-timeout-manager', () => {
describe('ExtensionTimeoutManager', () => {
  it('registerRequest 登记挂起单表（extension-ui kind 交互式 method：select/confirm/input/editor/ask-user 无超时，block 等待）', () => {
    const mgr = new ExtensionTimeoutManager()
    mgr.registerRequest('s1', 'r1', 'select')
    mgr.registerRequest('s1', 'r2', 'confirm', {})
    expect(mgr.sessionRequestCount('s1')).toBe(2)
  })

  it('removeRequest 移除登记（ui_response 应答后调）', () => {
    const mgr = new ExtensionTimeoutManager()
    mgr.registerRequest('s1', 'r1', 'select')
    mgr.removeRequest('r1')
    expect(mgr.sessionRequestCount('s1')).toBe(0)
  })

  it('clearForSession 清掉该 session 的全部登记，不影响其他 session 的跟踪', () => {
    const mgr = new ExtensionTimeoutManager()
    mgr.registerRequest('s1', 'r1', 'select')
    mgr.registerRequest('s1', 'r2', 'confirm')
    mgr.registerRequest('s2', 'r3', 'select')

    mgr.clearForSession('s1')

    expect(mgr.sessionRequestCount('s1')).toBe(0) // s1 已清
    expect(mgr.sessionRequestCount('s2')).toBe(1) // s2 跟踪不误伤
  })

  it('clearForSession 对无请求的 session 是 no-op', () => {
    const mgr = new ExtensionTimeoutManager()
    expect(() => mgr.clearForSession('no-such-session')).not.toThrow()
  })

  it('invalidatePendingForSession：entry 摘除并出现在返回清单（payload 解包到顶层形态）', () => {
    const mgr = new ExtensionTimeoutManager()
    mgr.registerRequest('s1', 'r1', 'select', { askUser: true })
    mgr.registerRequest('s1', 'r2', 'confirm', {})
    mgr.registerRequest('s2', 'r3', 'select')

    const invalidated = mgr.invalidatePendingForSession('s1')

    // 全部摘除并出现在返回清单
    expect(invalidated.map((r) => r.requestId).sort()).toEqual(['r1', 'r2'])
    const r1 = invalidated.find((r) => r.requestId === 'r1')
    expect(r1?.sessionId).toBe('s1')
    expect(r1?.method).toBe('select')
    expect(r1?.askUser).toBe(true) // payload 解包到顶层
    expect(mgr.sessionRequestCount('s1')).toBe(0)
    expect(mgr.getPendingRequests('s1')).toEqual([])
    // 跨 session 隔离
    expect(mgr.sessionRequestCount('s2')).toBe(1)
  })

  it('invalidatePendingForSession 对无请求 session 返回空数组（非抛错）', () => {
    const mgr = new ExtensionTimeoutManager()
    expect(mgr.invalidatePendingForSession('no-such-session')).toEqual([])
  })

  // B6（memory-leak-remediation §3.2-B6）应答即删：removeRequest 摘单表 entry
  //（挂起登记一体清理——只摘标记不删 entry 会留死条目驻留到 session 销毁）。
  it('B6：removeRequest 一体摘除——entry 归零且跨 session 隔离', () => {
    const mgr = new ExtensionTimeoutManager()
    mgr.registerRequest('s1', 'r1', 'select')
    mgr.registerRequest('s1', 'r2', 'confirm')
    mgr.registerRequest('s2', 'r3', 'select')
    expect(mgr.sessionRequestCount('s1')).toBe(2)

    mgr.removeRequest('r1')
    expect(mgr.sessionRequestCount('s1')).toBe(1)

    mgr.removeRequest('r2')
    expect(mgr.sessionRequestCount('s1')).toBe(0) // entry 归零（A5 验收断言）
    expect(mgr.sessionRequestCount('s2')).toBe(1) // 跨 session 隔离不误伤

    // 幂等：重复摘除 no-op
    expect(() => mgr.removeRequest('r2')).not.toThrow()
    expect(mgr.sessionRequestCount('s1')).toBe(0)
  })

  it('getPendingRequests 非破坏性：多次 peek 不清缓存，payload 解包到顶层', () => {
    const mgr = new ExtensionTimeoutManager()
    // registerRequest 签名：(sessionId, requestId, method, payload?)
    mgr.registerRequest('s1', 'r1', 'select', { title: 'ask', askUser: true, askUserQuestions: [] })
    mgr.registerRequest('s1', 'r2', 'confirm', { title: 'cf', message: 'sure?' })

    const first = mgr.getPendingRequests('s1')
    const second = mgr.getPendingRequests('s1')

    // 两次都拿到完整列表（非破坏）
    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
    // requestId 集合一致
    const ids = (arr: { requestId: string }[]) => arr.map(r => r.requestId).sort()
    expect(ids(first)).toEqual(ids(second))

    // payload 解包到顶层
    const askReq = first.find(r => r.requestId === 'r1')
    expect(askReq?.title).toBe('ask') // payload.title 解包到顶层
    expect(askReq?.askUser).toBe(true) // payload.askUser 解包到顶层
    expect(askReq?.method).toBe('select')
    expect(typeof askReq?.receivedAt).toBe('number')
  })

  it('getPendingRequests 对未激活/无 pending 的 session 返回空数组（非抛错）', () => {
    const mgr = new ExtensionTimeoutManager()
    expect(mgr.getPendingRequests('never-active')).toEqual([])
  })

  it('removeRequest 后 getPendingRequests 快照收缩（respond 生命周期）', () => {
    const mgr = new ExtensionTimeoutManager()
    mgr.registerRequest('s1', 'r1', 'select', { askUser: true })
    mgr.registerRequest('s1', 'r2', 'confirm', {})

    mgr.removeRequest('r1') // 模拟 extension.ui_response 到达，r1 已 respond

    const pending = mgr.getPendingRequests('s1')
    expect(pending).toHaveLength(1)
    expect(pending[0].requestId).toBe('r2')
  })

  it('clearForSession 后 getPendingRequests 返回空数组（session 销毁清理）', () => {
    const mgr = new ExtensionTimeoutManager()
    mgr.registerRequest('s1', 'r1', 'select', { askUser: true })
    mgr.clearForSession('s1')
    expect(mgr.getPendingRequests('s1')).toEqual([])
  })
})
});
});

// ======================================================================
// ← trash-command-injection.test.ts
// ======================================================================

const execMock = vi.mocked(execFileSync)


/** 模拟 execFileSync 抛错并携带捕获的 stderr（child_process 真实行为：error.stderr）。 */
function childFailure(message: string, stderr: string): Error {
  const err = new Error(message)
  Object.defineProperty(err, 'stderr', { value: Buffer.from(stderr, 'utf-8') })
  return err
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('trash-command-injection', () => {
describe('RT-8#2: trash 数组参数形态（无 shell 解释面）', () => {
  beforeEach(() => {
    execMock.mockReset().mockReturnValue(Buffer.from(''))
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['双引号', '/tmp/evil") && rm -rf ~ #.jsonl'],
    ['命令替换 $()', '/tmp/evil$(touch /tmp/pwned).jsonl'],
    ['空格', '/tmp/my session file.jsonl'],
    ['反引号', '/tmp/evil`touch /tmp/pwned`.jsonl'],
  ])('路径含 %s：trash 收到数组参数，filePath 是唯一元素且原样传入', async (_label, filePath) => {
    await trash(filePath)

    expect(execMock).toHaveBeenCalledTimes(1)
    const [cmd, args] = execMock.mock.calls[0]!
    expect(cmd).toBe('trash')
    // 数组形态 + filePath 作为单一元素原样传入（未被 shell 解释/重排）
    expect(Array.isArray(args)).toBe(true)
    expect(args).toEqual([filePath])
  })

  it('trash 成功即返回，不回落 osascript', async () => {
    await trash('/tmp/normal.jsonl')

    expect(execMock).toHaveBeenCalledTimes(1)
    expect(execMock.mock.calls[0]![0]).toBe('trash')
  })

  it.each([
    ['双引号', '/tmp/evil".jsonl'],
    ['命令替换 $()', '/tmp/evil$(id).jsonl'],
    ['空格', '/tmp/a b.jsonl'],
  ])('trash 失败回落 osascript：路径含 %s 时经 argv 注入、不进 AppleScript 源码', async (_label, filePath) => {
    execMock.mockReset()
    execMock.mockImplementationOnce(() => { throw childFailure('spawn ENOENT', '') })
      .mockReturnValue(Buffer.from(''))

    await trash(filePath)

    expect(execMock).toHaveBeenCalledTimes(2)
    const [fallbackCmd, fallbackArgs] = execMock.mock.calls[1]!
    expect(fallbackCmd).toBe('osascript')
    expect(Array.isArray(fallbackArgs)).toBe(true)
    const [eFlag, script, ...argv] = fallbackArgs as string[]
    // argv 注入形态：-e script + 路径作为独立参数（item 1 of argv），路径绝不拼进 script
    expect(eFlag).toBe('-e')
    expect(script).toContain('on run argv')
    expect(script).not.toContain(filePath)
    expect(argv).toEqual([filePath])
  })

  it('双失败：stderr 内容并入重抛错误消息（不再 2>/dev/null 吞真因），且消息含恢复动作', async () => {
    execMock.mockReset()
    execMock
      .mockImplementationOnce(() => { throw childFailure('trash: not found', '') })
      .mockImplementationOnce(() => {
        throw childFailure('osascript: execution failed', 'Finder got an error: -1728')
      })

    const failure = trash('/tmp/failed.jsonl')
    await expect(failure).rejects.toThrow('移入废纸篓失败')
    await expect(failure).rejects.toThrow('Finder got an error: -1728')
    await expect(failure).rejects.toThrow('文件已保留在原位置')
  })
})
});
