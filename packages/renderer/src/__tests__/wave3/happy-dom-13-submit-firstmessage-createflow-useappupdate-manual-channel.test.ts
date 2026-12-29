import { markdownStubModule, renderMarkdownMock } from '@/__tests__/helpers/app-update-markdown-stub';
import { createMemoryAppUpdateIpc, type MemoryAppUpdateIpc } from '@/__tests__/helpers/update-ipc-mock';
import { ipc, controller, setupAppUpdateLifecycle, type AppUpdateControllerInternal } from '@/__tests__/helpers/app-update-mount';
import { session as sessionApi } from '@/api';
import { useNewTaskFlow, resetNewTaskFlow } from '@/composables/features/new-task/useNewTaskFlow';
import { createAppUpdateController } from '@/composables/features/settings/useAppUpdate';
import { REMOTE_NOT_READY_ERROR, type AppUpdateWsChannel, type UpdateRouteState } from '@/composables/features/settings/use-app-update-ws';
import { createSessionFlow, transition, useNewTaskFlowController } from '@taiji/core';
import { textToSegments, type SessionSummary, type LatestReleaseInfo, type UpdateInstallResult, type UpdateActionReceipt, type UpdateErrorSnapshot, type UpdateProgressFrame, type UpdateStatusSnapshot } from '@taiji/shared';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { effectScope, nextTick } from 'vue';

// wave3 簇 [renderer/happy-dom] 2 文件
/**
 * 合并产物（round6 Wave3 机械合并，环境/簇信息见来源横幅）。
 * 重名顶层标识符已加 _mN 后缀；相对 import 已按产物位置改写。
 * 来源文件：
 * - __tests__/composables/submit-firstmessage-createflow.test.ts
 * - __tests__/composables/useAppUpdate.manual-channel.test.ts
 */

// ======================================================================
// ← __tests__/composables/submit-firstmessage-createflow.test.ts
// ======================================================================

// mock core.createSessionFlow（被测对象：壳改调此原语，断言调/不调 + 消费返回形状）
vi.mock('@taiji/core', async (importActual) => {
  const actual = await importActual<typeof import('@taiji/core')>()
  return {
    ...actual,
    createSessionFlow: vi.fn(),
  }
})

// session api 门面（createSessionFlow ctx.api 注入用，但壳内 buildSessionApiPort 代理这些）
vi.mock('@taiji/core/transport/api/domains/session', () => ({
  create: vi.fn(),
  removeByCwd: vi.fn(),
  migrateImage: vi.fn(),
  writeSegments: vi.fn(),
  getCommands: vi.fn().mockResolvedValue({ commands: [] }),
  getSubagents: vi.fn().mockResolvedValue([]),
  workflowNextList: vi.fn().mockResolvedValue({ runs: [] }),
}))
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  const session = await import('@taiji/core/transport/api/domains/session')
  return { ...actual, session }
})
vi.mock('@taiji/core/transport/api', () => ({
  on: vi.fn(() => () => {}),
  onGlobalType: vi.fn(() => () => {}),
  dispatchSession: vi.fn(),
}))
vi.mock('@taiji/core/transport/api/domains/file', () => ({ tree: vi.fn().mockResolvedValue({}) }))
vi.mock('@taiji/core/transport/api/domains/git', () => ({ status: vi.fn().mockResolvedValue({}) }))

// useChat：stub send/sendBash 为 spy，断言调/不调 + 参数
const sendMock = vi.fn().mockResolvedValue(undefined)
const sendBashMock = vi.fn().mockResolvedValue(undefined)
const setThinkingLevelMock = vi.fn().mockResolvedValue(undefined)
vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: vi.fn(() => ({
    send: sendMock,
    sendBash: sendBashMock,
    disposeSession: vi.fn(),
    touchLru: vi.fn(),
    evictIfNeeded: vi.fn(),
  })),
  ensureStreamSubscription: vi.fn(),
}))
// useModel：setThinkingLevel spy（C-W4-3 留壳 apply）
vi.mock('@/composables/features/model/useModel', () => ({
  useModel: vi.fn(() => ({ switchModel: vi.fn().mockResolvedValue(undefined), setThinkingLevel: setThinkingLevelMock })),
}))
vi.mock('@/composables/features/file-tree/useFileTree', () => ({ useFileTree: vi.fn(() => ({ loadTree: vi.fn() })) }))

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return { id: 'ns', label: 'L', cwd: '/x', status: 'idle', lastActiveAt: 1, ...over }
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetNewTaskFlow()
  vi.clearAllMocks()
})

describe('submitFirstMessage 改调 createSessionFlow（TC-5 / FU-1）', () => {
  it('null 分支（空 content guard）→ abort：不 create 不 send，直接 return', async () => {
    vi.mocked(createSessionFlow).mockResolvedValue(null)
    const flow = useNewTaskFlow()
    await flow.startFlow()
    // segments 非空但 createSessionFlow 返回 null（模拟 core guard 命中）
    await flow.submitFirstMessage(textToSegments('hi'))
    expect(createSessionFlow).toHaveBeenCalledTimes(1)
    expect(sendMock).not.toHaveBeenCalled()
    expect(setThinkingLevelMock).not.toHaveBeenCalled()
  })

  it('非 null 分支→ create 快照化透传 resolve 终值 + send(migratedSegments)', async () => {
    const migrated = [{ type: 'text' as const, text: 'hi' }]
    vi.mocked(createSessionFlow).mockResolvedValue({
      session: summary({ id: 'ns' }),
      migratedSegments: migrated,
    })
    const flow = useNewTaskFlow()
    await flow.startFlow()
    await flow.submitFirstMessage(textToSegments('hi'), 'high')
    expect(createSessionFlow).toHaveBeenCalledTimes(1)
    // [D5] thinkingLevel 经 create 入参一次到位（explicit authored 'high' → resolve 终值 'high'）；
    // U2d 已接 ports.launchConfig，本测试 mock 面下基座数据全空（preset 列表空 + settings
    // 空）→ model 全链空 null、presetId null。
    // mock 的是 core createSessionFlow(ctx, input) 原函数——终值断言定位第二参 input
    expect(createSessionFlow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ pendingThinkingLevel: 'high', pendingModel: null, presetId: null }),
    )
    // [D5] C-W4-3 已删：post-create setThinkingLevel 补 apply 恒不调
    expect(setThinkingLevelMock).not.toHaveBeenCalled()
    // send 用 result.migratedSegments（createSessionFlow 返回的迁移后段）
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock).toHaveBeenCalledWith('ns', migrated)
  })

  it('retry 分支（currentSession 已绑定 + state 回 landing）→ 不调 createSessionFlow，直接 send', async () => {
    // 首次提交绑定 session（createSessionFlow 返回非 null）
    vi.mocked(createSessionFlow).mockResolvedValue({
      session: summary({ id: 'ns' }),
      migratedSegments: textToSegments('hi'),
    })
    const flow = useNewTaskFlow()
    await flow.startFlow()
    await flow.submitFirstMessage(textToSegments('hi')) // 首次→create+send
    expect(createSessionFlow).toHaveBeenCalledTimes(1)
    sendMock.mockClear()

    // 模拟 retry：send 失败后 state 回 landing（editAndResend 流程；completed 是终态无出口，
    // 测试内经 resetNewTaskFlow 回 idle 后重新 transition，等价于应用层重新 startFlow 的重建路径），
    // currentSession 仍绑定 → 再提交走 !currentSession 检查的 else 分支（不 create 直接 send）。
    resetNewTaskFlow()
    const controller = useNewTaskFlowController()
    controller.bindCurrentSession(summary({ id: 'ns' }))
    transition('landing')
    await flow.submitFirstMessage(textToSegments('again'))
    expect(createSessionFlow).toHaveBeenCalledTimes(1)
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock).toHaveBeenCalledWith('ns', textToSegments('again'))
  })
})

describe('wave:remove-bandaids: submitFirstMessage 不再主动拉 subagent/workflow/commands（原 submit-firstmessage-pull.test.ts 并入）', () => {
  /** 预设 NewTaskFlow 到 landing 态并绑定 fake session（跳过 create 路径） */
  function setupLandingWithSession(): SessionSummary {
    const controller = useNewTaskFlowController()
    const fakeSession: SessionSummary = {
      id: 'sess-new-001',
      label: 'test',
      cwd: '/tmp',
    }
    transition('landing')
    controller.bindCurrentSession(fakeSession)
    return fakeSession
  }

  it('submitFirstMessage 不调 getSubagents（subagents 经 subscribe stateSnapshot 提供）', async () => {
    setupLandingWithSession()
    const flow = useNewTaskFlow()

    await flow.submitFirstMessage(textToSegments('hello'))

    expect(sessionApi.getSubagents).not.toHaveBeenCalled()
  })

  it('submitFirstMessage 不调 workflowNextList（workflow 列表经 workflowNext:event 提示→store 拉取闭环）', async () => {
    setupLandingWithSession()
    const flow = useNewTaskFlow()

    await flow.submitFirstMessage(textToSegments('hello'))

    expect(sessionApi.workflowNextList).not.toHaveBeenCalled()
  })

  it('submitFirstMessage 不调 getCommands（commands 经 subscribe stateSnapshot 提供）', async () => {
    setupLandingWithSession()
    const flow = useNewTaskFlow()

    await flow.submitFirstMessage(textToSegments('hello'))

    expect(sessionApi.getCommands).not.toHaveBeenCalled()
  })
})

// ======================================================================
// ← __tests__/composables/useAppUpdate.manual-channel.test.ts
// ======================================================================

const toastMock = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warning: vi.fn() }))
vi.mock('@/composables/useToast', () => ({ useToast: () => toastMock }))

vi.mock('@taiji/ui/features/chat/markdown', () => markdownStubModule())

// mock t 返回 key：追加段断言 key 本身（真实文案断言在 update-manual-channel.test.ts）
vi.mock('@/i18n', () => ({
  getLocale: vi.fn(() => 'zh-CN'),
  default: { global: { t: (key: string) => key } },
}))

// merged from settings-update-page.test.ts
const routeState = vi.hoisted(() => ({ remoteActive: false, upstreamReady: true }) as UpdateRouteState)

const settingsApi = vi.hoisted(() => {
  const holder: {
    progressCb: ((p: { stage: string; percent: number }) => void) | null
  } = { progressCb: null }
  return {
    holder,
    getProxyConfig: vi.fn(async () => ({ mode: 'system', httpProxy: '', httpsProxy: '' })),
    setProxyConfig: vi.fn(async () => {}),
    testProxy: vi.fn(async () => ({ success: true })),
    getUpdateSettings: vi.fn(async () => ({ preDownload: false, autoUpdate: false })),
    setUpdateSettings: vi.fn(async () => {}),
    getPreloaded: vi.fn(async (): Promise<{ release: LatestReleaseInfo; filePath: string } | null> => null),
    getDataDir: vi.fn(async () => '~/.taiji-dev'),
    openUpdateManualDir: vi.fn(async () => ({ success: true })),
    onUpdateProgress: vi.fn((cb: (p: { stage: string; percent: number }) => void) => {
      holder.progressCb = cb
      return () => {
        if (holder.progressCb === cb) holder.progressCb = null
      }
    }),
  }
})

const coreUpdateApi = vi.hoisted(() => {
  const state = { getStatusCalls: 0, currentVersion: '2.3.4' }
  const makeSnapshot = (phase: UpdateStatusSnapshot['phase'], currentVersion: string, extra: Record<string, unknown> = {}): UpdateStatusSnapshot =>
    ({ phase, currentVersion, latestRelease: null, preloadedVersion: null, rateLimited: false, error: null, ...extra } as UpdateStatusSnapshot)
  return {
    state,
    makeSnapshot,
    getStatus: vi.fn(async () => {
      state.getStatusCalls++
      return makeSnapshot('idle', state.currentVersion)
    }),
    check: vi.fn(async () => makeSnapshot('idle', state.currentVersion)),
    download: vi.fn(async () => ({ accepted: true, version: 'x' })),
    install: vi.fn(async () => ({ accepted: true, version: 'x' })),
    onProgress: vi.fn(() => () => {}),
    onError: vi.fn(() => () => {}),
    onReceipt: vi.fn(() => () => {}),
  }
})

const pageHarness = vi.hoisted(() => ({ current: null as PageHarness | null }))

vi.mock('@/composables/features/settings/use-app-update-ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/composables/features/settings/use-app-update-ws')>()
  const { computed, reactive } = await import('vue')
  const reactiveRoute = reactive(routeState)
  return {
    ...actual,
    useRemoteActive: () => computed(() => reactiveRoute.remoteActive),
  }
})

vi.mock('@/api/domains/settings', () => settingsApi)

vi.mock('@/lib/ipc', () => ({
  getCompatibleRestartCapability: vi.fn(async () => ({ keepsPiAlive: true })),
  openExternal: vi.fn(async () => {}),
}))

vi.mock('@taiji/core/transport/api/domains/update', () => coreUpdateApi)

vi.mock('@/composables/features/settings/useAppUpdate', async () => {
  const actual = await vi.importActual<
    typeof import('@/composables/features/settings/useAppUpdate')
  >('@/composables/features/settings/useAppUpdate')
  if (!pageHarness.current) {
    const ipcPage = createMemoryAppUpdateIpc()
    const wsPage = makeFakeWsPage()
    const controllerPage = actual.createAppUpdateController({ ipc: ipcPage, ws: wsPage, route: () => ({ ...routeState }) })
    pageHarness.current = { ipc: ipcPage, ws: wsPage, controller: controllerPage }
  }
  return {
    ...actual,
    useAppUpdate: () => {
      const h = pageHarness.current!
      h.controller.subscribeProgress()
      return {
        state: h.controller.state,
        checkForUpdate: h.controller.checkForUpdate,
        performDownload: h.controller.performDownload,
        performInstall: h.controller.performInstall,
        openFallbackUrl: h.controller.openFallbackUrl,
        initAutoCheck: h.controller.initAutoCheck,
        checkClientForUpdate: h.controller.checkClientForUpdate,
        performClientDownload: h.controller.performClientDownload,
        performClientInstall: h.controller.performClientInstall,
      }
    },
  }
})

setupAppUpdateLifecycle({ markdownHtml: '<p>test</p>' })

beforeEach(() => {
  vi.clearAllMocks()
})

/** 在独立 effectScope 内执行用例体（subscribeProgress/onScopeDispose 需活跃 scope），完跑统一 stop */
async function inUpdateScope(body: (controller: AppUpdateControllerInternal) => Promise<void>): Promise<void> {
  const scope = effectScope()
  await scope.run(() => body(controller))
  scope.stop()
}

/** 构造带完整字段的 release（断言「其他字段保留」用；notes/url 与族级 fixture 不同，留本文件） */
function makeRelease(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: `notes for ${version}`,
    publishedAt: '2026-08-30T00:00:00Z',
    htmlUrl: `https://github.com/zhushanwen321/tai-ji/releases/tag/v${version}`,
    assets: {},
  }
}

/** D2 公共断言：latestRelease 显示 version、htmlUrl 指向 urlVersion（对齐后其他字段保留的读回核对） */
function expectReleaseShown(state: AppUpdateControllerInternal['state'], version: string, urlVersion: string): void {
  expect(state.latestRelease?.version).toBe(version)
  expect(state.latestRelease?.htmlUrl).toContain(`v${urlVersion}`)
}

/**
 * D2 公共执行体：mock updateInstall 返回 installResult → 认领 0.9.11 → 执行安装 →
 * 断言终态 restarting 与版本显示（url 指向认领版：对齐只覆 version/url，其余字段不动）；
 * then 在 scope 内追加断言（交错场景「其他字段保留」的读回核对）。
 */
async function installClaimedRelease(
  installResult: UpdateInstallResult,
  shownVersion: string,
  then?: (state: AppUpdateControllerInternal['state']) => void,
): Promise<void> {
  ipc.updateInstall.mockResolvedValue(installResult)
  await inUpdateScope(async ({ state, performInstall }) => {
    state.latestRelease = makeRelease('0.9.11')
    await performInstall()
    expect(state.state).toBe('restarting')
    expectReleaseShown(state, shownVersion, '0.9.11')
    then?.(state)
  })
}

describe('D9 suggestion 追加手动下载指引', () => {
  it.each([
    'UPDATE_PROXY_UNREACHABLE',
    'UPDATE_PROXY_ERROR',
    'UPDATE_NETWORK_FAILED',
    'UPDATE_NETWORK_TIMEOUT',
  ])(
    '%s → errorSuggestion 末尾追加手动下载指引',
    async (code) => {
      await inUpdateScope(async (c) => {
        c.subscribeProgress()
        const { state } = c
        ipc.fireError({
          stage: 'downloading',
          message: '下载失败',
          errorCode: code,
          suggestion: '基础恢复指引',
        })
        expect(state.state).toBe('error')
        expect(state.errorSuggestion).toBe('基础恢复指引\nsidebar.update.manualDownloadHint')
      })
    },
  )

  it('网络类错误无 suggestion → errorSuggestion 仅含手动下载指引（无前导换行）', async () => {
    await inUpdateScope(async (c) => {
      c.subscribeProgress()
      const { state } = c
      ipc.fireError({ stage: 'downloading', message: '下载失败', errorCode: 'UPDATE_NETWORK_TIMEOUT' })
      expect(state.errorSuggestion).toBe('sidebar.update.manualDownloadHint')
    })
  })

  it('非网络类错误码（UPDATE_INTEGRITY_FAILED）→ 不追加', async () => {
    await inUpdateScope(async (c) => {
      c.subscribeProgress()
      const { state } = c
      ipc.fireError({
        stage: 'downloading',
        message: '校验失败',
        errorCode: 'UPDATE_INTEGRITY_FAILED',
        suggestion: '重新下载更新',
      })
      expect(state.errorSuggestion).toBe('重新下载更新')
    })
  })

  it('无 errorCode → 不追加', async () => {
    await inUpdateScope(async (c) => {
      c.subscribeProgress()
      const { state } = c
      ipc.fireError({ stage: 'downloading', message: '未知错误', suggestion: '基础指引' })
      expect(state.errorSuggestion).toBe('基础指引')
    })
  })
})

describe('D2 performInstall 实装版本对齐', () => {
  it('install 返回 version ≠ latestRelease.version → 版本显示对齐且其他字段保留', async () => {
    // 实装 0.9.12 覆写显示（认领 0.9.11 → 后台预下载 0.9.12 交错场景）；
    // 其他字段保留（旧 release 的 notes，app 即将重启，生命周期以秒计）
    await installClaimedRelease({ triggerRestart: true, version: '0.9.12' }, '0.9.12', (state) => {
      expect(state.latestRelease?.releaseNotes).toBe('notes for 0.9.11')
    })
  })

  it('install 返回 version 与显示一致 → 不触发对齐（版本保持不变）', async () => {
    ipc.updateInstall.mockResolvedValue({ triggerRestart: true, version: '0.9.11' })
    await inUpdateScope(async ({ state, performInstall }) => {
      state.latestRelease = makeRelease('0.9.11')
      await performInstall()
      // reactive 读回是 proxy，引用断言不可用；版本未变即证明对齐分支未执行
      expectReleaseShown(state, '0.9.11', '0.9.11')
    })
  })

  it('install 返回无 version（读取失败容错）→ latestRelease 不动', async () => {
    await installClaimedRelease({ triggerRestart: true }, '0.9.11')
  })
})

// merged from use-app-update-ws-split.test.ts

beforeEach(() => {
  renderMarkdownMock.mockResolvedValue('<p>notes</p>')
})

interface FakeWs extends AppUpdateWsChannel { // oe-exempt:20261228:test:测试假件形状契约，单实现常态
  getStatusCount: number
  checkCount: number
  checkForces: Array<boolean | undefined>
  downloadCount: number
  installCount: number
  fireProgress(frame: UpdateProgressFrame): void
  fireError(snapshot: UpdateErrorSnapshot): void
  fireReceipt(receipt: UpdateActionReceipt): void
}

function makeReleaseWs(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: `notes for ${version}`,
    publishedAt: '2026-07-01T00:00:00Z',
    htmlUrl: 'https://example.com/release',
    assets: {},
  }
}

function idleSnapshot(latestRelease: LatestReleaseInfo | null): UpdateStatusSnapshot {
  return { phase: 'idle', currentVersion: '1.0.0', latestRelease, preloadedVersion: null, rateLimited: false, error: null }
}

function availableSnapshot(latestRelease: LatestReleaseInfo): UpdateStatusSnapshot {
  return { phase: 'available', currentVersion: '1.0.0', latestRelease, preloadedVersion: null, rateLimited: false, error: null }
}

function errorSnapshot(message: string, errorCode?: string): UpdateErrorSnapshot {
  return {
    phase: 'error',
    currentVersion: '1.0.0',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    error: { message, errorCode },
  }
}

function downloadedSnapshot(latestRelease: LatestReleaseInfo): UpdateStatusSnapshot {
  return {
    phase: 'downloaded',
    currentVersion: '1.0.0',
    latestRelease,
    preloadedVersion: latestRelease.version,
    rateLimited: false,
    error: null,
  }
}

function createFakeWs(snapshot: UpdateStatusSnapshot): FakeWs {
  let progressCb: ((frame: UpdateProgressFrame) => void) | null = null
  let errorCb: ((snapshot: UpdateErrorSnapshot) => void) | null = null
  let receiptCb: ((receipt: UpdateActionReceipt) => void) | null = null
  let nextSnapshot = snapshot
  const ws: FakeWs = {
    getStatusCount: 0,
    checkCount: 0,
    checkForces: [],
    downloadCount: 0,
    installCount: 0,
    getStatus: async () => {
      ws.getStatusCount++
      return nextSnapshot
    },
    check: async (force?: boolean) => {
      ws.checkCount++
      ws.checkForces.push(force)
      return nextSnapshot
    },
    download: async (): Promise<UpdateActionReceipt> => {
      ws.downloadCount++
      return { accepted: true, version: '0.9.0' }
    },
    install: async (): Promise<UpdateActionReceipt> => {
      ws.installCount++
      return { accepted: true, version: '0.9.0' }
    },
    onProgress: (cb) => {
      progressCb = cb
      return () => {
        progressCb = null
      }
    },
    onError: (cb) => {
      errorCb = cb
      return () => {
        errorCb = null
      }
    },
    onReceipt: (cb) => {
      receiptCb = cb
      return () => {
        receiptCb = null
      }
    },
    fireProgress: (frame) => progressCb?.(frame),
    fireError: (snap) => errorCb?.(snap),
    fireReceipt: (receipt) => receiptCb?.(receipt),
  }
  return ws
}

describe('useAppUpdate 分流路由（local / remote / 未就绪）', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let routeState: UpdateRouteState
  let controller: AppUpdateControllerInternal

  beforeEach(() => {
    ipc = createMemoryAppUpdateIpc()
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: false })
    ipc.updateDownload.mockResolvedValue({ downloaded: true })
    ipc.updateInstall.mockResolvedValue({ triggerRestart: true })
    ipc.getPreloaded.mockResolvedValue(null)
    ipc.getPendingUpdate.mockResolvedValue(null)
    ipc.getLaunchResult.mockResolvedValue(null)
    ipc.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: true })
    ws = createFakeWs(availableSnapshot(makeReleaseWs('0.9.0')))
    routeState = { remoteActive: false, upstreamReady: true }
    controller = createAppUpdateController({ ipc, ws, route: () => routeState })
    controller.state.latestRelease = makeReleaseWs('0.9.0')
    controller.state.state = 'available'
  })

  it('local 态：升级动作走 WS update 域，本机 IPC 面零调用', async () => {
    await controller.checkForUpdate(true, 'manual')
    expect(ws.checkCount).toBe(1)
    expect(ws.checkForces).toEqual([true])
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()

    await controller.performDownload()
    expect(ws.downloadCount).toBe(1)
    expect(ipc.updateDownload).not.toHaveBeenCalled()

    await controller.performInstall()
    expect(ws.installCount).toBe(1)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('remote 态：服务端（所连端）升级走 WS update 域，本机 IPC 面零调用', async () => {
    routeState = { remoteActive: true, upstreamReady: true }
    await controller.checkForUpdate(true, 'manual')
    expect(ws.checkCount).toBe(1)
    expect(ws.checkForces).toEqual([true])
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()

    await controller.performDownload()
    expect(ws.downloadCount).toBe(1)
    expect(ipc.updateDownload).not.toHaveBeenCalled()

    await controller.performInstall()
    expect(ws.installCount).toBe(1)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('remote 态：客户端（本机）升级走本机 update:* IPC 面，WS 域零调用', async () => {
    routeState = { remoteActive: true, upstreamReady: true }
    const checkResult = await controller.checkClientForUpdate(true)
    expect(checkResult).toEqual({ info: null, rateLimited: false })
    expect(ipc.checkForUpdate).toHaveBeenCalledWith({ force: true })
    expect(ws.checkCount).toBe(0)

    const downloadResult = await controller.performClientDownload('0.9.0')
    expect(downloadResult).toEqual({ downloaded: true })
    expect(ipc.updateDownload).toHaveBeenCalledWith('0.9.0')
    expect(ws.downloadCount).toBe(0)

    await controller.performClientInstall()
    expect(ipc.updateInstall).toHaveBeenCalledTimes(1)
    expect(ws.installCount).toBe(0)
  })

  it('未就绪：check 拒绝回落本机（fail-visible，两通道零调用）', async () => {
    routeState = { remoteActive: true, upstreamReady: false }
    await controller.checkForUpdate(true, 'manual')
    expect(controller.state.state).toBe('error')
    expect(ws.checkCount).toBe(0)
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()
  })

  it('未就绪：download / install 拒绝回落本机（错误显式，两通道零调用）', async () => {
    routeState = { remoteActive: true, upstreamReady: false }
    await controller.performDownload()
    expect(controller.state.state).toBe('error')
    expect(controller.state.errorMessage).toBe(REMOTE_NOT_READY_ERROR)
    expect(ws.downloadCount).toBe(0)
    expect(ipc.updateDownload).not.toHaveBeenCalled()

    controller.state.state = 'available'
    controller.state.errorMessage = ''
    await controller.performInstall()
    expect(controller.state.state).toBe('error')
    expect(controller.state.errorMessage).toBe(REMOTE_NOT_READY_ERROR)
    expect(ws.installCount).toBe(0)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('未就绪：客户端显式本机意图不属回落，照走 IPC 面', async () => {
    routeState = { remoteActive: true, upstreamReady: false }
    await controller.performClientInstall()
    expect(ipc.updateInstall).toHaveBeenCalledTimes(1)
    expect(ws.installCount).toBe(0)
    expect(controller.state.state).toBe('available')
  })
})

describe('WS 广播进入 9 态状态机', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let controller: AppUpdateControllerInternal
  let scope: EffectScope

  beforeEach(() => {
    ipc = createMemoryAppUpdateIpc()
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: false })
    ws = createFakeWs(idleSnapshot(null))
    controller = createAppUpdateController({
      ipc,
      ws,
      route: () => ({ remoteActive: false, upstreamReady: true }),
    })
    scope = effectScope()
    scope.run(() => {
      controller.subscribeProgress()
    })
  })

  afterEach(() => {
    scope.stop()
  })

  it('progress 广播逐阶段进入状态机，终值 100 切 downloaded', () => {
    ws.fireProgress({ phase: 'downloading', progress: { percent: 42 } })
    expect(controller.state.state).toBe('downloading')
    expect(controller.state.percent).toBe(42)

    ws.fireProgress({ phase: 'downloading', progress: { percent: 100 } })
    expect(controller.state.state).toBe('downloaded')

    ws.fireProgress({ phase: 'replacing', progress: { percent: 100 } })
    expect(controller.state.state).toBe('replacing')

    ws.fireProgress({ phase: 'restarting', progress: { percent: 100 } })
    expect(controller.state.state).toBe('restarting')
  })

  it('error 广播进入状态机（unsupported 码 / 普通错误文案）', () => {
    ws.fireError(errorSnapshot('当前平台不支持自动升级', 'UPDATE_UNSUPPORTED_PLATFORM'))
    expect(controller.state.state).toBe('unsupported')

    ws.fireError(errorSnapshot('下载校验失败'))
    expect(controller.state.state).toBe('error')
    expect(controller.state.errorMessage).toBe('下载校验失败')
  })

  it('WS 模式下本机 IPC 推送不误投状态机', () => {
    ipc.fireProgress({ stage: 'downloading', percent: 77 })
    expect(controller.state.state).toBe('idle')
    expect(controller.state.percent).toBe(0)

    ipc.fireError({ stage: 'downloading', message: '本机错误不入所连端状态机' })
    expect(controller.state.state).toBe('idle')
    expect(controller.state.errorMessage).toBe('')
  })
})

describe('恢复可见即拉 status（autocheck 调度退役）', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let controller: AppUpdateControllerInternal
  let scope: EffectScope

  function setHidden(hidden: boolean): void {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible')
  }

  beforeEach(() => {
    vi.useFakeTimers()
    ipc = createMemoryAppUpdateIpc()
    ipc.getPreloaded.mockResolvedValue(null)
    ipc.getPendingUpdate.mockResolvedValue(null)
    ipc.getLaunchResult.mockResolvedValue(null)
    ipc.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: true })
    ws = createFakeWs(downloadedSnapshot(makeReleaseWs('0.9.0')))
    controller = createAppUpdateController({
      ipc,
      ws,
      route: () => ({ remoteActive: false, upstreamReady: true }),
    })
    scope = effectScope()
    setHidden(false)
  })

  afterEach(() => {
    scope.stop()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('initAutoCheck 拉一次 status，恢复可见与 pageshow 各拉一次，零定时器', async () => {
    scope.run(() => {
      controller.initAutoCheck()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(1)
    expect(controller.state.state).toBe('downloaded')
    expect(vi.getTimerCount()).toBe(0)

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(2)

    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('hidden 态 visibilitychange 不拉 status', async () => {
    scope.run(() => {
      controller.initAutoCheck()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(1)

    setHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(1)
  })

  it('单通道形态（无 ws）：initAutoCheck 恢复链照走，零定时器零 listener', async () => {
    const legacy = createAppUpdateController({ ipc })
    scope.run(() => {
      legacy.initAutoCheck()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(ipc.getPreloaded).toHaveBeenCalledTimes(1)
    expect(ipc.getPendingUpdate).toHaveBeenCalledTimes(1)
    expect(ipc.getLaunchResult).toHaveBeenCalledTimes(1)
    expect(ipc.getUpdateSettings).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    const before = ipc.getPreloaded.mock.calls.length
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ipc.getPreloaded.mock.calls.length).toBe(before)
  })
})


describe('useAppUpdate WS install 收终回执收敛（piOnly）', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let controller: AppUpdateControllerInternal
  let scope: EffectScope

  beforeEach(() => {
    ipc = createMemoryAppUpdateIpc()
    ws = createFakeWs(downloadedSnapshot(makeReleaseWs('0.9.0')))
    scope = effectScope()
    scope.run(() => {
      controller = createAppUpdateController({ ipc, ws, route: () => ({ remoteActive: false, upstreamReady: true }) })
      controller.subscribeProgress()
    })
  })

  afterEach(() => {
    scope.stop()
  })

  it('piOnly=true 收终回执 → idle + 清 latestRelease（pi-only 支不卡 restarting）', () => {
    controller.state.state = 'restarting'
    ws.fireReceipt({ accepted: true, version: '0.9.0', piOnly: true })
    expect(controller.state.state).toBe('idle')
    expect(controller.state.latestRelease).toBeNull()
  })

  it('piOnly 缺省（全量安装支）收终回执 → restarting', () => {
    ws.fireReceipt({ accepted: true, version: '0.9.0' })
    expect(controller.state.state).toBe('restarting')
  })

  it('WS install 受理后保持 replacing（无过早 restarting，终态收敛归 onReceipt）', async () => {
    await controller.performInstall()
    expect(ws.installCount).toBe(1)
    expect(controller.state.state).toBe('replacing')
    ws.fireReceipt({ accepted: true, version: '0.9.0' })
    expect(controller.state.state).toBe('restarting')
  })

  it('WS install 受理后 piOnly=true 回执直接收敛 idle（不经过 restarting）', async () => {
    await controller.performInstall()
    expect(controller.state.state).toBe('replacing')
    ws.fireReceipt({ accepted: true, version: '0.9.0', piOnly: true })
    expect(controller.state.state).toBe('idle')
  })
})


// merged from settings-update-page.test.ts

beforeEach(() => {
  vi.stubGlobal('__APP_VERSION__', '0.0.0-test')
})

interface FakeWsPage extends AppUpdateWsChannel { // oe-exempt:20261228:test:测试假件形状契约，单实现常态
  counts: { getStatus: number; check: number; download: number; install: number }
  fireProgress(frame: UpdateProgressFrame): void
  fireError(snapshot: UpdateErrorSnapshot): void
  setSnapshot(snapshot: UpdateStatusSnapshot): void
  reset(): void
}

function makeFakeWsPage(): FakeWsPage {
  let snapshot: UpdateStatusSnapshot = coreUpdateApi.makeSnapshot('idle', coreUpdateApi.state.currentVersion)
  let progressCb: ((frame: UpdateProgressFrame) => void) | null = null
  let errorCb: ((s: UpdateErrorSnapshot) => void) | null = null
  const counts = { getStatus: 0, check: 0, download: 0, install: 0 }
  return {
    counts,
    async getStatus() {
      counts.getStatus++
      return await Promise.resolve(snapshot)
    },
    async check() {
      counts.check++
      return await Promise.resolve(snapshot)
    },
    async download() {
      counts.download++
      return { accepted: true, version: '0.9.0' }
    },
    async install() {
      counts.install++
      return { accepted: true, version: '0.9.0' }
    },
    onProgress(cb) {
      progressCb = cb
      return () => {
        progressCb = null
      }
    },
    onError(cb) {
      errorCb = cb
      return () => {
        errorCb = null
      }
    },
    onReceipt() {
      return () => {}
    },
    fireProgress(frame) {
      progressCb?.(frame)
    },
    fireError(s) {
      errorCb?.(s)
    },
    setSnapshot(s) {
      snapshot = s
    },
    reset() {
      counts.getStatus = 0
      counts.check = 0
      counts.download = 0
      counts.install = 0
      snapshot = coreUpdateApi.makeSnapshot('idle', coreUpdateApi.state.currentVersion)
    },
  }
}

interface PageHarness { // oe-exempt:20261228:test:测试harness装配契约，单实现常态
  ipc: MemoryAppUpdateIpc
  ws: FakeWsPage
  controller: AppUpdateControllerInternal
}

let wrapper: VueWrapper | null = null

function resetHarness(): void {
  const h = pageHarness.current!
  Object.assign(h.controller.state, {
    state: 'idle',
    latestRelease: null,
    errorMessage: '',
    errorSuggestion: '',
    percent: 0,
    releaseNotesHtml: '',
  })
  h.ipc.checkForUpdate.mockReset()
  h.ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: false })
  h.ipc.updateDownload.mockReset()
  h.ipc.updateDownload.mockResolvedValue({ downloaded: true })
  h.ipc.updateInstall.mockReset()
  h.ipc.updateInstall.mockResolvedValue({ triggerRestart: true })
  h.ipc.openExternal.mockReset()
  h.ipc.openExternal.mockResolvedValue(undefined)
  h.ipc.getPreloaded.mockReset()
  h.ipc.getPreloaded.mockResolvedValue(null)
  h.ipc.getPendingUpdate.mockReset()
  h.ipc.getPendingUpdate.mockResolvedValue(null)
  h.ipc.getLaunchResult.mockReset()
  h.ipc.getLaunchResult.mockResolvedValue(null)
  h.ipc.getUpdateSettings.mockReset()
  h.ipc.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: false })
  h.ws.reset()
  routeState.remoteActive = false
  routeState.upstreamReady = true
  coreUpdateApi.state.getStatusCalls = 0
  coreUpdateApi.state.currentVersion = '2.3.4'
  settingsApi.getProxyConfig.mockReset()
  settingsApi.getProxyConfig.mockResolvedValue({ mode: 'system', httpProxy: '', httpsProxy: '' })
  settingsApi.setProxyConfig.mockReset()
  settingsApi.setProxyConfig.mockResolvedValue(undefined)
  settingsApi.testProxy.mockReset()
  settingsApi.testProxy.mockResolvedValue({ success: true })
  settingsApi.getUpdateSettings.mockReset()
  settingsApi.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: false })
  settingsApi.setUpdateSettings.mockReset()
  settingsApi.setUpdateSettings.mockResolvedValue(undefined)
  settingsApi.getPreloaded.mockReset()
  settingsApi.getPreloaded.mockResolvedValue(null)
  settingsApi.getDataDir.mockReset()
  settingsApi.getDataDir.mockResolvedValue('~/.taiji-dev')
  settingsApi.openUpdateManualDir.mockReset()
  settingsApi.openUpdateManualDir.mockResolvedValue({ success: true })
  toastMock.info.mockReset()
  toastMock.error.mockReset()
  toastMock.warning.mockReset()
  renderMarkdownMock.mockReset()
  renderMarkdownMock.mockResolvedValue('<p>notes</p>')
}

async function mountUpdatePage(opts?: { wsSnapshot?: UpdateStatusSnapshot; remoteActive?: boolean }): Promise<VueWrapper> {
  resetHarness()
  if (opts?.remoteActive !== undefined) routeState.remoteActive = opts.remoteActive
  if (opts?.wsSnapshot !== undefined) pageHarness.current!.ws.setSnapshot(opts.wsSnapshot)
  const { default: UpdatePage } = await import('@/components/settings/update/UpdatePage.vue')
  wrapper = mount(UpdatePage)
  await flushPromises()
  return wrapper
}

function makeReleasePage(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: `notes ${version}`,
    publishedAt: '2026-07-01T00:00:00Z',
    htmlUrl: 'https://example.com/release',
    assets: {},
    compat: {
      schemaVersion: 1,
      canonicalVersion: 1,
      generatedBy: 'test',
      fromRange: 1,
      entries: [
        {
          fromVersion: '0.0.0-test',
          decision: 'compatible' as const,
          reasons: [],
          fastPath: true,
          faces: [],
          reportHash: 'a'.repeat(64),
          chain: [],
        },
      ],
    },
  }
}

function downloadingSnapshot(percent: number): UpdateStatusSnapshot {
  return coreUpdateApi.makeSnapshot('downloading', coreUpdateApi.state.currentVersion, {
    latestRelease: makeReleasePage('0.9.0'),
    progress: { percent, bytes: 1024 },
  })
}

beforeAll(async () => {
  await import('@/components/settings/update/UpdatePage.vue')
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('UpdatePage 双版本双按钮（C-UI-1）', () => {
  it('local 模式单入口：只渲染原版版本行 + UpdateCheckCard，不渲染客户端行与服务端行', async () => {
    const w = await mountUpdatePage()
    expect(w.find('[data-testid="current-version-pill"]').text()).toBe('v0.0.0-test')
    expect(w.find('[data-testid="settings-update-check"]').exists()).toBe(true)
    expect(w.find('[data-testid="client-update-check"]').exists()).toBe(false)
    expect(w.find('[data-testid="server-version-pill"]').exists()).toBe(false)
    expect(w.find('[data-testid="server-update-label"]').exists()).toBe(false)
    expect(w.find('[data-testid="update-server-section"]').exists()).toBe(false)
    expect(w.find('[data-testid="update-client-section"]').exists()).toBe(false)
  })

  it('local 模式单入口检查/下载/安装：走所连端 WS update 域，不打本机 IPC 面', async () => {
    const { ipc, ws, controller } = pageHarness.current!
    const w = await mountUpdatePage()
    await w.find('[data-testid="settings-update-check"]').trigger('click')
    await flushPromises()
    expect(ws.counts.check).toBe(1)
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()
    Object.assign(controller.state, { state: 'available', latestRelease: makeReleasePage('0.9.0') })
    await nextTick()
    await w.find('[data-testid="settings-update-download"]').trigger('click')
    await flushPromises()
    expect(ws.counts.download).toBe(1)
    expect(ipc.updateDownload).not.toHaveBeenCalled()
    Object.assign(controller.state, { state: 'downloaded' })
    await nextTick()
    await w.find('[data-testid="settings-update-install"]').trigger('click')
    await flushPromises()
    const confirm = document.body.querySelector('[data-testid="settings-update-confirm-install"]')
    expect(confirm).not.toBeNull()
    ;(confirm as HTMLElement).click()
    await flushPromises()
    expect(ws.counts.install).toBe(1)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('remote 模式双区双按钮：服务端区与客户端（本机）区标题、版本 pill 与按钮标识齐备', async () => {
    const w = await mountUpdatePage({ remoteActive: true })
    const serverSection = w.find('[data-testid="update-server-section"]')
    const clientSection = w.find('[data-testid="update-client-section"]')
    expect(serverSection.exists()).toBe(true)
    expect(clientSection.exists()).toBe(true)
    expect(serverSection.text()).toContain('服务端（所连远端）')
    expect(clientSection.text()).toContain('客户端（本机）')
    expect(serverSection.find('[data-testid="server-version-pill"]').text()).toBe('v2.3.4')
    expect(clientSection.find('[data-testid="current-version-pill"]').text()).toBe('v0.0.0-test')
    expect(serverSection.find('[data-testid="server-update-label"]').text()).toContain('服务端')
    expect(serverSection.find('[data-testid="settings-update-check"]').text()).toContain('服务端')
    expect(serverSection.find('[data-testid="client-update-check"]').exists()).toBe(false)
    expect(clientSection.find('[data-testid="client-update-check"]').exists()).toBe(true)
    expect(clientSection.find('[data-testid="settings-update-check"]').exists()).toBe(false)
  })

  it('remote 下客户端检查走本机 IPC 面：force 透传 + WS 域零调用', async () => {
    const { ipc, ws } = pageHarness.current!
    const w = await mountUpdatePage({ remoteActive: true })
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(ipc.checkForUpdate).toHaveBeenCalledTimes(1)
    expect(ipc.checkForUpdate).toHaveBeenCalledWith({ force: true })
    expect(ws.counts.check).toBe(0)
  })

  it('remote 下客户端检查命中新版本 → available 渲染版本号，下载走 IPC 面（WS 域零调用）→ downloaded 呈现安装入口', async () => {
    const { ipc, ws } = pageHarness.current!
    const w = await mountUpdatePage({ remoteActive: true })
    ipc.checkForUpdate.mockResolvedValue({ info: makeReleasePage('1.2.3'), rateLimited: false })
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="client-update-version"]').text()).toContain('v1.2.3')
    await w.find('[data-testid="client-update-download"]').trigger('click')
    await flushPromises()
    expect(ipc.updateDownload).toHaveBeenCalledTimes(1)
    expect(ipc.updateDownload).toHaveBeenCalledWith('1.2.3')
    expect(ws.counts.download).toBe(0)
    expect(w.find('[data-testid="client-update-install"]').exists()).toBe(true)
  })

  it('remote 下客户端安装走 IPC 面：确认 Dialog → updateInstall + WS 域零调用 → 即将重启', async () => {
    const { ipc, ws } = pageHarness.current!
    const w = await mountUpdatePage({ remoteActive: true })
    ipc.checkForUpdate.mockResolvedValue({ info: makeReleasePage('1.2.3'), rateLimited: false })
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    await w.find('[data-testid="client-update-download"]').trigger('click')
    await flushPromises()
    await w.find('[data-testid="client-update-install"]').trigger('click')
    await flushPromises()
    const confirm = document.body.querySelector('[data-testid="client-update-confirm-install"]')
    expect(confirm).not.toBeNull()
    ;(confirm as HTMLElement).click()
    await flushPromises()
    expect(ipc.updateInstall).toHaveBeenCalledTimes(1)
    expect(ws.counts.install).toBe(0)
    expect(w.find('[data-testid="client-update-restarting"]').exists()).toBe(true)
    expect(w.text()).toContain('即将重启')
  })

  it('remote 下服务端检查走 WS update 域：ws.check 一次 + IPC 面零调用', async () => {
    const { ipc, ws } = pageHarness.current!
    const w = await mountUpdatePage({ remoteActive: true })
    await w.find('[data-testid="settings-update-check"]').trigger('click')
    await flushPromises()
    expect(ws.counts.check).toBe(1)
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()
  })

  it('remote 下服务端下载与安装走 WS update 域：available→download、downloaded→重启确认→install，IPC 面零调用', async () => {
    const { ipc, ws, controller } = pageHarness.current!
    const w = await mountUpdatePage({ remoteActive: true })
    Object.assign(controller.state, { state: 'available', latestRelease: makeReleasePage('0.9.0') })
    await nextTick()
    await w.find('[data-testid="settings-update-download"]').trigger('click')
    await flushPromises()
    expect(ws.counts.download).toBe(1)
    expect(ipc.updateDownload).not.toHaveBeenCalled()
    Object.assign(controller.state, { state: 'downloaded' })
    await nextTick()
    await w.find('[data-testid="settings-update-install"]').trigger('click')
    await flushPromises()
    const confirm = document.body.querySelector('[data-testid="settings-update-confirm-install"]')
    expect(confirm).not.toBeNull()
    ;(confirm as HTMLElement).click()
    await flushPromises()
    expect(ws.counts.install).toBe(1)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('态混淆拒绝：remote 未就绪时服务端检查拒绝且不回落 IPC 面（fail-visible error 显形）', async () => {
    const { ipc, ws, controller } = pageHarness.current!
    const w = await mountUpdatePage({ remoteActive: true })
    routeState.upstreamReady = false
    await w.find('[data-testid="settings-update-check"]').trigger('click')
    await flushPromises()
    expect(controller.state.state).toBe('error')
    expect(ws.counts.check).toBe(0)
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()
    expect(w.find('[data-testid="settings-update-error"]').exists()).toBe(true)
    // i18n mock（t 返回 key）产出：真实文案 = 网络不可达，请检查连接或前往下载页（settings.system.checkUpdateFailed）
    expect(w.text()).toContain('settings.system.checkUpdateFailed')
  })

  it('态混淆拒绝：remote 未就绪时客户端检查显式本机意图照走 IPC 面，不打 WS 域', async () => {
    const { ipc, ws } = pageHarness.current!
    const w = await mountUpdatePage({ remoteActive: true })
    routeState.upstreamReady = false
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(ipc.checkForUpdate).toHaveBeenCalledTimes(1)
    expect(ws.counts.check).toBe(0)
  })

  it('9 态适配：local 挂载即拉 status 快照 downloading 渲染进度（downloading 阶段含 percent）', async () => {
    const w = await mountUpdatePage({ wsSnapshot: downloadingSnapshot(42) })
    expect(w.text()).toContain('下载中 42%')
    expect(w.text()).not.toContain('下载中 0%')
  })

  it('9 态适配：local 页面重载（重新挂载）后 downloading 进度仍可见', async () => {
    const first = await mountUpdatePage({ wsSnapshot: downloadingSnapshot(42) })
    expect(first.text()).toContain('下载中 42%')
    first.unmount()
    wrapper = null
    document.body.innerHTML = ''
    const second = await mountUpdatePage({ wsSnapshot: downloadingSnapshot(42) })
    expect(second.text()).toContain('下载中 42%')
  })

  it('下载完成自动切重启入口：local 下 WS progress 广播 percent=100 → downloaded 重启按钮自动在场（无手动刷新）', async () => {
    const { ws } = pageHarness.current!
    const w = await mountUpdatePage()
    expect(w.find('[data-testid="settings-update-install"]').exists()).toBe(false)
    ws.fireProgress({ phase: 'downloading', progress: { percent: 100 } })
    await nextTick()
    expect(w.find('[data-testid="settings-update-install"]').exists()).toBe(true)
  })

  it('remote 客户端下载异步受理：IPC 进度推送推进百分比（66%）→ 完成切 downloaded', async () => {
    const { ipc } = pageHarness.current!
    let settle: ((v: { downloaded: boolean }) => void) | null = null
    const w = await mountUpdatePage({ remoteActive: true })
    ipc.checkForUpdate.mockResolvedValue({ info: makeReleasePage('1.2.3'), rateLimited: false })
    ipc.updateDownload.mockImplementation(
      () =>
        new Promise<{ downloaded: boolean }>((resolve) => {
          settle = resolve
        }),
    )
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    await w.find('[data-testid="client-update-download"]').trigger('click')
    await nextTick()
    settingsApi.holder.progressCb?.({ stage: 'downloading', percent: 66 })
    await nextTick()
    expect(w.find('[data-testid="client-update-progress"]').text()).toContain('66%')
    ;(settle as unknown as ((v: { downloaded: boolean }) => void) | undefined)?.({ downloaded: true })
    await flushPromises()
    expect(w.find('[data-testid="client-update-install"]').exists()).toBe(true)
  })

  it('remote 客户端下载中进度帧恢复：挂载后收到本机 downloading 进度即呈现下载中百分比', async () => {
    const w = await mountUpdatePage({ remoteActive: true })
    expect(w.find('[data-testid="client-update-progress"]').exists()).toBe(false)
    settingsApi.holder.progressCb?.({ stage: 'downloading', percent: 37 })
    await nextTick()
    expect(w.find('[data-testid="client-update-progress"]').text()).toContain('37%')
    expect(w.find('[data-testid="client-update-check"]').exists()).toBe(false)
  })

  it('remote 客户端已下载恢复：挂载时 getPreloaded 命中有效新版产物 → 直接呈现重启安装入口', async () => {
    resetHarness()
    settingsApi.getPreloaded.mockResolvedValue({ release: makeReleasePage('1.2.3'), filePath: '/tmp/pkg.zip' })
    routeState.remoteActive = true
    const { default: UpdatePage } = await import('@/components/settings/update/UpdatePage.vue')
    wrapper = mount(UpdatePage)
    await flushPromises()
    expect(wrapper.find('[data-testid="client-update-install"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="client-update-install"]').text()).toContain('重启')
  })

  it('remote 客户端检查无新版回 idle：检查按钮恢复在场', async () => {
    const w = await mountUpdatePage({ remoteActive: true })
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="client-update-check"]').exists()).toBe(true)
    expect(w.find('[data-testid="client-update-version"]').exists()).toBe(false)
  })
})

describe('updatePage i18n 双侧键齐备', () => {
  it('zh-CN / en-US updatePage 段 key 集合一致且语义对应（clientLabel/serverLabel/serverVersionUnavailable）', async () => {
    const zh = (await import('@/i18n/locales/zh-CN/updatePage')).default
    const en = (await import('@/i18n/locales/en-US/updatePage')).default
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(zhKeys).toEqual(['clientLabel', 'clientSectionTitle', 'serverCheckLabel', 'serverLabel', 'serverSectionTitle', 'serverVersionUnavailable'])
    for (const key of zhKeys) {
      expect(String(zh[key as keyof typeof zh]).length).toBeGreaterThan(0)
      expect(String(en[key as keyof typeof en]).length).toBeGreaterThan(0)
    }
  })
})
