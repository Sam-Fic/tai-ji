import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { effectScope } from 'vue'
import { useUpdateInstallActions } from '@/composables/features/settings/useUpdateInstallActions'
import type { CompatDecision, LatestReleaseInfo, LaunchResult } from '@taiji/shared'
// app-update-markdown-stub 必须先于 app-update-mount import（后者加载 SUT 时 mock 工厂立即执行）
import {
  getCardUpdateHarness,
  makeCardRelease,
  resetCardUpdateHarness,
  setCardUpdateState,
  useAppUpdateCardModule,
} from '../helpers/update-card-mock'
import { markdownStubModule, renderMarkdownMock } from '../helpers/app-update-markdown-stub'
import {
  ipc,
  controller,
  makeUpdateRelease,
  makeCheckHang,
  setupAppUpdate,
  setupAppUpdateLifecycle,
  startAutoCheckChain,
  type AppUpdateHandle,
} from '../helpers/app-update-mount'

// ── 来源 update-dialogs.test.ts 的 mock 面（升级确认对话框节）：注册置于文件顶
// （先于任何会触发 useAppUpdate 模块装载的 import），工厂引用顶层绑定规避 TDZ ──
const capabilityMock = vi.hoisted(() => vi.fn())
vi.mock('@/composables/features/settings/useAppUpdate', () => useAppUpdateCardModule())
vi.mock('@/lib/ipc', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ipc')>(),
  getCompatibleRestartCapability: capabilityMock,
}))
import UpdateButton from '@/components/sidebar/UpdateButton.vue'
import UpdateCheckCard from '@/components/settings/UpdateCheckCard.vue'

// W4: useToast mock（launch result toast 测试用）
const toastFns = vi.hoisted(() => ({
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}))
vi.mock('@/composables/useToast', () => ({
  useToast: () => toastFns,
}))

vi.mock('@taiji/ui/features/chat/markdown', () => markdownStubModule())

setupAppUpdateLifecycle({ primeIpc: true, stubAppVersion: true, markdownHtml: '<h2>新特性</h2>' })

/** 进入 available 态的公共前置：mock 检出指定版本（默认 0.9.0，null = 无新版）→ 订阅 → 执行一次检查 */
async function enterAvailable(info: LatestReleaseInfo | null = makeUpdateRelease('0.9.0')): Promise<AppUpdateHandle> {
  ipc.checkForUpdate.mockResolvedValue({ info, rateLimited: false })
  const handle = setupAppUpdate()
  await handle.result.checkForUpdate()
  return handle
}

/** STALE 装置：下载期间 main 权威拒绝旧版（推 UPDATE_STALE_RELEASE 错误并 reject） */
function makeDownloadStale(): void {
  ipc.updateDownload.mockImplementation(async () => {
    ipc.fireError({ stage: 'downloading', message: '更新信息已过期', errorCode: 'UPDATE_STALE_RELEASE' })
    throw { message: '更新信息已过期', stage: 'downloading', errorCode: 'UPDATE_STALE_RELEASE' }
  })
}

/** 预下载恢复装置：置 getPreloaded 产物（可选先 stub 当前版本触发检查分支）→ 订阅 → 执行恢复 */
async function restorePreloaded(
  release: LatestReleaseInfo | null,
  appVersion?: string,
): Promise<AppUpdateHandle & { restored: boolean }> {
  if (appVersion !== undefined) vi.stubGlobal('__APP_VERSION__', appVersion)
  ipc.getPreloaded.mockResolvedValue(release === null ? null : { release, filePath: '/tmp/preloaded.zip' })
  const handle = setupAppUpdate()
  const restored = await controller.restorePreloadedUpdate()
  return { ...handle, restored }
}

/** RD-4#5 装置：置 check 网络失败后按触发轴执行检查（manual 显形 / auto 静默断言留在用例） */
async function checkWithNetworkFailure(force: boolean, source: 'manual' | 'auto'): Promise<AppUpdateHandle> {
  ipc.checkForUpdate.mockRejectedValue(new Error('network down'))
  const handle = setupAppUpdate()
  await handle.result.checkForUpdate(force, source)
  return handle
}

/** W4 装置：置 launch result 后 initAutoCheck 启动（toast 断言留在用例，返回 stop 收尾） */
function launchWithResult(result: LaunchResult): () => void {
  ipc.getLaunchResult.mockResolvedValue(result)
  const { stop } = setupAppUpdate({ initAutoCheck: true })
  return stop
}

describe('useAppUpdate', () => {
  it('checkForUpdate 有新版 → state="available" + latestRelease 填充', async () => {
    const { result, stop } = await enterAvailable()
    // renderMarkdown 异步，waitFor 等 html 填充
    await vi.waitFor(() => {
      expect(result.state.releaseNotesHtml).toBe('<h2>新特性</h2>')
    }, { interval: 1 })

    expect(result.state.state).toBe('available')
    expect(result.state.latestRelease?.version).toBe('0.9.0')
    expect(result.state.releaseNotesHtml).toBe('<h2>新特性</h2>')
    expect(renderMarkdownMock).toHaveBeenCalledWith('## 新特性\n- 支持 foo')
    stop()
  })

  it('checkForUpdate 无新版 → state="idle"', async () => {
    const { result, stop } = await enterAvailable(null)
    expect(result.state.state).toBe('idle')
    expect(result.state.latestRelease).toBeNull()
    stop()
  })

  it('checkForUpdate 限额退避（rateLimited=true）→ 状态不回退 + 每窗口一次性提示（RM2.3）', async () => {
    toastFns.info.mockClear()
    // 先进入 available（已有升级提醒）
    ipc.checkForUpdate.mockResolvedValueOnce({ info: makeUpdateRelease('0.9.0'), rateLimited: false })
    const { result, stop } = setupAppUpdate()
    await result.checkForUpdate()
    expect(result.state.state).toBe('available')

    // 退避窗口内的检查（周期/补查/手动同路径）：null + rateLimited=true
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: true })
    await result.checkForUpdate(true)
    // 「限额未知」≠「确认无新版」：available 提醒不回退 idle
    expect(result.state.state).toBe('available')
    // 非侵入提示一次（不进 error 态，info toast）
    expect(toastFns.info).toHaveBeenCalledTimes(1)
    expect(toastFns.info).toHaveBeenCalledWith('更新检查服务限流，约 2 小时内暂停自动检查')

    // 同窗口内再查不重复提示
    await result.checkForUpdate(true)
    expect(toastFns.info).toHaveBeenCalledTimes(1)

    // 窗口结束（拿到确定答案）→ 去重标记复位；确认无新版正常回退 idle
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: false })
    await result.checkForUpdate(true)
    expect(result.state.state).toBe('idle')

    // 新退避窗口可再次提示
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: true })
    await result.checkForUpdate(true)
    expect(toastFns.info).toHaveBeenCalledTimes(2)
    stop()
  })

  it('onUpdateError UPDATE_STALE_RELEASE → 不进 error 态，自动重查拿新 latest（§3.5.1② / T3）', async () => {
    toastFns.info.mockClear()
    toastFns.error.mockClear()
    const { result, stop } = await enterAvailable()
    expect(result.state.state).toBe('available')

    // 用户点下载期间服务端发了更新版本：main 权威解析拒绝旧版本并推 STALE 错误
    makeDownloadStale()
    // 自动重查拿到更新的 latest
    ipc.checkForUpdate.mockResolvedValue({ info: makeUpdateRelease('0.9.1'), rateLimited: false })

    await result.performDownload()

    // 不进 error 态；自动重查后 available(v0.9.1)，用户再点下载即拿新版本
    await vi.waitFor(() => {
      expect(result.state.state).toBe('available')
    }, { interval: 1 })
    expect(result.state.latestRelease?.version).toBe('0.9.1')
    // 信息性提示而非错误 toast
    expect(toastFns.info).toHaveBeenCalledWith('检测到更新的版本，已为你刷新更新信息')
    expect(toastFns.error).not.toHaveBeenCalled()
    stop()
  })

  it('onUpdateError UPDATE_STALE_RELEASE + 自动重查恰逢限额 → 不固化 downloading 假态（#24 回归）', async () => {
    toastFns.info.mockClear()
    const { result, stop } = await enterAvailable()
    expect(result.state.state).toBe('available')

    // STALE 错误推送触发自动重查，重查恰逢限额退避窗口：{info:null, rateLimited:true}
    makeDownloadStale()
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: true })

    await result.performDownload()

    // 修复前：performDownload 已置 downloading 且 catch 被 errorHandled 去重跳过，
    // STALE 分支不置态 → 自动重查 prevState='downloading' 被 rateLimited 恢复固化，
    // UpdateCheckCard downloading 态无按钮 + 周期检查跳过 → UI 永久卡死。
    // 修复后：STALE 分支在重查前显式置 available，rateLimited 恢复 available（稳定态有出路）。
    await vi.waitFor(() => {
      expect(result.state.state).toBe('available')
    }, { interval: 1 })
    expect(result.state.state).not.toBe('downloading')
    expect(result.state.state).not.toBe('checking')
    stop()
  })

  it('performDownload 经 onUpdateProgress 推送做 stage 转换（downloading→replacing），downloaded:true 后置 downloaded', async () => {
    const { result, stop } = await enterAvailable()
    ipc.updateDownload.mockImplementation(async () => {
      // 触发主进程推送：downloading 30% → replacing 100%（verifying 已随批次 3 删 perform 移除，m3）
      ipc.fireProgress({ stage: 'downloading', percent: 30 })
      ipc.fireProgress({ stage: 'replacing', percent: 100 })
      return { downloaded: true }
    })
    await result.performDownload()

    // 推送过程中 percent 累积到 100；downloaded:true → state=downloaded（下载止于此，restart 是 install 阶段）
    expect(result.state.percent).toBe(100)
    expect(result.state.state).toBe('downloaded')
    expect(ipc.updateDownload).toHaveBeenCalled()
    stop()
  })

  it('performDownload 在 progress 推到中间态后 resolve {downloaded:true}，state 置 downloaded 不卡在 downloading', async () => {
    const { result, stop } = await enterAvailable()
    // 模拟：main 只推了一次 downloading 进度，updateDownload 随即 resolve
    ipc.updateDownload.mockImplementation(async () => {
      ipc.fireProgress({ stage: 'downloading', percent: 50 })
      return { downloaded: true }
    })
    await result.performDownload()

    // downloaded:true 覆盖中间态 → state=downloaded（不卡在 downloading）
    expect(result.state.state).toBe('downloaded')
    expect(result.state.percent).toBe(50)
    stop()
  })

  it('performDownload downloaded=true → state="downloaded"（基础成功路径）', async () => {
    const { result, stop } = await enterAvailable()
    await result.performDownload()

    expect(result.state.state).toBe('downloaded')
    stop()
  })

  it('onUpdateError 推送 → state="error" + errorMessage（SSOT）', async () => {
    const { result, stop } = await enterAvailable()
    ipc.updateDownload.mockImplementation(async () => {
      // 触发主进程错误推送（SSOT 优先于 performDownload catch）
      ipc.fireError({ stage: 'downloading', message: '校验失败：sha256 不匹配' })
      return { downloaded: false }
    })
    await result.performDownload()

    expect(result.state.state).toBe('error')
    expect(result.state.errorMessage).toBe('校验失败：sha256 不匹配')
    stop()
  })

  it('onUpdateError errorCode="UPDATE_UNSUPPORTED_PLATFORM" → state="unsupported"', async () => {
    const { result, stop } = await enterAvailable()
    ipc.updateDownload.mockImplementation(async () => {
      ipc.fireError({
        stage: 'init',
        message: '当前平台不支持自动升级',
        errorCode: 'UPDATE_UNSUPPORTED_PLATFORM',
      })
      return { downloaded: false }
    })
    await result.performDownload()

    expect(result.state.state).toBe('unsupported')
    stop()
  })

  it('performDownload catch 在 !errorHandled 时兜底置 error（去重：onUpdateError 未触发）', async () => {
    const { result, stop } = await enterAvailable()
    // updateDownload reject 且未触发 onUpdateError → 走兜底 error
    ipc.updateDownload.mockRejectedValue(new Error('网络中断'))
    await result.performDownload()

    expect(result.state.state).toBe('error')
    expect(result.state.errorMessage).toBe('网络中断')
    stop()
  })

  // ── W3 验收并入（原独立文件 useAppUpdate.w3-acceptance.test.ts，同 mock 装置）──
  // errorSuggestion 填充（D9 网络类错误码追加手动下载指引）+ toast 只弹摘要。
  const MANUAL_HINT_ZH = '也可从 release 页手动下载安装包，放入手动升级目录后重试（目录路径见 设置 → 更新 → 手动升级通道）'

  it('onUpdateError 带 suggestion 的网络类错误 → errorSuggestion = suggestion + D9 追加段', () => {
    const { result, stop } = setupAppUpdate()
    ipc.fireError({
      stage: 'downloading',
      message: '无法连接代理 (EHOSTUNREACH)',
      errorCode: 'UPDATE_PROXY_UNREACHABLE',
      suggestion: 'macOS 未授予「本地网络」权限。恢复指引：系统设置 → 隐私与安全性 → 本地网络 → 允许「太极」，重启应用后重试',
    })

    expect(result.state.state).toBe('error')
    expect(result.state.errorMessage).toBe('无法连接代理 (EHOSTUNREACH)')
    expect(result.state.errorSuggestion).toBe(
      `macOS 未授予「本地网络」权限。恢复指引：系统设置 → 隐私与安全性 → 本地网络 → 允许「太极」，重启应用后重试\n${MANUAL_HINT_ZH}`,
    )
    stop()
  })

  it('无 suggestion 的网络类错误 → errorSuggestion = D9 手动下载指引', () => {
    const { result, stop } = setupAppUpdate()
    ipc.fireError({ stage: 'downloading', message: '网络连接失败', errorCode: 'UPDATE_NETWORK_FAILED' })

    expect(result.state.state).toBe('error')
    expect(result.state.errorMessage).toBe('网络连接失败')
    expect(result.state.errorSuggestion).toBe(MANUAL_HINT_ZH)
    stop()
  })

  it('onUpdateError 渡口拒绝（COMPAT_FERRY_REJECTED）→ errorMessage 取 i18n 文案而非 main 下发 message（双语承诺）', () => {
    toastFns.error.mockClear()
    const { result, stop } = setupAppUpdate()
    // main 侧不持 UI 文案：message 置空，仅结构化 errorCode（reason 后缀不细分文案）
    ipc.fireError({ stage: 'replacing', message: '', errorCode: 'COMPAT_FERRY_REJECTED:version-mismatch' })

    expect(result.state.state).toBe('error')
    expect(result.state.errorMessage).toBe('升级后无法保留会话，已重新启动 pi')
    // toast 与行内文案同源（都来自 renderer i18n 映射）
    expect(toastFns.error).toHaveBeenCalledWith('升级后无法保留会话，已重新启动 pi')
    stop()
  })

  it('onUpdateError 触发 error toast，只弹摘要不弹 suggestion（单参数）', () => {
    setupAppUpdate()
    // toastFns 为模块级 hoisted spy（不被 beforeEach 重置），用例内先清零隔离
    toastFns.error.mockClear()
    ipc.fireError({
      stage: 'downloading',
      message: '无法连接代理 (EHOSTUNREACH)',
      errorCode: 'UPDATE_PROXY_UNREACHABLE',
      suggestion: '很长的恢复指引文案...',
    })

    expect(toastFns.error).toHaveBeenCalledTimes(1)
    expect(toastFns.error).toHaveBeenCalledWith('无法连接代理 (EHOSTUNREACH)')
    // toast 只传 message，不传 suggestion
    expect(toastFns.error.mock.calls[0].length).toBe(1)
  })

  // [HISTORICAL] 回归：传给 ipc 的 release 必须是 plain object，不能是 Vue reactive proxy。
  // 事故：state.latestRelease 存入 reactive(state) 后被 Vue 深度代理化（含嵌套 assets），
  // performDownload 把 proxy 传给 ipcRenderer.invoke → Electron structured clone 抛
  // "an object could not be cloned" → invoke reject 被 catch 吞成 errorMessage，
  // 用户在 UpdateButton hover 看到英文 clone 报错。
  // [批次 3 RC1] 旧用例验证「传给 ipc 的是 plain object（toRaw 解包）」——契约版本号化后
  // updateDownload 只传 version 字符串，proxy/structuredClone 问题不再存在；本用例改为
  // 断言传给 ipc 的是 available release 的 version 字段（意图透传）。
  it('performDownload 传给 ipc 的是 available release 的 version 字符串（批次 3 契约）', async () => {
    const { result, stop } = await enterAvailable()
    // 捕获 updateDownload 实际收到的参数（IPC 入参）
    const received: string[] = []
    ipc.updateDownload.mockImplementation(async (v) => {
      received.push(v)
      return { downloaded: true }
    })
    await result.performDownload()

    expect(received).toEqual(['0.9.0'])
    stop()
  })

  it('openFallbackUrl 调 ipc.openExternal(latestRelease.htmlUrl)', async () => {
    ipc.openExternal.mockResolvedValue(undefined)
    const { result, stop } = await enterAvailable()
    await result.openFallbackUrl()

    expect(ipc.openExternal).toHaveBeenCalledWith(makeUpdateRelease('0.9.0').htmlUrl)
    stop()
  })

  // ── RD-4#9：逃生通道自身裸崩修复 ──
  it('RD-4#9: openFallbackUrl IPC 失败 → toastError 带可复制 URL（不变 unhandledRejection）', async () => {
    ipc.openExternal.mockRejectedValue(new Error('shell.openPath failed'))
    toastFns.error.mockClear()
    const { result, stop } = await enterAvailable()
    await result.openFallbackUrl()

    // 逃生通道自身失败不再静默失灵：toast 报错并把 release.htmlUrl 直接可复制地给出
    expect(toastFns.error).toHaveBeenCalledWith('无法打开下载页，请手动访问 ' + makeUpdateRelease('0.9.0').htmlUrl)
    stop()
  })

  // ── RD-4#5：手动检查失败显形 / 自动检查保持静默 ──
  it('RD-4#5: manual 检查网络失败 → state="error" + errorMessage（与「已是最新」可区分）', async () => {
    const { result, stop } = await checkWithNetworkFailure(true, 'manual')

    expect(result.state.state).toBe('error')
    expect(result.state.errorMessage).toBe('网络不可达，请检查连接或前往下载页')
    stop()
  })

  it('RD-4#5: auto 检查网络失败 → 保持静默回退 idle（不打 error 态）', async () => {
    const { result, stop } = await checkWithNetworkFailure(false, 'auto')

    expect(result.state.state).toBe('idle')
    expect(result.state.errorMessage).toBe('')
    stop()
  })

  // ── performInstall（安装/重启阶段）──
  it('performInstall 乐观置 replacing（IPC 往返延迟内 state 立即变 replacing，堵二次点击竞态）', async () => {
    // updateInstall 返回 pending promise，调 performInstall 后同步检查 state
    let resolveInstall!: (v: { triggerRestart: boolean }) => void
    ipc.updateInstall.mockImplementation(
      () => new Promise<{ triggerRestart: boolean }>((r) => { resolveInstall = r }),
    )
    const { result, stop } = setupAppUpdate()
    const p = result.performInstall()
    // 同步断言：state 已乐观置 replacing（不等 IPC 往返）
    expect(result.state.state).toBe('replacing')
    resolveInstall({ triggerRestart: false })
    await p
    stop()
  })

  it('performInstall triggerRestart=true → state="restarting"', async () => {
    const { result, stop } = setupAppUpdate()
    await result.performInstall()
    expect(result.state.state).toBe('restarting')
    stop()
  })

  it('performInstall 失败 → state="error" + errorMessage（兜底）', async () => {
    ipc.updateInstall.mockRejectedValue(new Error('替换文件失败'))
    const { result, stop } = setupAppUpdate()
    await result.performInstall()
    expect(result.state.state).toBe('error')
    expect(result.state.errorMessage).toBe('替换文件失败')
    stop()
  })

  // ── restorePreloadedUpdate（功能 2：预下载恢复）──
  it('restorePreloadedUpdate 有效预下载产物 → state="downloaded" + latestRelease 填充，返回 true', async () => {
    const { result, stop, restored } = await restorePreloaded(makeUpdateRelease('0.9.0'))

    expect(restored).toBe(true)
    expect(result.state.state).toBe('downloaded')
    expect(result.state.latestRelease?.version).toBe('0.9.0')
    stop()
  })

  it('restorePreloadedUpdate 无预下载产物（null）→ no-op，state 不变，返回 false', async () => {
    const { result, stop, restored } = await restorePreloaded(null)

    expect(restored).toBe(false)
    expect(result.state.state).toBe('idle')
    expect(result.state.latestRelease).toBeNull()
    stop()
  })

  // ── restorePreloadedUpdate 版本检查（w2-frontend-guard：前端兜底拦截过期产物）──
  it('W2TC1：currentVersion < preloaded.version（0.8.48 < 0.8.49）→ 检查放行，恢复 downloaded', async () => {
    const { result, stop, restored } = await restorePreloaded(makeUpdateRelease('0.8.49'), '0.8.48')

    expect(restored).toBe(true)
    expect(result.state.state).toBe('downloaded')
    expect(result.state.latestRelease?.version).toBe('0.8.49')
    stop()
  })

  it('W2TC2：currentVersion >= preloaded.version（0.8.49 >= 0.8.49）→ 检查拦截，不恢复，回退 pending', async () => {
    const { result, stop, restored } = await restorePreloaded(makeUpdateRelease('0.8.49'), '0.8.49')

    expect(restored).toBe(false)
    expect(result.state.state).not.toBe('downloaded')
    expect(result.state.state).toBe('idle')
    expect(result.state.latestRelease).toBeNull()
    stop()
  })

  it('W2TC3：preloaded.version 非 semver → compare 抛错 catch 后继续恢复（对齐后端 keep 语义）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // makeUpdateRelease 填合法字段，仅覆盖 version 为非法 semver 触发 compare 抛错
    const { result, stop, restored } = await restorePreloaded(
      { ...makeUpdateRelease('0.8.49'), version: 'not-a-version' },
      '0.8.49',
    )

    expect(warnSpy).toHaveBeenCalled()
    expect(restored).toBe(true)
    expect(result.state.state).toBe('downloaded')
    warnSpy.mockRestore()
    stop()
  })

  // ── 状态检查 ES4/ES5（downloaded 态不被联网检测误覆盖）──
  it('状态检查 ES4：downloaded 态检测到同版本 → 不被覆盖为 available（保持 downloaded）', async () => {
    // 通过 restorePreloadedUpdate 恢复 downloaded 态：同时设 pendingRestored=true，
    // 否则 checkForUpdate 进入时会置 checking 态破坏检查前提（pendingRestored 守的是 checking 回退）
    const { result, stop } = await restorePreloaded(makeUpdateRelease('0.8.44'))
    expect(result.state.state).toBe('downloaded')

    // 同版本检测（mock 排在恢复后、checkForUpdate 调用前即生效）
    ipc.checkForUpdate.mockResolvedValue({ info: makeUpdateRelease('0.8.44'), rateLimited: false })
    await result.checkForUpdate()
    // ES4：downloaded + 同版本 → 不覆盖，保持 downloaded（仅刷新 latestRelease）
    expect(result.state.state).toBe('downloaded')
    expect(result.state.latestRelease?.version).toBe('0.8.44')
    stop()
  })

  it('状态检查 ES5：downloaded 态检测到更新版本 → 退回 available（追新版）', async () => {
    const { result, stop } = await restorePreloaded(makeUpdateRelease('0.8.44'))
    expect(result.state.state).toBe('downloaded')

    // 更新版本检测
    ipc.checkForUpdate.mockResolvedValue({ info: makeUpdateRelease('0.8.46'), rateLimited: false })
    await result.checkForUpdate()
    // ES5：downloaded + 更新版本 → 退回 available（追新版，旧 preloaded 由 main 侧下次 download 自动清）
    expect(result.state.state).toBe('available')
    expect(result.state.latestRelease?.version).toBe('0.8.46')
    stop()
  })
})

// ── RD-4#4：订阅引用计数修正（第 2/3 消费者也注册 onScopeDispose，末位 dispose 才退订）──
describe('useAppUpdate 订阅引用计数（RD-4#4）', () => {
  it('多消费者：listener 只注册一次；首/中 dispose 不退订，末位 dispose 才退订', () => {
    const scope1 = effectScope()
    const scope2 = effectScope()
    scope1.run(() => { controller.subscribeProgress() })
    scope2.run(() => { controller.subscribeProgress() })
    const r1 = controller
    const r2 = controller

    // 同一控制器的多消费者读同一份 state（容器化后单实例共享 state，结构恒成立）
    expect(r1.state).toBe(r2.state)
    // 旧 bug：第 2 消费者在 refCount!==1 时早退 return，永不注册 onScopeDispose。修正后
    // listener 仍只注册一次（仅首个消费者），但每个消费者都挂了 onScopeDispose。
    expect(ipc.onUpdateProgress).toHaveBeenCalledTimes(1)
    expect(ipc.onUpdateError).toHaveBeenCalledTimes(1)

    // 首个消费者 dispose → refCount 2→1（未归零），不退订：进度推送仍可达存活消费者
    scope1.stop()
    ipc.fireProgress({ stage: 'downloading', percent: 42 })
    expect(r2.state.percent).toBe(42)

    // 末位消费者 dispose → refCount 归零，退订：进度推送不再可达
    scope2.stop()
    ipc.fireProgress({ stage: 'downloading', percent: 99 })
    expect(r2.state.percent).toBe(42)
  })

  it('三个消费者：第 3 个 dispose 后才真正退订（onUpdateError 亦只注册一次）', () => {
    const scopes = [effectScope(), effectScope(), effectScope()]
    scopes.forEach((s) => {
      s.run(() => { controller.subscribeProgress() })
    })
    const results = [controller, controller, controller]
    expect(ipc.onUpdateError).toHaveBeenCalledTimes(1)

    scopes[0].stop()
    scopes[1].stop()
    // 还差一个存活：错误推送仍可达
    ipc.fireError({ stage: 'downloading', message: 'still alive' })
    expect(results[2].state.state).toBe('error')
    expect(results[2].state.errorMessage).toBe('still alive')

    // 末位 dispose → 退订，错误推送不再可达
    results[2].state.state = 'idle'
    scopes[2].stop()
    ipc.fireError({ stage: 'downloading', message: 'after teardown' })
    expect(results[2].state.state).toBe('idle')
  })
})

// ── W4: 启动结果 toast（launch result）──────────────────────────
describe('W4: launch result toast', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('A4-done-toast-vitest: done status → info toast sidebar.update.upgradedToast（i18n 解析）', async () => {
    const stop = launchWithResult({ status: 'done', version: '0.9.9' })
    // initAutoCheck 内 checkLaunchResult 是 fire-and-forget，等微任务完成。
    // 断言真实 i18n（@/i18n 默认 zh-CN）解析插值后的完整文案，同时锁住 {version} 占位传参
    await vi.waitFor(() => {
      expect(toastFns.info).toHaveBeenCalledWith('已升级到 v0.9.9')
    }, { interval: 1 })
    expect(toastFns.warning).not.toHaveBeenCalled()
    stop()
  })

  it('A6-rolledback-toast-vitest: rolled-back status → warning toast sidebar.update.rolledBack（i18n 解析）', async () => {
    const stop = launchWithResult({ status: 'rolled-back', version: '0.9.7' })
    // 精确断言 {version} 插值位置在句尾旧版本处
    await vi.waitFor(() => {
      expect(toastFns.warning).toHaveBeenCalledWith('上次升级未完成，已恢复到 v0.9.7')
    }, { interval: 1 })
    stop()
  })

  it('A5-failed-toast-vitest: failed status → warning toast sidebar.update.upgradeFailed（无版本号）', async () => {
    const stop = launchWithResult({ status: 'failed', version: '0.9.9' })
    // upgradeFailed 键不含 {version} 占位：精确断言完整文案 + 仅此一次调用（排除混入带版本的键）
    await vi.waitFor(() => {
      expect(toastFns.warning).toHaveBeenCalledWith('上次升级未完成')
    }, { interval: 1 })
    expect(toastFns.warning).toHaveBeenCalledTimes(1)
    stop()
  })

  it('A5b-failed-error-mapping-vitest: failed + extract failed → 细分原因文案（A-D1 透传映射）', async () => {
    const stop = launchWithResult({ status: 'failed', version: '0.9.9', error: 'extract failed' })
    await vi.waitFor(() => {
      expect(toastFns.warning).toHaveBeenCalledWith('解压新版本失败，请检查磁盘空间后重试')
    }, { interval: 1 })
    expect(toastFns.warning).toHaveBeenCalledTimes(1)
    stop()
  })

  it('A5c-failed-unknown-error-fallback-vitest: failed + 未收录 error 码 → 回退通用文案', async () => {
    const stop = launchWithResult({ status: 'failed', version: '0.9.9', error: 'future-code' })
    await vi.waitFor(() => {
      expect(toastFns.warning).toHaveBeenCalledWith('上次升级未完成')
    }, { interval: 1 })
    stop()
  })

  it('A5d-failed-installer-exited-vitest: failed + win 动态码 installer exited 1626 → 安装器文案（前缀匹配）', async () => {
    const stop = launchWithResult({ status: 'failed', version: '0.9.9', error: 'installer exited 1626' })
    await vi.waitFor(() => {
      expect(toastFns.warning).toHaveBeenCalledWith('安装程序执行失败，请重新下载更新')
    }, { interval: 1 })
    stop()
  })

  it('A7-null-no-toast-vitest: null result → no toast + getLaunchResult 被调用', async () => {
    const stop = launchWithResult(null)
    // 给微任务时间完成（0ms 宏任务让步足够——姊妹用例已证明，无需 50ms 真实等待）
    await new Promise((r) => setTimeout(r, 0))
    // A7: getLaunchResult 必须被调用（新实现的 checkLaunchResult 会调它）
    expect(ipc.getLaunchResult).toHaveBeenCalled()
    // null 结果不弹 toast
    expect(toastFns.info).not.toHaveBeenCalled()
    expect(toastFns.warning).not.toHaveBeenCalled()
    stop()
  })
})

// ═══════════════════════════════════════════════════════════════════
// 源: useAppUpdate.check-timeout.test.ts（ipc check 超时兜底，fake timers 节）
//
// ═══════════════════════════════════════════════════════════════════
describe('useAppUpdate ipc check 事件收终（墙钟判死已退役）', () => {
  setupAppUpdateLifecycle({
    fakeTimers: true,
    primeIpc: true,
    stubAppVersion: true,
    markdownHtml: '<h2>notes</h2>',
  })

  it('check 挂起：60s 推进后无墙钟到点放弃（收终锚通道死亡事件，非时间窗）', async () => {
    const resolveLate = makeCheckHang()
    const { result, stop } = setupAppUpdate()

    const pending = result.checkForUpdate(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(result.state.state).toBe('checking')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(result.state.state).toBe('checking')

    resolveLate({ info: null, rateLimited: false })
    await pending
    expect(result.state.state).toBe('idle')
    stop()
  })

  it('迟到 resolve 丢弃：第二次 check 已收回终，旧 promise 迟到结果不改写 state', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    ipc.checkForUpdate.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
    const { result, stop } = setupAppUpdate()

    const first = result.checkForUpdate(false)
    await vi.advanceTimersByTimeAsync(0)
    ipc.checkForUpdate.mockResolvedValueOnce({ info: null, rateLimited: false })
    await result.checkForUpdate(false)
    expect(result.state.state).toBe('idle')

    resolveFirst({
      info: {
        version: '9.9.9',
        tagName: 'v9.9.9',
        releaseNotes: '',
        publishedAt: '',
        htmlUrl: '',
        assets: {},
      },
      rateLimited: false,
    })
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(result.state.state).toBe('idle')
    expect(result.state.latestRelease?.version).toBeUndefined()
    stop()
  })
})


describe('useUpdateInstallActions', () => {
  it('打开确认不安装；稍后只关闭', () => {
    const install = vi.fn(async () => {})
    const actions = useUpdateInstallActions(install)
    actions.onInstallClick()
    expect(actions.showConfirmDialog.value).toBe(true)
    expect(install).not.toHaveBeenCalled()
    actions.onLater()
    expect(actions.showConfirmDialog.value).toBe(false)
    expect(install).not.toHaveBeenCalled()
  })

  it('确认先关闭对话框，再执行安装', async () => {
    const install = vi.fn(async () => {})
    const actions = useUpdateInstallActions(install)
    actions.onInstallClick()
    await actions.onConfirmInstall()
    expect(actions.showConfirmDialog.value).toBe(false)
    expect(install).toHaveBeenCalledTimes(1)
  })
})

// ======== 来源：update-dialogs.test.ts（升级确认对话框——同一 app-update 特性的对话框面
// 归并同文件；useAppUpdate card harness mock 仅本节消费面，宿主 composable 图不消费该模块；
// useToast 由宿主三键 mock 承接）========
describe('升级确认对话框（原 update-dialogs.test.ts）', () => {
  let wrapper: ReturnType<typeof mount> | null = null

  beforeEach(() => {
    resetCardUpdateHarness()
    capabilityMock.mockReset().mockResolvedValue({ keepsPiAlive: false })
  })
  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
  })

const entries = [
  { name: 'sidebar', component: UpdateButton, open: 'update-downloaded', prefix: 'update', postponeTestid: 'update-postpone' },
  { name: 'settings', component: UpdateCheckCard, open: 'settings-update-install', prefix: 'settings-update', postponeTestid: 'settings-update-confirm-postpone' },
] as const

async function openDialog(entry: typeof entries[number], decision?: CompatDecision, keepsPiAlive = false): Promise<void> {
  capabilityMock.mockResolvedValue({ keepsPiAlive })
  setCardUpdateState({ state: 'downloaded', latestRelease: makeCardRelease('0.9.0', decision) })
  wrapper = mount(entry.component)
  await flushPromises()
  await wrapper.find(`[data-testid="${entry.open}"]`).trigger('click')
  await nextTick()
}

describe.each(entries)('$name 升级确认对话框', (entry) => {
  it('非兼容：警告文案、退出并升级与稍后；稍后不安装', async () => {
    await openDialog(entry, 'incompatible', true)
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-incompatible"]`)?.textContent).toContain('退出并升级')
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-pi-interruption"]`)?.textContent).toContain('需完全退出')
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-install"]`)).toBeNull()
    ;(document.body.querySelector(`[data-testid="${entry.postponeTestid}"]`) as HTMLButtonElement).click()
    await flushPromises()
    expect(getCardUpdateHarness().ipc.updateInstall).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('compat 缺失：同样走非兼容变体', async () => {
    await openDialog(entry)
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-incompatible"]`)).not.toBeNull()
    expect(document.body.textContent).toContain('无法确认兼容性')
  })

  it('兼容且保活：正文去掉中断子句，标注不中断', async () => {
    await openDialog(entry, 'compatible', true)
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-install"]`)).not.toBeNull()
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-incompatible"]`)).toBeNull()
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-pi-interruption"]`)?.textContent).toContain('重启不中断 pi')
    expect(document.body.textContent).not.toContain('立即重启将中断当前所有任务')
  })

  it('兼容但能力取不到：按会中断呈现', async () => {
    capabilityMock.mockRejectedValue(new Error('unavailable'))
    await openDialog(entry, 'compatible')
    expect(document.body.querySelector(`[data-testid="${entry.prefix}-confirm-pi-interruption"]`)?.textContent).toContain('重启会中断 pi')
    expect(document.body.textContent).not.toContain('重启不中断 pi')
  })
})
})

// ── createRestoreAxis 直接单测（desktop-update 拆分补测：ws / ipc 双通道恢复链全分支）──
// 生产侧 useAppUpdate 组装时注入 ws（远程路由）或不注入（本机 IPC）；本节绕开控制器直接
// 构造轴工厂，覆盖 applyFromStatus / 版本比较 / 非 semver 降级 / pending 恢复全分支。
import { createRestoreAxis } from '@/composables/features/settings/use-app-update-restore'
import { createUpdateState } from '@/composables/features/settings/use-app-update-state'
import type { UpdateStatusSnapshot } from '@taiji/shared'
import type { AppUpdateWsChannel } from '@/composables/features/settings/use-app-update-ws'

function snapshot(overrides: Partial<UpdateStatusSnapshot> = {}): UpdateStatusSnapshot {
  return {
    currentVersion: '0.8.0',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    phase: 'idle',
    error: null,
    ...overrides,
  } as UpdateStatusSnapshot
}

function fakeWs(status: UpdateStatusSnapshot | Error): AppUpdateWsChannel {
  return {
    getStatus: () => (status instanceof Error ? Promise.reject(status) : Promise.resolve(status)),
    check: vi.fn(),
    download: vi.fn(),
    install: vi.fn(),
    onProgress: () => () => {},
    onError: () => () => {},
    onReceipt: () => () => {},
  }
}

describe('createRestoreAxis（恢复链轴直接单测）', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '0.8.0')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  it('ws 通道：downloaded 快照 → 恢复成功（latestRelease 回填 + pendingRestored + notes 渲染）', async () => {
    const release = makeUpdateRelease('0.9.0')
    const state = createUpdateState()
    const axis = createRestoreAxis({ state, ipc: { getPreloaded: vi.fn(), getPendingUpdate: vi.fn() }, ws: fakeWs(snapshot({ phase: 'downloaded', latestRelease: release, preloadedVersion: '0.9.0' })) })
    await expect(axis.restorePreloadedUpdate()).resolves.toBe(true)
    expect(state.state.latestRelease).toEqual(release)
    expect(state.state.state).toBe('downloaded')
    expect(state.flags.pendingRestored).toBe(true)
    expect(state.state.releaseNotesHtml).not.toBe('')
  })

  it('ws 通道：available 快照 → restorePreloadedUpdate false 但 pendingRestored 置位', async () => {
    const release = makeUpdateRelease('0.9.0')
    const state = createUpdateState()
    const axis = createRestoreAxis({ state, ipc: { getPreloaded: vi.fn(), getPendingUpdate: vi.fn() }, ws: fakeWs(snapshot({ phase: 'available', latestRelease: release })) })
    await expect(axis.restorePreloadedUpdate()).resolves.toBe(false)
    expect(state.flags.pendingRestored).toBe(true)
    // 快照投影：applier 把 phase=available 应用到 UI 状态机（非 downloaded 故返回 false）
    expect(state.state.state).toBe('available')
  })

  it('ws 通道：getStatus 拒绝 → failed；restorePendingUpdate 同通道吞错不抛', async () => {
    const state = createUpdateState()
    const axis = createRestoreAxis({ state, ipc: { getPreloaded: vi.fn(), getPendingUpdate: vi.fn() }, ws: fakeWs(new Error('ws down')) })
    await expect(axis.restorePreloadedUpdate()).resolves.toBe(false)
    await expect(axis.restorePendingUpdate()).resolves.toBeUndefined()
    expect(state.flags.pendingRestored).toBe(false)
  })

  it('ipc 通道：无预下载产物 → false；陈旧产物（current >= preloaded）→ false', async () => {
    const state = createUpdateState()
    const axis = createRestoreAxis({
      state,
      ipc: { getPreloaded: vi.fn().mockResolvedValue(null), getPendingUpdate: vi.fn() },
    })
    await expect(axis.restorePreloadedUpdate()).resolves.toBe(false)

    const stale = createUpdateState()
    const staleAxis = createRestoreAxis({
      state: stale,
      ipc: { getPreloaded: vi.fn().mockResolvedValue({ release: makeUpdateRelease('0.7.0'), filePath: '/tmp/x.zip' }), getPendingUpdate: vi.fn() },
    })
    await expect(staleAxis.restorePreloadedUpdate()).resolves.toBe(false)
    expect(stale.flags.pendingRestored).toBe(false)
  })

  it('ipc 通道：非 semver 版本比较失败 → 信任产物继续恢复（keep 语义）', async () => {
    const release = makeUpdateRelease('not-a-semver')
    const state = createUpdateState()
    const axis = createRestoreAxis({
      state,
      ipc: { getPreloaded: vi.fn().mockResolvedValue({ release, filePath: '/tmp/x.zip' }), getPendingUpdate: vi.fn() },
    })
    await expect(axis.restorePreloadedUpdate()).resolves.toBe(true)
    expect(state.state.state).toBe('downloaded')
    expect(state.flags.pendingRestored).toBe(true)
  })

  it('ipc 通道：有效更新产物 → downloaded 恢复；getPreloaded 拒绝 → false', async () => {
    const release = makeUpdateRelease('0.9.0')
    const state = createUpdateState()
    const axis = createRestoreAxis({
      state,
      ipc: { getPreloaded: vi.fn().mockResolvedValue({ release, filePath: '/tmp/x.zip' }), getPendingUpdate: vi.fn() },
    })
    await expect(axis.restorePreloadedUpdate()).resolves.toBe(true)
    expect(state.state.latestRelease).toEqual(release)
    expect(state.state.releaseNotesHtml).not.toBe('')

    const failState = createUpdateState()
    const failAxis = createRestoreAxis({
      state: failState,
      ipc: { getPreloaded: vi.fn().mockRejectedValue(new Error('ipc down')), getPendingUpdate: vi.fn() },
    })
    await expect(failAxis.restorePreloadedUpdate()).resolves.toBe(false)
  })

  it('ipc 通道：pending 恢复 available 提醒 / null no-op / 拒绝吞错', async () => {
    const release = makeUpdateRelease('0.9.0')
    const state = createUpdateState()
    const axis = createRestoreAxis({
      state,
      ipc: { getPreloaded: vi.fn(), getPendingUpdate: vi.fn().mockResolvedValue(release) },
    })
    await axis.restorePendingUpdate()
    expect(state.state.state).toBe('available')
    expect(state.state.latestRelease).toEqual(release)
    expect(state.flags.pendingRestored).toBe(true)

    const none = createUpdateState()
    const noneAxis = createRestoreAxis({ state: none, ipc: { getPreloaded: vi.fn(), getPendingUpdate: vi.fn().mockResolvedValue(null) } })
    await noneAxis.restorePendingUpdate()
    expect(none.flags.pendingRestored).toBe(false)

    const fail = createUpdateState()
    const failAxis = createRestoreAxis({ state: fail, ipc: { getPreloaded: vi.fn(), getPendingUpdate: vi.fn().mockRejectedValue(new Error('ipc down')) } })
    await expect(failAxis.restorePendingUpdate()).resolves.toBeUndefined()
    expect(fail.flags.pendingRestored).toBe(false)
  })
})
