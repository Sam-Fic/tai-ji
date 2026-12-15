/**
 * Renderer 堆可观测：事件边界采样（fix-renderer-crash-recovery F5）。
 *
 * 与 error-reporter.ts / resize-observer-probe.ts 同层（boot 装配）。采样**只挂事件边界**
 * ——session 切换完成 / session.history 加载完成 / 窗口重新聚焦，禁定时器禁轮询
 * （ADR-0190：周期性堆观测/看门狗族已全仓退役，这里是确定性事件驱动的取证采样）：
 * - 窗口重新聚焦：window 'focus' 事件；
 * - session 切换完成：session store activeId 边沿（switchSession 成功后才置位，见
 *   core use-session selectSession 步 3）；
 * - session.history 加载完成：chat store hydrated 集合边沿（hydrate/驱逐都是
 *   「新建 Set 整体替换」的不可变写，引用变化即边沿）。
 *
 * 每拍内容 = V8 堆水位（performance.memory，Chromium 专属、缺失省略）+ 状态画像
 * （活跃 session / session 数 / 内存中消息分区数（≈ LRU 占用）/ hydrate 数 / 各分区
 * 消息条目计数），经 diagnostics:heap-sample IPC 上报；main 侧落 mainLogger + 记入
 * per-webContents 最近一拍，render-process-gone 崩溃行 lastHeapSample 直接引用——
 * 回答「崩之前堆水位多少、分区涨到多少」。
 *
 * **禁止复用 RENDERER_LOG 通道**（错误取证通道，handler 头注释明令不混诊断）。
 * 本模块自身零抛错：任何环节（store 读 / memory API / IPC）失败静默降级，不得成为
 * 新崩溃源（对齐 error-reporter 降级契约）。
 */
import { watch } from 'vue'
import type { RendererHeapSample, RendererHeapSampleTrigger } from '@taiji/shared'
import { getLruMaxSessions } from '@taiji/core'
import { useChatStore } from '@/stores/chat'
import { usePanelStore } from '@/stores/panel'
import { useSessionStore } from '@/stores/session'
import { reportHeapSample } from '@/lib/ipc'

/** messageEntryCounts 的 session 条目上限（状态画像是取证概览不是全量清单，截断防日志行膨胀）。 */
export const RENDERER_HEAP_SAMPLE_COUNT_CAP = 16

/** 安装幂等标记（HMR 重复执行安装函数时不重复挂监听/watch）。 */
let installed = false

/**
 * 安装堆采样，返回卸载函数（测试用；生产 boot 单例不卸载）。main.ts 在 createApp +
 * pinia 安装后调用（store 读取需要 active pinia；未激活时 watch 分支静默放弃，
 * focus 采样仍在——focus 时 store 已就绪）。
 */
export function installHeapObserver(): () => void {
  if (installed) return () => {}
  installed = true
  // 窗口重新聚焦（事件驱动；切 app 回来是堆增长的典型观察点）
  const onFocus = (): void => sampleAtBoundary('window-focus')
  window.addEventListener('focus', onFocus)
  const unwatchers: Array<() => void> = []
  try {
    // session 切换完成：activeId 在 switchSession 成功后置位（core use-session 步 3）
    unwatchers.push(
      watch(
        () => useSessionStore().activeId,
        (id, prev) => {
          if (id && id !== prev) sampleAtBoundary('session-switch')
        },
      ),
    )
    // session.history 加载完成：hydrated 集合整体替换即边沿——含两个方向：hydrate 加载
    // 完成（内存应上升）与 LRU 驱逐（分区被摘除、内存应下降）。两方向共用 trigger 值
    // 'history-loaded'（共型语义：分区集变更边界）；取证读侧归因时按 hydratedCount 与
    // partitionCount 的变化方向判断，不在标签层区分（枚举双倍只为归因提示方向，
    // 不值得 shared 枚举扩展面）
    unwatchers.push(
      watch(
        () => useChatStore().hydrated,
        () => sampleAtBoundary('history-loaded'),
      ),
    )
  // eslint-disable-next-line taste/no-silent-catch -- 安装早于 pinia 激活的窗口期静默放弃（watch 缺席只少两类边界，不炸启动）
  } catch {
    // no-op
  }
  return () => {
    window.removeEventListener('focus', onFocus)
    for (const stop of unwatchers) stop()
    installed = false
  }
}

/** 在事件边界采一拍并上报（fire-and-forget；自身与 IPC 全链零抛错）。 */
function sampleAtBoundary(trigger: RendererHeapSampleTrigger): void {
  try {
    reportHeapSample(buildHeapSample(trigger))
  // eslint-disable-next-line taste/no-silent-catch -- 采样组装/上报失败静默降级（观测器不得成为新崩溃源，D2 同款降级契约）
  } catch {
    // no-op
  }
}

/**
 * 组装一拍采样（导出供测试直测组装契约）。字段全部可选省略——performance.memory
 * 缺失 / pinia 未激活时各自缺省（「不知道 ≠ 没打点」，与 crash journal 字段原则同源）。
 */
export function buildHeapSample(trigger: RendererHeapSampleTrigger): RendererHeapSample {
  return {
    at: new Date().toISOString(),
    trigger,
    ...readMemoryFields(),
    ...readStoreProfileFields(),
  }
}

/** performance.memory 窄化（禁 any：unknown + 运行时 guard；缺失/异常整段省略）。 */
type HeapMemoryFields = Pick<RendererHeapSample, 'usedJSHeapSize' | 'totalJSHeapSize' | 'jsHeapSizeLimit'>

function readMemoryFields(): HeapMemoryFields {
  try {
    const mem = (performance as Performance & { memory?: unknown }).memory
    if (!isMemorySnapshot(mem)) return {}
    return {
      usedJSHeapSize: mem.usedJSHeapSize,
      totalJSHeapSize: mem.totalJSHeapSize,
      jsHeapSizeLimit: mem.jsHeapSizeLimit,
    }
  } catch {
    return {}
  }
}

function isMemorySnapshot(v: unknown): v is {
  usedJSHeapSize: number
  totalJSHeapSize: number
  jsHeapSizeLimit: number
} {
  if (typeof v !== 'object' || v === null) return false
  const m = v as Record<string, unknown>
  return (
    typeof m.usedJSHeapSize === 'number' &&
    typeof m.totalJSHeapSize === 'number' &&
    typeof m.jsHeapSizeLimit === 'number'
  )
}

/** 状态画像字段集（pinia 未激活整段省略）。 */
type HeapProfileFields = Pick<
  RendererHeapSample,
  | 'activeSessionId'
  | 'sessionCount'
  | 'partitionCount'
  | 'hydratedCount'
  | 'lruMaxSessions'
  | 'messageEntryCounts'
  | 'mainPartitionCount'
  | 'virtualPartitionCount'
  | 'foldStateCount'
  | 'entryStateCount'
  | 'lruTrackedCount'
  | 'totalMessages'
>

// ── 细分计数（frontend-incremental F11/Stage 3）───────────────────────
// core chat getDiagnosticsCounts()（W2-G1 提供）返回的 6 字段契约；本模块只用运行时
// 收窄消费（方法可能缺席——旧测试 stub / 未升级 store 形态），不硬依赖。
type ChatDiagnosticsCounts = {
  mainPartitionCount: number
  virtualPartitionCount: number
  foldStateCount: number
  entryStateCount: number
  lruTrackedCount: number
  totalMessages: number
}

const DIAGNOSTICS_COUNT_KEYS = [
  'mainPartitionCount',
  'virtualPartitionCount',
  'foldStateCount',
  'entryStateCount',
  'lruTrackedCount',
  'totalMessages',
] as const satisfies readonly (keyof ChatDiagnosticsCounts)[]

type HeapDiagnosticsFields = Pick<RendererHeapSample, (typeof DIAGNOSTICS_COUNT_KEYS)[number]>

function isChatDiagnosticsCounts(v: unknown): v is ChatDiagnosticsCounts {
  if (typeof v !== 'object' || v === null) return false
  const c = v as Record<string, unknown>
  return DIAGNOSTICS_COUNT_KEYS.every((k) => typeof c[k] === 'number' && Number.isFinite(c[k]))
}

/**
 * 降级实算（getDiagnosticsCounts 读口缺席/形态不符/抛错时）：从 chat.messages
 * 实时算主/虚拟分区数与消息总数，foldState / entryState / lruTracked 三维度无
 * 本地事实源，省略（「不知道 ≠ 没打点」）。
 */
function readFallbackDiagnosticsFields(chat: ReturnType<typeof useChatStore>): HeapDiagnosticsFields {
  let mainPartitionCount = 0
  let virtualPartitionCount = 0
  let totalMessages = 0
  for (const sid of chat.messages.keys()) {
    if (sid.startsWith('subagent:') || sid.startsWith('agentcall:')) {
      virtualPartitionCount += 1
    } else {
      mainPartitionCount += 1
    }
    totalMessages += chat.getMessages(sid).length
  }
  return { mainPartitionCount, virtualPartitionCount, totalMessages }
}

function readChatDiagnosticsFields(chat: ReturnType<typeof useChatStore>): HeapDiagnosticsFields {
  try {
    const candidate = (chat as { getDiagnosticsCounts?: unknown }).getDiagnosticsCounts
    if (typeof candidate !== 'function') return readFallbackDiagnosticsFields(chat)
    const counts = (candidate as () => unknown).call(chat) as unknown
    if (!isChatDiagnosticsCounts(counts)) return readFallbackDiagnosticsFields(chat)
    return {
      mainPartitionCount: counts.mainPartitionCount,
      virtualPartitionCount: counts.virtualPartitionCount,
      foldStateCount: counts.foldStateCount,
      entryStateCount: counts.entryStateCount,
      lruTrackedCount: counts.lruTrackedCount,
      totalMessages: counts.totalMessages,
    }
  } catch {
    return readFallbackDiagnosticsFields(chat)
  }
}

function readStoreProfileFields(): HeapProfileFields {
  try {
    const panel = usePanelStore()
    const session = useSessionStore()
    const chat = useChatStore()
    const focused = panel.focusedSessionId
    const counts: Record<string, number> = {}
    // messages 是 Map<sessionId, ...>（pinia unwrap 后的浅响应分区表）；逐分区取条目数
    const partitionIds = [...chat.messages.keys()].slice(0, RENDERER_HEAP_SAMPLE_COUNT_CAP)
    for (const sid of partitionIds) {
      counts[sid] = chat.getMessages(sid).length
    }
    return {
      ...(focused ? { activeSessionId: focused } : {}),
      sessionCount: session.list.length,
      partitionCount: chat.messages.size,
      hydratedCount: chat.hydrated.size,
      lruMaxSessions: getLruMaxSessions(),
      messageEntryCounts: counts,
      ...readChatDiagnosticsFields(chat),
    }
  } catch {
    return {}
  }
}
