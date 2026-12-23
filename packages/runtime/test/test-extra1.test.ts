import { extractSessionName, extractSessionOutcome } from '../src/infra/pi/session-file-utils.js';
import type { IEventAdapter } from '../src/interfaces.js';
import { deliverUiEventToPlugin, createPluginEventIdGenerator, openUrlInSystemBrowser, type UiEventDeliveryDeps } from '../src/services/plugin-service/plugin-host-actions.js';
import { PLUGIN_UI_EVENT_NOTIFY } from '../src/services/plugin-service/plugin-rpc-setup.js';
import type { IConfigStore } from '../src/services/ports/config.js';
import type { IPiEngine, IProcessManager } from '../src/services/ports/pi-engine.js';
import type { ISessionStore } from '../src/services/ports/session.js';
import { type ILifecycleSessionOps, ISessionRegisterDeps } from '../src/services/session/session-internal.js';
import { SessionLifecycle, setMigrationGate } from '../src/services/session/session-lifecycle.js';
import type { IManagedSessionView } from '../src/services/session/types.js';
import type { WorkspaceService } from '../src/services/workspace/workspace-service.js';
import { SessionMessageHandler } from '../src/transport/session-message-handler.js';
import { READ_TAIL_BYTES, readTailEntries } from '../src/utils/jsonl.js';
import { makeSessionLifecycleFixture, scannedEntry, trashMock } from './helpers/session-lifecycle-fixture.js';
import type { ClientMessage, SessionSummary } from '@taiji/shared';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← plugin-host-actions.test.ts
// ======================================================================

const mockExecFile = vi.fn()

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}))
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-host-actions', () => {
describe('deliverUiEventToPlugin（D8 输入回传投递）', () => {
  let notify: UiEventDeliveryDeps['notify']
  let deps: UiEventDeliveryDeps

  beforeEach(() => {
    notify = vi.fn()
    deps = {
      getDescriptor: vi.fn(() => ({ pluginId: 'p1' } as never)),
      getWorkerHandle: vi.fn(() => ({ workerId: 'w-1' })),
      notify,
    }
  })

  it('插件不存在（已卸载/禁用）→ warn 丢弃，不触 notify', () => {
    deps.getDescriptor = vi.fn(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    deliverUiEventToPlugin(deps, 'p1', 'view', 'comp', 'change', 1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plugin not found: p1'))
    expect(notify).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('worker 不可用 → warn 丢弃，不触 notify', () => {
    deps.getWorkerHandle = vi.fn(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    deliverUiEventToPlugin(deps, 'p1', 'view', 'comp', 'change', 1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('worker not available: p1'))
    expect(notify).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('正常路径 → notify(workerId, plugin.ui.event, { viewId, componentId, event, value })', () => {
    deliverUiEventToPlugin(deps, 'p1', 'view-1', 'comp-1', 'change', 'val')
    expect(deps.getDescriptor).toHaveBeenCalledWith('p1')
    expect(deps.getWorkerHandle).toHaveBeenCalledWith('p1')
    expect(notify).toHaveBeenCalledWith('w-1', PLUGIN_UI_EVENT_NOTIFY, {
      viewId: 'view-1',
      componentId: 'comp-1',
      event: 'change',
      value: 'val',
    })
  })
})
describe('createPluginEventIdGenerator（D9 广播 id）', () => {
  it('同实例单调递增，不同实例互不影响（无同毫秒碰撞）', () => {
    const gen = createPluginEventIdGenerator()
    expect(gen()).toBe('pe_1')
    expect(gen()).toBe('pe_2')
    expect(createPluginEventIdGenerator()()).toBe('pe_1')
  })
})
describe('openUrlInSystemBrowser（D9 宿主出口）', () => {
  beforeEach(() => {
    mockExecFile.mockReset()
  })

  it('execFile 数组参数直传（不经 shell）：平台命令 + [url]，env 走出站契约、10s 超时', () => {
    openUrlInSystemBrowser('https://example.com')
    expect(mockExecFile).toHaveBeenCalledTimes(1)
    const [command, args, opts, callback] = mockExecFile.mock.calls[0] as [string, string[], Record<string, unknown>, (e: Error | null) => void]
    expect(args).toEqual(['https://example.com'])
    expect(opts).toMatchObject({ timeout: 10_000 })
    expect(typeof callback).toBe('function')
    // 平台命令按当前进程平台取（darwin=open / win32=rundll32 / 其他=xdg-open）
    const expected = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
    expect(command).toBe(expected)
  })

  it('fire-and-forget：execFile 失败仅 warn 留痕不抛', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openUrlInSystemBrowser('https://example.com')
    const callback = mockExecFile.mock.calls[0][3] as (e: Error | null) => void
    expect(() => callback(new Error('spawn failed'))).not.toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('openExternal failed'), 'spawn failed')
    warn.mockRestore()
  })
})
});

// ======================================================================
// ← session-lifecycle-rename.test.ts
// ======================================================================

// fork 用例 mock 截断函数（真实 createForkedSessionFile 操作 sessions 数据目录，
// 单测无该基建；返回受控 filePath 指向真实 tmp 文件供后续 strip/switch 流程使用）
vi.mock('../src/services/session/session-fork.js', () => ({
  createForkedSessionFile: vi.fn(async () => ({ filePath: '', sessionId: 'fork-1' })),
}))
// ── Mock 协作者 ────────────────────────────────────────────────────

/** lifecycle 实际消费的最小 client 形状（create 用 getState / fork 用 switchSession / 共用 setSessionName）。 */
interface MockClient {
  getState: MockInstance<() => Promise<Record<string, unknown> | undefined>>
  switchSession: MockInstance<(sessionPath: string) => Promise<void>>
  setSessionName: MockInstance<(name: string) => Promise<unknown>>
}


function makeClient(overrides: Partial<MockClient> = {}): MockClient {
  return {
    getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({}),
    switchSession: vi.fn<(sessionPath: string) => Promise<void>>().mockResolvedValue(undefined),
    setSessionName: vi.fn<(name: string) => Promise<unknown>>().mockResolvedValue(undefined),
    ...overrides,
  }
}


/** 完整 IManagedSessionView 字面量（renameSession 会原地改 label，需真实对象）。 */
function makeSessionView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 'sid-1',
    cwd: '/repo',
    label: '旧名',
    modelId: 'p/m',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
    ...overrides,
  }
}


/** 测试装置：lifecycle + 各 mock 依赖 + 可手动挂载的 session/client Map。 */
function makeEnv() {
  // pm.getClient 的数据源（renameSession 活跃分支经 pm.getClient 查 client）
  const clientMap = new Map<string, MockClient>()
  // withEphemeralPi mock 交给 fn 的受控 client（断言组 4 断言其 RPC 调用）
  const ephemeralClient = makeClient()

  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active',
      lastActiveAt: 1,
    })),
    findScannedSession: vi.fn(() => undefined),
    fetchAndBroadcastContext: vi.fn(async () => {}),
    notifySessionCreated: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }

  const pm = {
    createSession: vi.fn(async (id: string) => {
      const client = makeClient()
      clientMap.set(id, client)
      return client
    }),
    destroySession: vi.fn(async () => {}),
    getClient: vi.fn((id: string) => clientMap.get(id)),
    getSessionIdByClient: vi.fn(() => undefined),
    hasClient: vi.fn(() => false),
    rekey: vi.fn((oldId: string, newId: string) => {
      const c = clientMap.get(oldId)
      if (c) { clientMap.delete(oldId); clientMap.set(newId, c) }
    }),
    onSessionExit: vi.fn(() => {}),
    destroyAll: vi.fn(async () => {}),
    // W11：短命 pi 附着 mock——以受控 ephemeral client 执行 fn（可断言 RPC 调用）
    withEphemeralPi: vi.fn(async <T,>(_sessionFile: string, fn: (c: IPiEngine) => Promise<T>) =>
      fn(ephemeralClient as unknown as IPiEngine)),
  } as unknown as IProcessManager

  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore

  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
  } as unknown as ISessionStore

  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)

  return {
    lifecycle, svc, pm, sessionStore, clientMap, ephemeralClient,
    /**
     * 手动挂载活跃 session + client（rename 用例直入活跃分支）。
     * S3 迁移：挂载从 svc.getSession stub 数据源随迁为真 registerSession（Map 所有者），
     * 返回注册记录供用例持有——renameSession 的内存 label 写发生在该对象上。
     */
    mountActive: async (id: string, client: MockClient, label = '旧名') => {
      clientMap.set(id, client)
      return lifecycle.registerSession(id, client as unknown as IPiEngine, '/repo', label)
    },
  }
}


type Env = ReturnType<typeof makeEnv>

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-rename', () => {
// ── Tests ─────────────────────────────────────────────────────────

describe('SessionLifecycle · W1 label 链路切 pi set_session_name RPC', () => {
  let env: Env
  let tmpDir: string
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    env = makeEnv()
    tmpDir = mkdtempSync(join(tmpdir(), 'w1-rename-'))
    // RPC 降级路径的 console.error 静音（防噪 + 可断言）
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    setMigrationGate(Promise.resolve())
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  // ── 断言组 1：活跃 rename 走 RPC ─────────────────────────────────
  describe('断言组 1：活跃 session rename → set_session_name RPC（不直写）', () => {
    it('活跃 rename 调 client.setSessionName(newName)，不再调 persistSessionName', async () => {
      const client = makeClient()
      const session = await env.mountActive('sid-1', client, '旧名')

      await env.lifecycle.renameSession('sid-1', '重构计划')

      expect(client.setSessionName).toHaveBeenCalledTimes(1)
      expect(client.setSessionName).toHaveBeenCalledWith('重构计划')
      // 直写路径已随 W11 全删（persistSessionName 不存在），回归检查由 R1 承担
      // 内存 label 更新（label 只有内存态一份数据——label 实例已撤销，PR #185 MF1）
      expect(session.label).toBe('重构计划')
      // 列表缓存失效仍触发（侧栏立即显示新名）
      expect(env.sessionStore.invalidateScanCache).toHaveBeenCalled()
      expect(env.sessionStore.refreshAll).toHaveBeenCalled()
    })

    it('pi client 不可用（崩溃窗口）→ throw，不静默丢写、内存保留旧名', async () => {
      // S3 迁移：真 registerSession 注册（不挂 client：pm.getClient 返回 undefined）
      const session = await env.lifecycle.registerSession('sid-2', {} as unknown as IPiEngine, '/repo', '旧名')

      await expect(env.lifecycle.renameSession('sid-2', '新名')).rejects.toThrow('pi process is not available')

      // 先 RPC 后改内存：失败时旧名保留可重试
      expect(session.label).toBe('旧名')
    })

    it('RPC 失败（success:false / 超时 reject）→ throw 给上层 toast，内存保留旧名', async () => {
      const client = makeClient({
        setSessionName: vi.fn<(name: string) => Promise<unknown>>()
          .mockRejectedValue(new Error('RPC command "set_session_name" failed')),
      })
      const session = await env.mountActive('sid-3', client, '旧名')

      await expect(env.lifecycle.renameSession('sid-3', '新名')).rejects.toThrow('set_session_name')

      expect(session.label).toBe('旧名')
    })
  })

  // ── 断言组 2：create / fork 语义性 label 走 RPC（A' 分流）────────────
  describe('断言组 2：create / forkSession 语义性 label → set_session_name RPC（A\'）', () => {
    it("create(派生预览名，默认无 persistLabel) → setSessionName 不被调（A' display-only，防覆盖检查恢复）", async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-1', sessionFile: join(tmpDir, 'pi-1.jsonl') }),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.create(tmpDir, '修复登录bu…')

      // A'（2026-08-24）：前端派生预览名不持久化——pi 内存 sessionName 保持空，
      // pi-rename-session 防覆盖检查照常通过（W1 曾持久化预览名致 auto-rename 全量失效）
      expect(client.setSessionName).not.toHaveBeenCalled()
    })

    it('create(语义性 label + persistLabel=true) → client 就绪后调 setSessionName(label)', async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-1', sessionFile: join(tmpDir, 'pi-1.jsonl') }),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.create(tmpDir, 'handoff from src', { persistLabel: true })

      expect(client.setSessionName).toHaveBeenCalledTimes(1)
      expect(client.setSessionName).toHaveBeenCalledWith('handoff from src')
    })

    it('create 语义性 label 的 RPC 失败不阻断 create（summary 正常返回 + console.error 上报）', async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-2', sessionFile: join(tmpDir, 'pi-2.jsonl') }),
        setSessionName: vi.fn<(name: string) => Promise<unknown>>()
          .mockRejectedValue(new Error('RPC command "set_session_name" timed out')),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      const summary = await env.lifecycle.create(tmpDir, 'handoff from src', { persistLabel: true })

      // 不阻断：session 正常创建，label 留内存显示
      expect(summary.id).toBe('pi-2')
      expect(summary.label).toBe('handoff from src')
      // 上报失败（恢复动作 = 手动 rename 重试）
      expect(consoleErrorSpy).toHaveBeenCalled()
    })

    it('forkSession(显式 label) → switchSession 成功后调 setSessionName(label)', async () => {
      const sourceFile = join(tmpDir, 'src.jsonl')
      writeFileSync(sourceFile, '{"type":"session","id":"src-1"}\n')
      const forkedFile = join(tmpDir, 'fork-1.jsonl')
      writeFileSync(forkedFile, '{"type":"session","id":"fork-1"}\n')

      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'src-1', filePath: sourceFile, cwd: tmpDir, name: 'src',
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
      })
      const { createForkedSessionFile } = await import('../src/services/session/session-fork.js')
      vi.mocked(createForkedSessionFile).mockResolvedValue({ filePath: forkedFile, sessionId: 'fork-1', sourceFilePath: sourceFile })

      const client = makeClient()
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.forkSession('src-1', 'e1', true, 'fork 显式名')

      expect(client.setSessionName).toHaveBeenCalledTimes(1)
      expect(client.setSessionName).toHaveBeenCalledWith('fork 显式名')
    })
  })

  // ── 断言组 3：派生 label 不触发 RPC ──────────────────────────────
  describe('断言组 3：派生 label（basename(cwd)）不触发 RPC、不持久化', () => {
    it('create 不传 label → 显示用 basename(cwd)，不调 setSessionName、不直写', async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-3', sessionFile: join(tmpDir, 'pi-3.jsonl') }),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.create(tmpDir)

      // 派生值仅作显示（registerSession 把 basename 落进内存 session.label），不进任何持久化路径。
      // S3 迁移：断言观察点从 svc.initializeManagedSession 传参随迁为真 registerSession 的
      // 注册结果（Map 记录字段），断言语义不变。
      const session = env.lifecycle.get('pi-3')
      expect(session?.cwd).toBe(tmpDir)
      expect(session?.label).toBe(basename(tmpDir))
      expect(session?.sessionFilePath).toBe(join(tmpDir, 'pi-3.jsonl'))
      expect(client.setSessionName).not.toHaveBeenCalled()
    })

    it('forkSession 不传 label → 同样不调 setSessionName', async () => {
      const sourceFile = join(tmpDir, 'src2.jsonl')
      writeFileSync(sourceFile, '{"type":"session","id":"src-2"}\n')
      const forkedFile = join(tmpDir, 'fork-2.jsonl')
      writeFileSync(forkedFile, '{"type":"session","id":"fork-2"}\n')

      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'src-2', filePath: sourceFile, cwd: tmpDir, name: 'src',
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
      })
      const { createForkedSessionFile } = await import('../src/services/session/session-fork.js')
      vi.mocked(createForkedSessionFile).mockResolvedValue({ filePath: forkedFile, sessionId: 'fork-2', sourceFilePath: sourceFile })

      const client = makeClient()
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.forkSession('src-2', 'e1', true)

      expect(client.setSessionName).not.toHaveBeenCalled()
    })
  })

  // ── 断言组 4：非活跃分支切短命 pi（W11）───────────────────────────
  describe('断言组 4：非活跃 rename → withEphemeralPi 附着 + set_session_name RPC（W11）', () => {
    it('非活跃 rename → withEphemeralPi(filePath, fn)，fn 内 setSessionName(newName)', async () => {
      const file = join(tmpDir, 'inactive.jsonl')
      writeFileSync(file, '{"type":"session","id":"scan-1"}\n')
      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'scan-1', filePath: file, cwd: tmpDir, name: null,
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
      })

      await env.lifecycle.renameSession('scan-1', '短命 pi 改名')

      // 附着目标文件（短命 pi spawn → switchSession(file) → RPC → kill 由 pm 负责）
      expect(env.pm.withEphemeralPi).toHaveBeenCalledTimes(1)
      expect(env.pm.withEphemeralPi).toHaveBeenCalledWith(file, expect.any(Function))
      // fn 内经附着的 client 调 set_session_name（session JSONL 由 pi 写）
      expect(env.ephemeralClient.setSessionName).toHaveBeenCalledTimes(1)
      expect(env.ephemeralClient.setSessionName).toHaveBeenCalledWith('短命 pi 改名')
      expect(env.sessionStore.invalidateScanCache).toHaveBeenCalled()
      expect(env.sessionStore.refreshAll).toHaveBeenCalled()
    })

    it('withEphemeralPi 失败（spawn 失败 / 附着超时 / RPC 失败）→ throw，可重试', async () => {
      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'scan-err', filePath: join(tmpDir, 'missing.jsonl'), cwd: tmpDir, name: null,
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
      })
      vi.mocked(env.pm.withEphemeralPi).mockRejectedValueOnce(
        new Error('Ephemeral pi attach timed out after 5000ms'))

      await expect(env.lifecycle.renameSession('scan-err', '新名'))
        .rejects.toThrow('Ephemeral pi attach timed out')
      // 失败不触发列表失效（无变更）
      expect(env.sessionStore.invalidateScanCache).not.toHaveBeenCalled()
    })

    it('扫描目标不存在 → throw 含 sessionId 与恢复指引，不附着（p1p4-closure W1 D3：旧静默 no-op 已判缺陷移除）', async () => {
      vi.mocked(env.svc.findScannedSession).mockReturnValue(undefined)

      await expect(env.lifecycle.renameSession('ghost', '新名'))
        .rejects.toThrow(/ghost/)
      await expect(env.lifecycle.renameSession('ghost', '新名'))
        .rejects.toThrow(/refresh the sidebar/)
      expect(env.pm.withEphemeralPi).not.toHaveBeenCalled()
    })
  })
})
});

// ======================================================================
// ← session-lifecycle-trash-error-chain.test.ts
// ======================================================================

function makeTmpSessionFile(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'trash-error-chain-'))
  const file = join(dir, 'session-under-delete.jsonl')
  writeFileSync(file, '{}\n', 'utf-8')
  return { dir, file }
}


function trashFailure(): Error {
  return new Error(
    '移入废纸篓失败（Finder 未在 5s 内响应或命令失败）。文件已保留在原位置，未做任何删除：x。👉 稍后重试删除；或手动在访达中将该文件拖入废纸篓。',
  )
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-trash-error-chain', () => {
describe('G4/u-h4: trash 失败错误链路端到端（throw 必达调用方，永不静默成功）', () => {
  let tmpFile: string
  let tmpDir: string

  beforeEach(() => {
    trashMock.mockReset().mockRejectedValue(trashFailure())
    ;({ dir: tmpDir, file: tmpFile } = makeTmpSessionFile())
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('① 中间层传播：PiSessionStore.trash 把 infra trash 的 rejection 原样上抛（不再吞成 unhandledRejection）', async () => {
    const { store } = makeSessionLifecycleFixture()
    await expect(store.trash(tmpFile)).rejects.toThrow('移入废纸篓失败')
  })

  it('② scanned 形态端到端：lifecycle.delete 上抛 + 文件保留在原位置（G4：要么废纸篓要么原地报错）', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(scannedEntry('s-trash-1', tmpFile))

    await expect(lifecycle.delete('s-trash-1')).rejects.toThrow('移入废纸篓失败')
    // trash 失败 = 文件保留（存在性是用户可验证的恢复前提）
    expect(existsSync(tmpFile)).toBe(true)
  })

  it('③ active 形态端到端：会话已终止（detach/destroy/removeEntry）+ delete 上抛 + 文件保留（V4-1 active 新语义）', async () => {
    const { lifecycle, svc, pm } = makeSessionLifecycleFixture()
    // S3 迁移跟移：active 判定读 lifecycle 自持 Map（this.get），真 registerSession 注册
    // （sessionFilePath 指向 tmp 文件），不再 stub svc.getSession（接口已无此方法）
    await lifecycle.registerSession('s-active-1', {} as unknown as IPiEngine, '/p', 'label', tmpFile)

    await expect(lifecycle.delete('s-active-1')).rejects.toThrow('移入废纸篓失败')
    // 会话已终止 + 条目已移除（报错发生在清理之后，显式声明的 active 形态语义）
    expect(pm.destroySession).toHaveBeenCalledWith('s-active-1')
    expect(svc.removeSessionEntry).toHaveBeenCalledWith('s-active-1')
    expect(existsSync(tmpFile)).toBe(true)
  })

  it('④ deleteByCwd 聚合：trash 失败项进 failed[]（error 含恢复指引），不中断批量', async () => {
    const { lifecycle, svc, store } = makeSessionLifecycleFixture()
    ;(store.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's-trash-1', cwd: '/p', filePath: tmpFile },
    ])
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(scannedEntry('s-trash-1', tmpFile))

    const result = await lifecycle.deleteByCwd('/p')
    expect(result.deleted).toEqual([])
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0]?.sessionId).toBe('s-trash-1')
    expect(result.failed[0]?.error).toContain('移入废纸篓失败')
    expect(result.failed[0]?.error).toContain('稍后重试')
  })

  it('⑤ handler 层：session.delete 遇 trash 失败 → 错误上抛、绝不 reply session.deleted（sendError 归 server.ts 外层收尾）', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(scannedEntry('s-trash-1', tmpFile))
    const ctx = {
      send: vi.fn(),
      reply: vi.fn(),
      sendError: vi.fn(),
      sessionService: { delete: lifecycle.delete.bind(lifecycle) },
      nextPushId: vi.fn().mockReturnValue('p1'),
      // 摘要增量通知 spy（ctx 现行必选成员；曾残留已退役的 broadcastSessionList: vi.fn() 死重）
      notifySessionChanged: vi.fn(),
      notifySessionRemoved: vi.fn(),
      notifySessionsRemoved: vi.fn(),
    }
    const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
    const msg = { type: 'session.delete', id: 'm1', payload: { sessionId: 's-trash-1' } } as unknown as ClientMessage

    // handler 不吞错误（真实链：lifecycle → store → infra trash 全真实，仅 trash 注入故障）
    await expect(handler.handleSessionMessage(msg, {} as never)).rejects.toThrow('移入废纸篓失败')
    // 关键：renderer 收不到 session.deleted 成功 reply（否则误判删除成功）
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
});
// ======================================================================
// ← test/contract-hardening.test.ts
// ======================================================================

/**
 * contract-hardening.test.ts — api-contract-hardening slice 单元验收
 * （S3-W1 + S3-W2 + S3-W3 窄校验 + S3-W4 限流/毒化隔离）
 *
 * 覆盖：
 * - 命令执行链复合键：插件 B 无法覆盖/注销插件 A 的同名命令（register/unregister
 *   按 `pluginId:commandId` 复合键隔离）；commandId 含 ':' 被拒；sandbox 通道
 *   身份覆写后伪冒 pluginId 不改变键归属
 * - tool/hook 注销归属隔离（MF-1，D7 同语义）：tools.unregister 校验 toolKey
 *   前缀 `${pluginId}:`、hooks.unregister 比对 entry.pluginId，跨插件注销 no-op；
 *   sandbox 通道身份覆写后伪冒 pluginId 无法跨插件注销
 * - runtime→Worker 发送段闭环：executeCommand 经 rpcServer.notify 发
 *   plugin.commands.invoke（mock Worker port 收到），Worker 经
 *   plugin.commands.invoke.result 回传结果/错误 → pending resolve/reject
 * - sessions 定向投递：registerCreate/registerDestroy 建注册表（handlerId →
 *   workerId），didCreate/didDestroy 只投递到注册 Worker；unregister /
 *   clearForPlugin 停止投递
 * - sessions 创建入口收敛：lifecycle create / restoreSession / forkSession 三处
 *   spawn 路径均触发 notifySessionCreated；销毁汇聚点 removeSessionEntry 触发
 *   onSessionDestroyed
 * - events 面：api.events.on 调用即抛 NOT_IMPLEMENTED（含 issue 指引）；emit 已接
 *   plugin.event 上报通道（真实往返用例在 plugin-provider-access-plugin-side.test.ts）
 * - CT-U1（S3-W3）：40+ RPC 方法 params 畸形输入（缺字段/错类型/越界键）返回
 *   INVALID_* 结构化错误（error.code）且零写副作用；asString/asSafeKey/
 *   asBoundedString 工具正反例
 * - CT-D3（S3-W4）：notify 每插件令牌桶（默认 20 条/s，超限丢弃记日志）；
 *   message >8KB 拒；常量可配置（构造参数覆盖 shared SSOT 默认值）
 *
 * 运行：cd packages/runtime && TAIJI_TEST_INTEGRATION=1 npx vitest run test/test-extra1.test.ts
 */

// 本节 import 增量（vitest / node:fs / node:path / node:os / SessionLifecycle /
// setMigrationGate / session-internal 类型 / 各 ports 类型 / WorkspaceService /
// SessionSummary / IManagedSessionView 等与文件头部集合重合，已去重；本节的
// session-fork 模块 mock 与文件头部既有注册逐字相同，沿用单次注册）。
import { PluginRpcServer } from '../src/services/plugin-service/plugin-rpc-server.js'
import type { WorkerPort } from '../src/services/plugin-service/plugin-rpc-server.js'
import {
  registerCommandRpcHandlers,
  commandCompositeKey,
  COMMAND_RPC_METHODS,
} from '../src/services/plugin-service/api/commands-api.js'
import type { CommandRegistration } from '../src/services/plugin-service/api/commands-api.js'
import {
  SessionEventDispatch,
  SESSION_EVENT_METHODS,
  registerSessionRpcHandlers,
} from '../src/services/plugin-service/api/session-api.js'
import { registerAgentRpcHandlers } from '../src/services/plugin-service/api/agent-api.js'
import { registerConfigRpcHandlers } from '../src/services/plugin-service/api/config-api.js'
import { registerStorageRpcHandlers } from '../src/services/plugin-service/api/storage-api.js'
import { registerSessionDataRpcHandlers } from '../src/services/plugin-service/api/session-data-api.js'
import { registerUiRpcHandlers } from '../src/services/plugin-service/api/ui-api.js'
import { registerViewRpcHandlers } from '../src/services/plugin-service/api/views-api.js'
import { registerWorkspaceRpcHandlers } from '../src/services/plugin-service/api/workspace-api.js'
import { registerToolRpcHandlers } from '../src/services/plugin-service/tool-api.js'
import { registerHookRpcHandlers } from '../src/services/plugin-service/hook-api.js'
import { NotifyRateLimiter, registerNotifyRpcHandler } from '../src/services/plugin-service/api/notify-api.js'
import { asBoundedString, asSafeKey, asString } from '../src/services/plugin-service/validation.js'
import { PLUGIN_NOTIFY_LIMITS } from '@taiji/shared'
import type { SendPromptReason } from '@taiji/shared'
import type { SessionInfo } from '../src/services/plugin-service/plugin-types.js'
import { PluginService } from '../src/services/plugin-service/plugin-service.js'
import { createAgentAPI } from '../src/services/plugin-service/plugin-bootstrap.js'
import { SessionService } from '../src/services/session/session-service.js'
import type { IExtensionService, IMessageBroker } from '../src/interfaces.js'
import type { ScannedSession } from '../src/services/session/types.js'

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('contract-hardening', () => {
// ══════════════════════════════════════════════════════════════════
// 共用测试基建
// ══════════════════════════════════════════════════════════════════

/** 记录 postMessage 收到的消息（plugin-rpc.test.ts 同款） */
function createMockPort(): WorkerPort & { messages: Array<Record<string, unknown>> } {
  const messages: Array<Record<string, unknown>> = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg as Record<string, unknown>)
    },
  }
}

function createMockBroker(): IMessageBroker {
  return { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
}

/** 从 mock port 收到的消息中提取全部 rpc 通知（method + params） */
function notificationsOf(port: { messages: Array<Record<string, unknown>> }): Array<{ method: string; params: Record<string, unknown> }> {
  return port.messages
    .filter(m => m.type === 'rpc' && (m as { notification?: unknown }).notification)
    .map(m => {
      const n = (m as { notification: { method: string; params: Record<string, unknown> } }).notification
      return { method: n.method, params: n.params }
    })
}

/** 构造最小 lifecycle 环境（session-lifecycle-gate.test.ts 同款模式） */
function makeLifecycleEnv() {
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, label: `label-${s.id}`, cwd: '/tmp', status: 'active',
      lastActiveAt: Date.now(),
    })),
    findScannedSession: vi.fn((): ScannedSession | undefined => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    // S3-W2 被测收敛点
    notifySessionCreated: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }
  const client = {
    getState: vi.fn(async () => ({ sessionId: 'sess-1', sessionFile: undefined })),
    switchSession: vi.fn(async () => undefined),
  }
  const pm = {
    createSession: vi.fn(async () => client),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => undefined),
    // D5② 短路预检读点（session-dead-structural-fixes）：undefined = 无 client → 不短路 → 全流程。
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { svc, pm, configStore, sessionStore, workspaceService, client, lifecycle }
}

// ══════════════════════════════════════════════════════════════════
// S3-W1 — 命令表复合键隔离
// ══════════════════════════════════════════════════════════════════

describe('命令表复合键隔离（pluginId:commandId）', () => {
  let rpc: PluginRpcServer
  let registry: Map<string, CommandRegistration>
  let port: ReturnType<typeof createMockPort>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    registry = new Map()
    port = createMockPort()
    rpc.registerWorker('w1', port)
    registerCommandRpcHandlers(rpc, {
      registry,
      broadcastRegistered: vi.fn(),
      deliverInvokeResult: vi.fn(),
    })
  })

  function dispatchRegister(workerId: string, pluginId: string, commandId: string, handlerId: string): Promise<void> {
    return rpc.dispatch(workerId, {
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 100000),
      method: COMMAND_RPC_METHODS.register,
      params: { pluginId, command: { id: commandId }, handlerId },
    })
  }

  it('插件 A 与插件 B 注册同名命令 x：registry 两条共存，B 不覆盖 A', async () => {
    await dispatchRegister('w1', 'A', 'x', 'h-A')
    await dispatchRegister('w1', 'B', 'x', 'h-B')

    expect(registry.get(commandCompositeKey('A', 'x'))).toMatchObject({ pluginId: 'A', handlerId: 'h-A' })
    expect(registry.get(commandCompositeKey('B', 'x'))).toMatchObject({ pluginId: 'B', handlerId: 'h-B' })
    expect(registry.size).toBe(2)
  })

  it('插件 B 注销 x 只删自身（B:x），A:x 不受影响', async () => {
    await dispatchRegister('w1', 'A', 'x', 'h-A')
    await dispatchRegister('w1', 'B', 'x', 'h-B')

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 2,
      method: COMMAND_RPC_METHODS.unregister,
      params: { pluginId: 'B', commandId: 'x' },
    })

    expect(registry.has(commandCompositeKey('A', 'x'))).toBe(true)
    expect(registry.has(commandCompositeKey('B', 'x'))).toBe(false)
  })

  it('插件 B 传注入形态 commandId="A:x" 注销：键为 B:A:x（不存在），A:x 原样保留', async () => {
    await dispatchRegister('w1', 'A', 'x', 'h-A')

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 3,
      method: COMMAND_RPC_METHODS.unregister,
      params: { pluginId: 'B', commandId: 'A:x' },
    })

    expect(registry.has(commandCompositeKey('A', 'x'))).toBe(true)
    expect(registry.size).toBe(1)
  })

  it('register 拒绝含 ":" 的 commandId（复合键注入防护），注册失败返回错误响应', async () => {
    await dispatchRegister('w1', 'B', 'A:x', 'h-inject')

    expect(registry.size).toBe(0)
    const responses = port.messages.filter(m => m.type === 'rpc' && (m as { response?: unknown }).response)
    const last = responses[responses.length - 1] as { response: { error?: { message: string } } }
    expect(last.response.error?.message).toContain('INVALID_COMMAND_ID')
  })

  it('sandbox 通道身份覆写：插件 B 伪冒 pluginId="A" 注册，键仍按通道身份 B 隔离', async () => {
    // 宿主已注册的通道身份（security slice resolveIdentity 同款装配）
    rpc.registerIdentity('w1', { trustLevel: 'sandbox', pluginId: 'B' })
    await dispatchRegister('w1', 'A', 'x', 'h-spoof') // 消息体自报 pluginId='A'

    // dispatch 身份覆写后 params.pluginId 被强制改为 'B' → 键 B:x，A:x 未被伪造
    expect(registry.has(commandCompositeKey('A', 'x'))).toBe(false)
    expect(registry.get(commandCompositeKey('B', 'x'))).toMatchObject({ pluginId: 'B', handlerId: 'h-spoof' })
  })
})

// ──────────────────────────────────────────────────────────
// MF-1 — tool/hook 注销归属隔离（D7：与 commands 域复合键语义对齐）
// ──────────────────────────────────────────────────────────

describe('tool/hook 注销归属隔离（D7）', () => {
  let rpc: PluginRpcServer
  let toolRegistry: Map<string, unknown>
  let hookRegistry: Map<string, Array<{ pluginId: string; handlerId: string; priority: number }>>
  let port: ReturnType<typeof createMockPort>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    toolRegistry = new Map()
    hookRegistry = new Map()
    port = createMockPort()
    rpc.registerWorker('w1', port)
    registerToolRpcHandlers(rpc, {
      toolRegistry: toolRegistry as never,
    })
    registerHookRpcHandlers(rpc, {
      hookRegistry: hookRegistry as never,
      getDescriptor: () => undefined,
    })
  })

  function seedTool(pluginId: string, name: string): void {
    toolRegistry.set(`${pluginId}:${name}`, {
      pluginId,
      handlerId: `${pluginId}:${name}`,
      schema: { name, description: '', parameters: {} },
    })
  }

  function seedHook(pluginId: string, handlerId: string, hookType = 'onPiEvent'): void {
    const entries = hookRegistry.get(hookType) ?? []
    entries.push({ pluginId, handlerId, priority: 200 })
    hookRegistry.set(hookType, entries)
  }

  it('tools.unregister：插件 B 传 A:xxx → no-op，A 的注册不受影响；B 注销自身前缀正常删除', async () => {
    seedTool('A', 'xxx')
    seedTool('B', 'yyy')

    // B 试图注销 A 的工具（裸 toolKey 无归属校验时会被删）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 1, method: 'plugin.tools.unregister',
      params: { pluginId: 'B', toolKey: 'A:xxx' },
    })
    expect(toolRegistry.has('A:xxx')).toBe(true)

    // B 注销自身工具 → 删除
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 2, method: 'plugin.tools.unregister',
      params: { pluginId: 'B', toolKey: 'B:yyy' },
    })
    expect(toolRegistry.has('B:yyy')).toBe(false)
  })

  it('tools.unregister：sandbox 通道身份覆写后 B 伪冒 pluginId="A" 仍无法删 A 的工具', async () => {
    rpc.registerIdentity('w1', { trustLevel: 'sandbox', pluginId: 'B' })
    seedTool('A', 'xxx')

    // 消息体自报 pluginId='A'，dispatch 覆写为通道身份 'B' → 前缀不匹配 → no-op
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 3, method: 'plugin.tools.unregister',
      params: { pluginId: 'A', toolKey: 'A:xxx' },
    })
    expect(toolRegistry.has('A:xxx')).toBe(true)
  })

  it('hooks.unregister：插件 B 传 hook_A_1 → no-op，A 的条目不受影响；B 注销自身正常删除', async () => {
    seedHook('A', 'hook_A_1')
    seedHook('B', 'hook_B_1')

    // B 试图注销 A 的 handler（handlerId 格式 hook_${pluginId}_${n} 可猜测）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 4, method: 'plugin.hooks.unregister',
      params: { pluginId: 'B', hookType: 'onPiEvent', handlerId: 'hook_A_1' },
    })
    expect(hookRegistry.get('onPiEvent')!.some(e => e.handlerId === 'hook_A_1')).toBe(true)

    // B 注销自身 handler → 条目被删（该类型仅剩 A 的条目，hookType 键保留）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 5, method: 'plugin.hooks.unregister',
      params: { pluginId: 'B', hookType: 'onPiEvent', handlerId: 'hook_B_1' },
    })
    const entries = hookRegistry.get('onPiEvent')!
    expect(entries.some(e => e.handlerId === 'hook_B_1')).toBe(false)
    expect(entries.some(e => e.handlerId === 'hook_A_1')).toBe(true)
  })

  it('hooks.unregister：sandbox 通道身份覆写后 B 伪冒 pluginId="A" 仍无法删 A 的 handler', async () => {
    rpc.registerIdentity('w1', { trustLevel: 'sandbox', pluginId: 'B' })
    seedHook('A', 'hook_A_1')

    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 6, method: 'plugin.hooks.unregister',
      params: { pluginId: 'A', hookType: 'onPiEvent', handlerId: 'hook_A_1' },
    })
    expect(hookRegistry.get('onPiEvent')!.some(e => e.handlerId === 'hook_A_1')).toBe(true)
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W1 — runtime→Worker 发送段闭环（executeCommand → invoke 通知 → result 回传）
// ══════════════════════════════════════════════════════════════════

describe('命令执行发送段闭环（executeCommand → plugin.commands.invoke → invoke.result）', () => {
  let tmpDir: string
  let service: PluginService
  let rpcServer: PluginRpcServer
  let port: ReturnType<typeof createMockPort>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'contract-cmd-'))
    const registryMock = {
      getDescriptor: vi.fn(() => ({ pluginId: 'p1', pluginPath: '/tmp/p1' })),
      getAllDescriptors: () => [],
    }
    service = new PluginService(registryMock as never, createMockBroker(), { configDir: tmpDir })
    // 真实 RPC 方法注册（含 plugin.commands.invoke.result）
    ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
    rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
    port = createMockPort()
    rpcServer.registerWorker('w1', port)
    // 预置命令注册表条目（register 链路由复合键用例覆盖；此处聚焦发送段）。
    // workerId='w1' 与回传 dispatch 来源一致（D2 回传归属校验比对基准）
    const commandRegistry = (service as unknown as { commandRegistry: Map<string, CommandRegistration> }).commandRegistry
    commandRegistry.set(commandCompositeKey('p1', 'cmd1'), {
      commandId: 'cmd1', pluginId: 'p1', handlerId: 'h1', workerId: 'w1', registeredAt: Date.now(),
    })
    // host 替换：getWorkerHandle 返回受控 workerId（PluginHost 真实装配归集成层）
    ;(service as unknown as {
      host: { getWorkerHandle: (pluginId: string) => { workerId: string } | undefined }
    }).host = { getWorkerHandle: () => ({ workerId: 'w1' }) }
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 模拟 Worker 侧 invoke.result 回传（经真实 dispatch → deliverInvokeResult → pending） */
  function workerReplies(handlerId: string, payload: { result?: unknown; error?: unknown }): Promise<void> {
    return rpcServer.dispatch('w1', {
      jsonrpc: '2.0',
      id: 99000 + Math.floor(Math.random() * 999),
      method: COMMAND_RPC_METHODS.invokeResult,
      params: { handlerId, ...payload },
    })
  }

  it('executeCommand 向 Worker 发 plugin.commands.invoke（handlerId+args）并经 result 回传拿到返回值', async () => {
    const pending = service.executeCommand('p1', 'cmd1', { x: 1 })
    // 发送段：Worker port 收到 invoke 通知（方法名常量 + 复合键对应的 handlerId）
    await vi.waitFor(() => {
      const invokes = notificationsOf(port).filter(n => n.method === COMMAND_RPC_METHODS.invoke)
      expect(invokes).toHaveLength(1)
      expect(invokes[0]!.params).toEqual({ handlerId: 'h1', args: { x: 1 } })
    }, { interval: 1 })

    await workerReplies('h1', { result: 'result-ok' })
    await expect(pending).resolves.toBe('result-ok')
  })

  it('Worker 回传 error 字段：executeCommand 以含错误信息的 Error reject', async () => {
    const pending = service.executeCommand('p1', 'cmd1', {})
    await vi.waitFor(() => {
      expect(notificationsOf(port).some(n => n.method === COMMAND_RPC_METHODS.invoke)).toBe(true)
    }, { interval: 1 })

    await workerReplies('h1', { error: 'handler blew up' })
    await expect(pending).rejects.toThrow('handler blew up')
  })

  it('executeCommand 查复合键：未注册的命令（B:x 未注册）报 Command not found 且不发通知', async () => {
    await expect(service.executeCommand('B', 'x', {})).rejects.toThrow('Command not found: B:x')
    expect(notificationsOf(port).some(n => n.method === COMMAND_RPC_METHODS.invoke)).toBe(false)
  })

  it('并发执行同一命令被拒绝（pending 登记表防覆盖）', async () => {
    const first = service.executeCommand('p1', 'cmd1', {})
    await expect(service.executeCommand('p1', 'cmd1', {})).rejects.toThrow('already executing')
    // 收尾：resolve 第一个，避免悬挂 timer
    await workerReplies('h1', { result: undefined })
    await expect(first).resolves.toBeUndefined()
  })
})

// ══════════════════════════════════════════════════════════════════
// D2 — invoke.result 回传归属校验（handlerId 必须属于来源通道）
// ══════════════════════════════════════════════════════════════════

describe('invoke.result 回传归属校验（D2 回传段：handlerId 必须属于来源通道）', () => {
  let tmpDir: string
  let service: PluginService
  let rpcServer: PluginRpcServer
  let portA: ReturnType<typeof createMockPort>
  let portB: ReturnType<typeof createMockPort>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'contract-cmdown-'))
    const registryMock = {
      getDescriptor: vi.fn(() => ({ pluginId: 'p1', pluginPath: '/tmp/p1' })),
      getAllDescriptors: () => [],
    }
    service = new PluginService(registryMock as never, createMockBroker(), { configDir: tmpDir })
    ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
    rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
    portA = createMockPort()
    portB = createMockPort()
    rpcServer.registerWorker('wA', portA)
    rpcServer.registerWorker('wB', portB)
    // 命令 p1:cmd1 的执行 Worker 是通道 A（executeCommand 经它发 invoke 通知）
    ;(service as unknown as {
      host: { getWorkerHandle: (pluginId: string) => { workerId: string } | undefined }
    }).host = { getWorkerHandle: () => ({ workerId: 'wA' }) }
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 归属拒绝类 warn 的全部调用文案（滤除无关 warn，如 broadcastFn 缺失提示） */
  function ownershipWarnMessages(): string[] {
    return warnSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .filter((msg: string) => msg.includes('invoke result'))
  }

  /** 经真实 register dispatch 在通道 A 注册命令 p1:cmd1（registration.workerId 由 ctx 捕获为 'wA'） */
  function registerOnA(handlerId: string): Promise<void> {
    return rpcServer.dispatch('wA', {
      jsonrpc: '2.0',
      id: 880000 + Math.floor(Math.random() * 999),
      method: COMMAND_RPC_METHODS.register,
      params: { pluginId: 'p1', command: { id: 'cmd1' }, handlerId },
    })
  }

  /** 从指定通道回传 invoke.result（workerId 即来源通道，归属校验比对对象） */
  function replyFrom(workerId: string, handlerId: string, payload: { result?: unknown; error?: unknown }): Promise<void> {
    return rpcServer.dispatch(workerId, {
      jsonrpc: '2.0',
      id: 890000 + Math.floor(Math.random() * 999),
      method: COMMAND_RPC_METHODS.invokeResult,
      params: { handlerId, ...payload },
    })
  }

  it('register 从 ctx 捕获注册通道：registration.workerId = 来源 workerId（通道身份，非消息体自报）', async () => {
    await registerOnA('h-A')
    const commandRegistry = (service as unknown as { commandRegistry: Map<string, CommandRegistration> }).commandRegistry
    expect(commandRegistry.get(commandCompositeKey('p1', 'cmd1'))?.workerId).toBe('wA')
  })

  it('a) 通道 B 伪造通道 A 的 handlerId 回 result：pending 不被 resolve，合法通道回传仍可达', async () => {
    await registerOnA('h-A')
    const pending = service.executeCommand('p1', 'cmd1', {}) // 故意不 await：保持挂起观察
    // 发送段已到通道 A
    expect(notificationsOf(portA).some(n => n.method === COMMAND_RPC_METHODS.invoke)).toBe(true)

    // 通道 B（wB）伪造 h-A 的成功回传
    await replyFrom('wB', 'h-A', { result: 'forged' })

    // 拒绝投递落宿主日志：含 handlerId + 双方 workerId（可直接排查）
    const warns = ownershipWarnMessages()
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('h-A')
    expect(warns[0]).toContain('wA')
    expect(warns[0]).toContain('wB')

    // pending 保持挂起（未被 forged resolve；无墙钟——不超时 reject，挂到合法回传）。
    // 若归属校验缺失，pending 已被 resolve('forged')，此断言失败。
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    // 收尾：来源通道的合法回传仍可达（归属校验只拒伪造，不拒合法投递）
    await replyFrom('wA', 'h-A', { result: 'legit-late' })
    await expect(pending).resolves.toBe('legit-late')
  })

  it('b) 通道 A 自身回传（归属一致）：pending 正常 resolve，无归属拒绝日志', async () => {
    await registerOnA('h-A')
    const pending = service.executeCommand('p1', 'cmd1', {})

    await replyFrom('wA', 'h-A', { result: 'legit' })

    await expect(pending).resolves.toBe('legit')
    expect(ownershipWarnMessages()).toHaveLength(0)
  })

  it('c) handlerId 无对应 registration（执行中被注销）：即使归属通道正确也拒绝投递，pending 保持挂起', async () => {
    await registerOnA('h-A')
    const pending = service.executeCommand('p1', 'cmd1', {})

    // 执行期间命令被注销（registration 清除——插件禁用/crash 清理的对偶场景）
    await rpcServer.dispatch('wA', {
      jsonrpc: '2.0', id: 888001, method: COMMAND_RPC_METHODS.unregister,
      params: { pluginId: 'p1', commandId: 'cmd1' },
    })
    // 来源通道正确（wA），但注册表已无该 handlerId 条目 → fail-closed 拒绝
    await replyFrom('wA', 'h-A', { result: 'late' })

    const warns = ownershipWarnMessages()
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('h-A')

    // pending 保持挂起（无墙钟——不超时 reject；等待挂到插件卸载 rejectAll）
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    // 收尾：模拟插件卸载的 rejectAll（registration 已清，该 pending 无合法回传可达）
    const invokes = (service as unknown as { commandInvokes: { rejectAll: (e: Error) => void } }).commandInvokes
    invokes.rejectAll(new Error('plugin unloaded'))
    await expect(pending).rejects.toThrow('plugin unloaded')
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W2 — session 事件注册表定向投递
// ══════════════════════════════════════════════════════════════════

describe('session 事件注册表定向投递（registerCreate → didCreate）', () => {
  let rpc: PluginRpcServer
  let dispatchTable: SessionEventDispatch
  let portA: ReturnType<typeof createMockPort>
  let portB: ReturnType<typeof createMockPort>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    dispatchTable = new SessionEventDispatch(rpc)
    portA = createMockPort()
    portB = createMockPort()
    rpc.registerWorker('wA', portA)
    rpc.registerWorker('wB', portB)
    registerSessionRpcHandlers(rpc, {
      listSessions: () => [],
      getSession: () => undefined,
      getActiveSession: () => undefined,
      sendMessage: async () => ({ blocked: false }),
      sessionEvents: dispatchTable,
    })
  })

  const session: SessionInfo = {
    id: 's1', label: 'L', cwd: '/tmp', status: 'active', createdAt: 0, lastActiveAt: 0,
  }

  /** 经真实 dispatch 注册一个 create/destroy handler（handler 内部从 ctx 取 workerId） */
  function registerHandler(kind: 0 | 1, workerId: string, handlerId: string, pluginId: string): Promise<void> {
    return rpc.dispatch(workerId, {
      jsonrpc: '2.0',
      id: 1000 + Math.floor(Math.random() * 999),
      method: SESSION_EVENT_METHODS[kind],
      params: { pluginId, handlerId },
    })
  }

  it('didCreate 只投递到注册 create 的 Worker（含 handlerId + session），其余 Worker 不收', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')

    dispatchTable.didCreate(session)

    const notes = notificationsOf(portA)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.method).toBe('plugin.sessions.didCreate')
    expect(notes[0]!.params).toEqual({ handlerId: 'hc-A', session })
    expect(notificationsOf(portB)).toHaveLength(0)
  })

  it('create 与 destroy 双表隔离：didDestroy 不触发 create 订阅者', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')
    await registerHandler(1, 'wB', 'hd-B', 'pluginB')

    dispatchTable.didDestroy(session)

    expect(notificationsOf(portA)).toHaveLength(0)
    const notes = notificationsOf(portB)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.method).toBe('plugin.sessions.didDestroy')
    expect(notes[0]!.params).toEqual({ handlerId: 'hd-B', session })
  })

  it('unregisterCreate 后不再投递（Worker dispose 对偶）', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')
    await rpc.dispatch('wA', {
      jsonrpc: '2.0', id: 77, method: 'plugin.sessions.unregisterCreate', params: { handlerId: 'hc-A' },
    })

    dispatchTable.didCreate(session)

    expect(notificationsOf(portA)).toHaveLength(0)
  })

  it('clearForPlugin 清空该插件全部订阅（crash/disable/uninstall 对偶清理）', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')
    await registerHandler(1, 'wB', 'hd-B', 'pluginB')

    dispatchTable.clearForPlugin('pluginA')
    dispatchTable.didCreate(session)
    dispatchTable.didDestroy(session)

    expect(notificationsOf(portA)).toHaveLength(0)
    expect(notificationsOf(portB)).toHaveLength(1) // pluginB 的 destroy 订阅不受影响
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W2 — session 创建/销毁入口收敛触发
// ══════════════════════════════════════════════════════════════════

describe('session 创建入口收敛触发 notifySessionCreated', () => {
  let tmpDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    tmpDir = mkdtempSync(join(tmpdir(), 'contract-sess-'))
  })

  afterEach(() => {
    setMigrationGate(Promise.resolve())
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('lifecycle.create 成功 → notifySessionCreated 恰好一次且 summary 为新 session', async () => {
    const { lifecycle, svc } = makeLifecycleEnv()
    const summary = await lifecycle.create('/tmp', 'test')

    expect(summary.id).toBe('sess-1')
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(1)
    expect(svc.notifySessionCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-1', status: 'active' }))
  })

  it('lifecycle.restoreSession 成功 → notifySessionCreated 触发（restore 也是创建入口）', async () => {
    const { lifecycle, svc } = makeLifecycleEnv()
    // 持久化 session 文件（restore 读取 JSONL strip；两行最小合法内容即可）
    const filePath = join(tmpDir, 'sess-9.jsonl')
    writeFileSync(filePath, '{"type":"session","id":"sess-9"}\n{"type":"message","id":"e1"}\n')
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'sess-9', filePath, cwd: tmpDir, name: 'restored', launchPresetId: undefined, projectId: undefined,
    })

    const summary = await lifecycle.restoreSession('sess-9')

    expect(summary.id).toBe('sess-9')
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(1)
    expect(svc.notifySessionCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-9' }))
  })

  it('lifecycle.forkSession 成功 → notifySessionCreated 触发（fork 也是创建入口）', async () => {
    const { lifecycle, svc } = makeLifecycleEnv()
    const sourceFile = join(tmpDir, 'sess-src.jsonl')
    writeFileSync(sourceFile, '{"type":"session","id":"sess-src"}\n{"type":"message","id":"e1"}\n')
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'sess-src', filePath: sourceFile, cwd: tmpDir, name: 'src', launchPresetId: undefined, projectId: undefined,
    })
    // vi.mock 的 createForkedSessionFile 返回受控产物（filePath 指向真实 tmp 文件，
    // 供 fork 内部 readFileSync(strip) + switchSession 流程消费）
    const forkedFile = join(tmpDir, 'fork-1.jsonl')
    writeFileSync(forkedFile, '{"type":"session","id":"fork-1"}\n')
    const { createForkedSessionFile } = await import('../src/services/session/session-fork.js')
    ;(createForkedSessionFile as ReturnType<typeof vi.fn>).mockResolvedValue({ filePath: forkedFile, sessionId: 'fork-1' })

    const summary = await lifecycle.forkSession('sess-src', 'e1', true, 'forked')

    expect(summary.id).toBe('fork-1')
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(1)
    expect(svc.notifySessionCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'fork-1' }))
  })

  it('lifecycle.create 失败（pi 无 session id）→ notifySessionCreated 不触发', async () => {
    const { lifecycle, svc, pm } = makeLifecycleEnv()
    ;(pm.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      getState: async () => ({ sessionId: '', sessionFile: undefined }),
    })

    await expect(lifecycle.create('/tmp')).rejects.toThrow('session ID')
    expect(svc.notifySessionCreated).not.toHaveBeenCalled()
  })
})

describe('session 销毁汇聚点触发 onSessionDestroyed', () => {
  it('removeSessionEntry 触发 setOnSessionDestroyed 注册的回调（fallback summary 带 sessionId）', () => {
    const pm = {
      onSessionExit: vi.fn(),
      getClient: vi.fn(() => undefined),
      destroySession: vi.fn(async () => {}),
      destroyAll: vi.fn(async () => {}),
    } as unknown as ConstructorParameters<typeof SessionService>[0]
    const broker = createMockBroker()
    const adapterFactory = vi.fn()
    const extensionService = {} as unknown as IExtensionService
    const configStore = {} as unknown as IConfigStore
    const sessionStore = {} as unknown as ISessionStore
    const gitInfoReader = {} as unknown as ConstructorParameters<typeof SessionService>[7]
    const workspaceService = {} as unknown as WorkspaceService

    const svc = new SessionService(
      pm, broker, adapterFactory, '/project-root', extensionService,
      configStore, sessionStore, gitInfoReader, workspaceService,
    )

    const destroyed: SessionSummary[] = []
    svc.setOnSessionDestroyed(summary => destroyed.push(summary))

    // 不进 Map 直接删（Map 无条目走最小 summary fallback——触发逻辑与富化分支同点）
    svc.removeSessionEntry('s-gone')

    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]!.id).toBe('s-gone')
    expect(destroyed[0]!.status).toBe('dead')
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W2 — events 面：on 显式降级（NOT_IMPLEMENTED）；emit 接 plugin.event（⑥ 接线）
// ══════════════════════════════════════════════════════════════════

describe('events 面：on 显式降级（NOT_IMPLEMENTED）；emit 接入 plugin.event 通道', () => {
  it('api.events.on 调用即抛，错误含 NOT_IMPLEMENTED 与 issue 指引', () => {
    const api = createAgentAPI('p1')
    expect(() => api.events.on('some-event', () => {})).toThrow(/NOT_IMPLEMENTED/)
    expect(() => api.events.on('some-event', () => {})).toThrow(/zhushanwen321\/tai-ji\/issues/)
  })

  it('api.events.emit 不再抛 NOT_IMPLEMENTED：走 plugin.event request 路径（真实往返见 plugin-provider-access-plugin-side）', async () => {
    const api = createAgentAPI('p1')
    // 未 attach client：装配态以 rejection 呈现（同步 NOT_IMPLEMENTED 已随 ⑥ 接线退役）
    await expect(api.events.emit('some-event', { a: 1 })).rejects.toThrow(/RPC client not attached/)
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W3 — CT-U1 api 入口窄校验层（40+ 方法畸形输入 → INVALID_*）
// ══════════════════════════════════════════════════════════════════

describe('CT-U1 api 入口窄校验层（畸形输入 → INVALID_* 结构化错误且零写副作用）', () => {
  let rpc: PluginRpcServer
  let port: ReturnType<typeof createMockPort>
  /** 全部写通道副作用 mock：畸形输入必须零触达（不落盘/不建注册表/不广播） */
  let effects: {
    configSet: ReturnType<typeof vi.fn<(pluginId: string, key: string, value: unknown) => Promise<void>>>
    storageSet: ReturnType<typeof vi.fn<(pluginId: string, key: string, value: unknown, scope: 'global' | 'workspace') => void>>
    sessionDataSet: ReturnType<typeof vi.fn<(sessionId: string, key: string, value: unknown) => void>>
    messageSent: ReturnType<typeof vi.fn<(sessionId: string, role: string, content: string, requireCommand?: string) => Promise<{ blocked: boolean; reason?: SendPromptReason }>>>
    notifySent: ReturnType<typeof vi.fn<(pluginId: string, level: string, message: string) => void>>
    viewUpdated: ReturnType<typeof vi.fn<(pluginId: string, viewId: string, guiTree: unknown[]) => void>>
    setModel: ReturnType<typeof vi.fn<(model: string) => Promise<string>>>
    syncTools: ReturnType<typeof vi.fn<() => Promise<void>>>
  }
  let commandRegistry: Map<string, CommandRegistration>
  let toolRegistry: Map<string, unknown>
  let hookRegistry: Map<string, unknown[]>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    port = createMockPort()
    rpc.registerWorker('w1', port)
    effects = {
      configSet: vi.fn<(pluginId: string, key: string, value: unknown) => Promise<void>>(),
      storageSet: vi.fn<(pluginId: string, key: string, value: unknown, scope: 'global' | 'workspace') => void>(),
      sessionDataSet: vi.fn<(sessionId: string, key: string, value: unknown) => void>(),
      messageSent: vi.fn<(sessionId: string, role: string, content: string, requireCommand?: string) => Promise<{ blocked: boolean; reason?: SendPromptReason }>>(),
      notifySent: vi.fn<(pluginId: string, level: string, message: string) => void>(),
      viewUpdated: vi.fn<(pluginId: string, viewId: string, guiTree: unknown[]) => void>(),
      setModel: vi.fn<(model: string) => Promise<string>>(),
      syncTools: vi.fn<() => Promise<void>>(),
    }
    commandRegistry = new Map()
    toolRegistry = new Map()
    hookRegistry = new Map()

    registerAgentRpcHandlers(rpc, {
      getModel: () => '',
      setModel: effects.setModel,
      getThinkingLevel: () => '',
      setThinkingLevel: vi.fn<(level: string) => Promise<string>>(),
      getActiveTools: () => [],
    })
    registerCommandRpcHandlers(rpc, {
      registry: commandRegistry,
      broadcastRegistered: vi.fn(),
      deliverInvokeResult: vi.fn(),
    })
    registerConfigRpcHandlers(rpc, {
      get: vi.fn<(pluginId: string, key: string) => Promise<unknown>>(),
      getAll: vi.fn<(pluginId: string) => Promise<Record<string, unknown>>>(),
      set: effects.configSet,
    })
    registerStorageRpcHandlers(rpc, {
      get: vi.fn<(pluginId: string, key: string, scope: 'global' | 'workspace') => unknown>(),
      set: effects.storageSet,
      delete: vi.fn<(pluginId: string, key: string, scope: 'global' | 'workspace') => void>(),
      keys: () => [],
    })
    registerSessionDataRpcHandlers(rpc, {
      get: vi.fn<(sessionId: string, key: string) => unknown>(),
      set: effects.sessionDataSet,
      delete: vi.fn<(sessionId: string, key: string) => void>(),
      keys: () => [],
    })
    registerNotifyRpcHandler(rpc, { notify: effects.notifySent })
    registerSessionRpcHandlers(rpc, {
      listSessions: () => [],
      getSession: () => undefined,
      getActiveSession: () => undefined,
      sendMessage: effects.messageSent,
      sessionEvents: new SessionEventDispatch(rpc),
    })
    registerUiRpcHandlers(rpc, {
      showSelect: vi.fn<(title: string, options: string[], pluginId: string) => Promise<string | undefined>>(),
      showConfirm: vi.fn<(title: string, message: string, pluginId: string) => Promise<boolean>>(),
      showInput: vi.fn<(title: string, defaultValue: string | undefined, pluginId: string) => Promise<string | undefined>>(),
      notify: vi.fn<(pluginId: string, level: string, message: string) => Promise<void>>(),
    })
    registerViewRpcHandlers(rpc, { handleViewUpdate: effects.viewUpdated as never, mountPoints: [], declaredViews: () => [] })
    registerWorkspaceRpcHandlers(rpc, {
      getRootPath: () => '/tmp',
      getName: () => 'test-ws',
      findFiles: vi.fn<(pattern: string) => Promise<string[]>>(),
    })
    registerToolRpcHandlers(rpc, {
      toolRegistry: toolRegistry as never,
    })
    registerHookRpcHandlers(rpc, {
      hookRegistry: hookRegistry as never,
      getDescriptor: () => undefined,
    })
  })

  let seq = 500000
  /** dispatch 一条畸形 params，断言返回结构化错误（error.code = INVALID_*）且 message 含字段名 */
  async function expectInvalid(method: string, params: Record<string, unknown>, code: string, fieldHint: string): Promise<void> {
    await rpc.dispatch('w1', { jsonrpc: '2.0', id: ++seq, method, params })
    const responses = port.messages.filter(m => m.type === 'rpc' && (m as { response?: unknown }).response)
    const last = responses[responses.length - 1] as { response: { error?: { code?: unknown; message?: string } } }
    expect(last.response.error, `${method} 畸形输入必须返回错误响应`).toBeDefined()
    expect(last.response.error?.code, `${method} 错误码`).toBe(code)
    expect(last.response.error?.message, `${method} 错误 message 含字段名（可指导插件作者修正）`).toContain(fieldHint)
  }

  it('CT-U1 工具函数 asString/asSafeKey/asBoundedString：正例收窄返回，反例抛 INVALID_* 错误码', () => {
    // asString：正例原样收窄；错类型抛 INVALID_F（code 在 err.code）
    expect(asString('x', 'f')).toBe('x')
    expect(() => asString(42, 'f')).toThrow(/Invalid f: expected a string/)
    try {
      asString(42, 'f')
      expect.unreachable('asString 应抛错')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('INVALID_F')
    }

    // asSafeKey：白名单内放行；路径分隔符 / ':' / 超长 / 错类型全拒
    expect(asSafeKey('a.b_c-1', 'key')).toBe('a.b_c-1')
    for (const bad of ['../evil', 'a/b', 'a:b', 'a b', '', 'x'.repeat(129), 42, null]) {
      try {
        asSafeKey(bad, 'sessionId')
        expect.unreachable(`asSafeKey 应拒绝 ${String(bad)}`)
      } catch (e) {
        expect((e as { code?: string }).code).toBe('INVALID_SESSION_ID')
      }
    }

    // asBoundedString：上限内放行；按 UTF-8 字节数（非字符数）计长
    expect(asBoundedString('abc', 'message', 8)).toBe('abc')
    expect(asBoundedString('你'.repeat(2), 'message', 8)).toBe('你你') // 6 字节 ≤ 8
    for (const [value, maxBytes] of [['123456789', 8], ['你'.repeat(3), 8]] as const) {
      try {
        asBoundedString(value, 'message', maxBytes)
        expect.unreachable('asBoundedString 应抛错')
      } catch (e) {
        expect((e as { code?: string }).code).toBe('INVALID_MESSAGE')
      }
    }
  })

  it('CT-U1 标识符域（storage/config/sessionData/session/commands/hooks/tools）：越界键/错类型/缺字段全部 INVALID_*', async () => {
    await expectInvalid('plugin.storage.global.set', { pluginId: 'p', key: 'k/../..', value: 1 }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.storage.global.get', { pluginId: '../p', key: 'k' }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid('plugin.storage.workspace.get', { pluginId: 'p' }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.config.get', { pluginId: 'p', key: 'a:b' }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.config.getAll', { pluginId: {} }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid('plugin.config.set', { pluginId: 'p' }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.sessionData.set', { sessionId: '../x', key: 'k', value: 1 }, 'INVALID_SESSION_ID', 'sessionId')
    await expectInvalid('plugin.sessionData.keys', { sessionId: [] }, 'INVALID_SESSION_ID', 'sessionId')
    await expectInvalid('plugin.sessions.get', { sessionId: '../../etc' }, 'INVALID_SESSION_ID', 'sessionId')
    await expectInvalid('plugin.sessions.sendMessage', { sessionId: 's1', role: 'user', content: 42 }, 'INVALID_CONTENT', 'content')
    await expectInvalid(COMMAND_RPC_METHODS.register, { pluginId: '../evil', command: { id: 'x' }, handlerId: 'h' }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid(COMMAND_RPC_METHODS.register, { pluginId: 'p', command: 'not-object', handlerId: 'h' }, 'INVALID_COMMAND', 'command')
    await expectInvalid(COMMAND_RPC_METHODS.unregister, { pluginId: 'p' }, 'INVALID_COMMAND_ID', 'commandId')
    await expectInvalid(COMMAND_RPC_METHODS.invokeResult, { handlerId: 42 }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid(SESSION_EVENT_METHODS[0], { pluginId: 'p' }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid(SESSION_EVENT_METHODS[1], { pluginId: 'p', handlerId: 123 }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.sessions.unregisterCreate', {}, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.sessions.unregisterDestroy', { handlerId: 'a/b' }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.hooks.register', { pluginId: 'p', handlerId: 'h' }, 'INVALID_HOOK_TYPE', 'hookType')
    await expectInvalid('plugin.hooks.unregister', { hookType: 'onPiEvent' }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.tools.register', { pluginId: 'p', name: 'x:y' }, 'INVALID_NAME', 'name')
    await expectInvalid('plugin.tools.register', { pluginId: 'p' }, 'INVALID_NAME', 'name')
    await expectInvalid('plugin.tools.unregister', { toolKey: 42 }, 'INVALID_TOOL_KEY', 'toolKey')
  })

  it('CT-U1 文本域（ui/notify/agent/workspace/views）：错类型/缺字段/超长全部 INVALID_*', async () => {
    await expectInvalid('plugin.ui.showSelect', { pluginId: 'p', title: 't', options: 'nope' }, 'INVALID_OPTIONS', 'options')
    await expectInvalid('plugin.ui.showSelect', { pluginId: 'p', title: 't', options: ['a', 42] }, 'INVALID_OPTIONS', 'options')
    await expectInvalid('plugin.ui.showConfirm', { pluginId: 'p', title: 't', message: [] }, 'INVALID_MESSAGE', 'message')
    await expectInvalid('plugin.ui.showInput', { pluginId: 'p' }, 'INVALID_TITLE', 'title')
    await expectInvalid('plugin.ui.notify', { pluginId: 'p', level: 'info', message: {} }, 'INVALID_MESSAGE', 'message')
    await expectInvalid('plugin.notify', { level: 'info', message: 'x' }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid('plugin.notify', { pluginId: 'p', level: 'info', message: {} }, 'INVALID_MESSAGE', 'message')
    await expectInvalid('plugin.agent.setModel', { model: {} }, 'INVALID_MODEL', 'model')
    await expectInvalid('plugin.agent.setThinkingLevel', {}, 'INVALID_LEVEL', 'level')
    await expectInvalid('plugin.workspace.findFiles', { pattern: 999 }, 'INVALID_PATTERN', 'pattern')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: 'not-array' }, 'INVALID_GUI_TREE', 'guiTree')
    await expectInvalid('plugin.views.update', { pluginId: 'p', guiTree: [] }, 'INVALID_VIEW_ID', 'viewId')
    // [U2] 归属二选一：sessionId / mountId 都缺（或都给）→ INVALID_VIEW_SCOPE，
    // 不再回落活跃会话猜测
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', guiTree: [] }, 'INVALID_VIEW_SCOPE', 'sessionId')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', mountId: 'provider.authorize', guiTree: [] }, 'INVALID_VIEW_SCOPE', 'mountId')
    // [composer-tray-protocol D7] meta 形状非法 → INVALID_VIEW_META（非对象 / 已知键类型错）
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: 'badge-text' }, 'INVALID_VIEW_META', 'meta')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { badge: 42 } }, 'INVALID_VIEW_META', 'badge')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { status: 'bogus' } }, 'INVALID_VIEW_META', 'status')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { progress: { current: 'x', total: 2 } } }, 'INVALID_VIEW_META', 'progress')
    // [composer-tray-protocol D6] 会话域存储资格：viewId 未命中本插件清单声明 → UNDECLARED_VIEW_ID
    //（declaredViews 端口在本 harness 返回空——无声明副本即拒；文案附补声明指引）
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [] }, 'UNDECLARED_VIEW_ID', 'contributes.views')
  })

  it('CT-U1 畸形输入零写副作用：全部写通道未被调用、注册表零条目（不落盘不毒化）', async () => {
    const malformed: Array<[string, Record<string, unknown>]> = [
      ['plugin.storage.global.set', { pluginId: 'p', key: '../k', value: 1 }],
      ['plugin.config.set', { pluginId: 'p', key: '../k', value: 1 }],
      ['plugin.sessionData.set', { sessionId: '../s', key: 'k', value: 1 }],
      ['plugin.sessions.sendMessage', { sessionId: '../s', role: 'user', content: 'x' }],
      ['plugin.sessions.sendMessage', {}],
      ['plugin.notify', { pluginId: 'p', level: 'info', message: 42 }],
      ['plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: {} }],
      ['plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { badge: 42 } }],
      ['plugin.agent.setModel', { model: 42 }],
      ['plugin.commands.register', { pluginId: 'p', command: { id: 'x' }, handlerId: 42 }],
      ['plugin.tools.register', { pluginId: 'p', name: {}}],
      ['plugin.hooks.register', { pluginId: 'p', hookType: 42, handlerId: 'h' }],
    ]
    for (const [method, params] of malformed) {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: ++seq, method, params })
    }

    expect(effects.storageSet).not.toHaveBeenCalled()
    expect(effects.configSet).not.toHaveBeenCalled()
    expect(effects.sessionDataSet).not.toHaveBeenCalled()
    expect(effects.messageSent).not.toHaveBeenCalled()
    expect(effects.notifySent).not.toHaveBeenCalled()
    expect(effects.viewUpdated).not.toHaveBeenCalled()
    expect(effects.setModel).not.toHaveBeenCalled()
    expect(effects.syncTools).not.toHaveBeenCalled()
    expect(commandRegistry.size).toBe(0)
    expect(toolRegistry.size).toBe(0)
    expect(hookRegistry.size).toBe(0)
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W4 — CT-D3 限流与大小上限
// ══════════════════════════════════════════════════════════════════

describe('CT-D3 限流与防毒化（notify 令牌桶 / 大小上限）', () => {
  it('CT-D3 NotifyRateLimiter 默认 20 条/s（shared SSOT）：瞬时突发 20 条放行、第 21 条拒、每插件独立分桶、1s 后配额恢复（nowMs 注入）', () => {
    const limiter = new NotifyRateLimiter()
    // 默认值来自 shared SSOT（可配置性：config 暴露且等于 PLUGIN_NOTIFY_LIMITS）
    expect(limiter.config.ratePerSec).toBe(PLUGIN_NOTIFY_LIMITS.NOTIFY_RATE_PER_SEC)
    expect(limiter.config.ratePerSec).toBe(20)

    const t0 = 1_000_000
    for (let i = 0; i < 20; i++) {
      expect(limiter.tryAcquire('p1', t0), `第 ${i + 1} 条应放行（容量=速率，可瞬时突发）`).toBe(true)
    }
    expect(limiter.tryAcquire('p1', t0), '第 21 条超限应丢弃').toBe(false)
    expect(limiter.tryAcquire('p2', t0), '每插件独立分桶：p1 超限不连坐 p2').toBe(true)
    // 半秒后按速率补充 0.5×20=10 个令牌：可再取 10 条，第 11 条拒
    for (let i = 0; i < 10; i++) {
      expect(limiter.tryAcquire('p1', t0 + 500)).toBe(true)
    }
    expect(limiter.tryAcquire('p1', t0 + 500), '补充的 10 个令牌耗尽后仍拒').toBe(false)
    expect(limiter.tryAcquire('p1', t0 + 1000), '再过半秒又补充 10 个令牌，恢复放行').toBe(true)
  })

  it('CT-D3 常量可配置：构造参数覆盖默认值（ratePerSec=5 时第 6 条拒）', () => {
    const limiter = new NotifyRateLimiter({ ratePerSec: 5 })
    expect(limiter.config.ratePerSec).toBe(5)
    for (let i = 0; i < 5; i++) expect(limiter.tryAcquire('p', 0)).toBe(true)
    expect(limiter.tryAcquire('p', 0)).toBe(false)
  })

  it('CT-D3 plugin.notify 超限丢弃并记日志（真实 dispatch 链路，20/s 打满后第 21 条丢弃 + warn）', async () => {
    // fake Date 固定时钟（toFake 精确限定 Date，不动 setTimeout）：guardNotifyParams
    // 默认 nowMs=Date.now()，令牌桶按真实 elapsed 墙钟补充令牌——满并行 + coverage
    // 插桩下 21 条 await dispatch 的墙上耗时可能 >1s，桶被补满后第 21 条意外放行
    // （gate-suite round 2 实测时序脆弱）。固定后放行/丢弃仅由条数决定，与调度快慢无关。
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      const notify = vi.fn()
      registerNotifyRpcHandler(rpc, { notify })

      const dispatchNotify = (i: number) =>
        rpc.dispatch('w1', {
          jsonrpc: '2.0',
          id: 700000 + i,
          method: 'plugin.notify',
          params: { pluginId: 'storm', level: 'info', message: `m${i}` },
        })

      for (let i = 0; i < 20; i++) await dispatchNotify(i)
      expect(notify).toHaveBeenCalledTimes(20)

      await dispatchNotify(20)
      expect(notify, '超限第 21 条被丢弃（notify 不再被调用）').toHaveBeenCalledTimes(20)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rate limit 20/s exceeded'))
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('storm'))

      warnSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('CT-D3 notify message >8KB 拒（INVALID_MESSAGE），8KB 整放行', async () => {
    const rpc = new PluginRpcServer()
    const port = createMockPort()
    rpc.registerWorker('w1', port)
    const notify = vi.fn()
    registerNotifyRpcHandler(rpc, { notify })

    // 8KB 整（默认值 + 1 字节越界；边界值本体合法）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 710001, method: 'plugin.notify',
      params: { pluginId: 'p', level: 'info', message: 'x'.repeat(PLUGIN_NOTIFY_LIMITS.NOTIFY_MESSAGE_MAX_BYTES) },
    })
    expect(notify).toHaveBeenCalledTimes(1)

    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 710002, method: 'plugin.notify',
      params: { pluginId: 'p', level: 'info', message: 'x'.repeat(PLUGIN_NOTIFY_LIMITS.NOTIFY_MESSAGE_MAX_BYTES + 1) },
    })
    expect(notify, '>8KB 条目被拒，不触达 notify').toHaveBeenCalledTimes(1)
    const responses = port.messages.filter(m => m.type === 'rpc' && (m as { response?: unknown }).response)
    const last = responses[responses.length - 1] as { response: { error?: { code?: unknown } } }
    expect(last.response.error?.code).toBe('INVALID_MESSAGE')
  })

})

});
