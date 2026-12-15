// MobilePlatformAdapter —— PlatformPort 三端口 mobile 实装（remote-use D10 真实化）。
//
// 实现 core P0 已导出的 PlatformPort 接口（kind/storage/webSocket 三字段），kind='mobile'。
// 对接 core/src/platform/port.ts 的 providePlatform/getPlatform 注入点。
// 另含页面事件恢复端口实装（createPageEventsPort，F 连接失败恢复）：bfcache 恢复 /
// 网络恢复两个事件驱动重连入口的 DOM 事实源 + navigator.onLine 同步事实查询（离线
// 守卫输入）——core 零 window / navigator 直读（headless 约束），经 bootstrap 的
// ConnectionPorts.pageEvents 注入消费。
//
// 实现 core P0 已导出的 PlatformPort 接口（kind/storage/webSocket 三字段），kind='mobile'。
// 对接 core/src/platform/port.ts 的 providePlatform/getPlatform 注入点。
//
// real 实装（替换 pre-P0 stub）：
//   - storage：localStorage 桥接（KVStorage 异步签名按契约保持——localStorage 为同步 API，
//     以 Promise 包装；持久化支撑 D4「remote token 验身后落盘」= G3 免重扫的物理载体）
//   - webSocket：原生 WebSocket 包装为 WebSocketLike（core ws-client 经 platform 端口建连，
//     A8。原生实例的回调字段签名带事件对象（onmessage 收 MessageEvent 等），与 WebSocketLike
//     的无参 / 纯 data 形态不结构兼容，故经适配壳中转：ws-client 的回调赋值落在壳字段，
//     由壳转接到原生实例——两侧签名差异在此单点吸收）
//
// ipc 不在 PlatformPort（mobile 无 electron 主进程，桌面独占能力；electronAPI 实际
// 访问点在 renderer 壳 lib/ipc.ts）。
//
// 设计依据：renderer-package-topology.md §9（移动壳拓扑与平台端口契约）、远程访问连接派生 D4（profile 三分支）/移动壳真实化 D10（adapter 真实化）。

import type { KVStorage, PlatformPort, WebSocketCloseInfo, WebSocketFactory, WebSocketLike } from '@taiji/core'

// LocalStorageKV —— KVStorage 的 localStorage 桥接实现。
// KVStorage 契约为异步签名（Promise 返回），localStorage 为同步 API——按契约包 Promise。
// get 不存在 key 返回 null（localStorage.getItem 天然语义，非抛错）；读失败同样降级返回
// null（等价无凭据）：「阻止所有 Cookie」等受限环境访问 localStorage 属性即抛 SecurityError，
// 直抛会沿 resolve → bootstrap 炸成全屏「应用启动失败」页，而正确去向是 token 输入视图
// （null → resolveCredential 三分支 need-input，connection-profile D4）。
// set/remove 写失败降级（console.warn、不 reject）：Safari 隐私模式等环境 setItem 抛
// QuotaExceededError，直抛会沿调用链炸 token 落盘处置（handleAuthSuccess 经 connection-view
// void 调用 = unhandled rejection）。降级后的凭据语义：本次会话内存可用（连接凭据已在
// use-connection 模块态持有，WS 重连复用不回读 storage），刷新后落 token 输入视图
// （storage 缺失 → resolve 三分支 need-input → runtime 拒绝 → token 输入视图，connection-profile D4）。
class LocalStorageKV implements KVStorage {
  async get(key: string): Promise<string | null> {
    try {
      return localStorage.getItem(key)
    } catch (e) {
      // 读降级（与 set/remove 同一面，语义见类注释）：失败等价无凭据，不向上传播。
      console.warn(`[mobile-platform] localStorage.getItem failed (key=${key}), treated as absent:`, e)
      return null
    }
  }

  async set(key: string, value: string): Promise<void> {
    try {
      localStorage.setItem(key, value)
    } catch (e) {
      // 降级策略（best-effort 持久化）：写失败不向上传播——Safari 隐私模式 setItem 抛
      // QuotaExceededError，直抛会沿调用链炸 token 落盘处置（降级后凭据语义见类注释）。
      console.warn(`[mobile-platform] localStorage.setItem failed (key=${key}), persist skipped:`, e)
    }
  }

  async remove(key: string): Promise<void> {
    try {
      localStorage.removeItem(key)
    } catch (e) {
      // 降级策略（best-effort 持久化）：清除失败不向上传播（与 set 同一面；残留键下次
      // 验身失败路径会重试清除），warn 留排障依据。
      console.warn(`[mobile-platform] localStorage.removeItem failed (key=${key}):`, e)
    }
  }
}

// NativeWebSocketAdapter —— 原生 WebSocket 的 WebSocketLike 适配壳。
// 回调经自有字段中转（壳侧无参 / 纯 data 形态 → 原生实例的事件对象形态）；readyState 直读
// 原生实例（WHATWG 数字常量，core WS_READY_STATE 对齐）。
class NativeWebSocketAdapter implements WebSocketLike {
  onopen: (() => void) | null = null
  onclose: ((event?: WebSocketCloseInfo) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((err: unknown) => void) | null = null

  private readonly native: WebSocket

  constructor(url: string) {
    this.native = new WebSocket(url)
    this.native.onopen = () => this.onopen?.()
    // D8：关闭信息派生视图透传（code/reason/wasClean）——ws-client onclose 读 close 1001
    // 区分「服务重启中」与网络断；P6 探针证实浏览器 CloseEvent 可读该码
    this.native.onclose = (ev: CloseEvent) => this.onclose?.({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean })
    this.native.onmessage = (ev: MessageEvent) => this.onmessage?.({ data: ev.data })
    this.native.onerror = (ev: Event) => this.onerror?.(ev)
  }

  get readyState(): number {
    return this.native.readyState
  }

  send(data: string): void {
    this.native.send(data)
  }

  close(): void {
    this.native.close()
  }
}

// MobileWebSocketFactory —— WebSocketFactory 的原生实装（浏览器全局 WebSocket）。
class MobileWebSocketFactory implements WebSocketFactory {
  create(url: string): WebSocketLike {
    return new NativeWebSocketAdapter(url)
  }
}

// createMobilePlatformAdapter —— 构造 mobile 壳的 PlatformPort 实例。
// bootstrap 时调 providePlatform(createMobilePlatformAdapter()) 注入 core。
export function createMobilePlatformAdapter(): PlatformPort {
  return {
    kind: 'mobile',
    storage: new LocalStorageKV(),
    webSocket: new MobileWebSocketFactory(),
  }
}

// PageEventsPort —— 页面事件恢复端口（F 连接失败恢复；结构兼容 core ConnectionPorts['pageEvents']）。
// 三个事实源的 DOM 实装单点：
// - isOnline：navigator.onLine 同步事实查询（离线守卫输入；false = 不发起注定失败的重连）
// - onPersistedPageShow：window 'pageshow' 监听，persisted=true（bfcache 恢复）才回调——
//   persisted 过滤在壳层完成，core 不感知 PageTransitionEvent 类型
// - onOnline：window 'online' 监听（网络恢复事件）原样透传
export interface PageEventsPort {
  isOnline(): boolean
  onPersistedPageShow(handler: () => void): () => void
  onOnline(handler: () => void): () => void
}

export function createPageEventsPort(): PageEventsPort {
  return {
    isOnline: () => navigator.onLine,
    onPersistedPageShow(handler: () => void): () => void {
      const listener = (event: PageTransitionEvent): void => {
        if (event.persisted) handler()
      }
      window.addEventListener('pageshow', listener)
      return () => window.removeEventListener('pageshow', listener)
    },
    onOnline(handler: () => void): () => void {
      window.addEventListener('online', handler)
      return () => window.removeEventListener('online', handler)
    },
  }
}
