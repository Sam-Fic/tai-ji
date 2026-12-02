/**
 * Remote link store —— 远程互连状态 + 连接对话框开合（desktop-remote-connect M1）。
 *
 * 单例状态归 pinia（store 实例状态由 pinia 管理生命周期），组件（侧栏状态条 / 远程主机
 * 分组 / 连接对话框 / 设置页）共享同一份 status 快照与对话框开合态，避免模块级响应式
 * 缓存（data-source-governance R3 扫描目标形态）。
 *
 * status 是 main RuntimeLink 相位的只读投影（单一事实源在 main），本 store 只做「订阅
 * 安装 + 写入」；连接 / 断开等动作不在这里改相位——main 处理后经 rl:status-updated
 * 推回（拉为主、推补充：快照回执与推送同形，丢失的推送由下一次相位变化收敛）。
 *
 * 对话框开合态也归本 store：入口分布三处（侧栏空态 CTA / 状态条管理项 / 设置页连接与
 * 添加主机），对话框实例挂载在 AppShell 一处，经 store 派发开合与预填。
 *
 * 依赖方向：仅依赖 @/lib/ipc（renderer 唯一 IPC 适配点）；订阅经 ensureSubscribed 安装
 * （幂等），由消费方组件 onMounted 触发，应用生命周期内保持。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { RemoteHostView, RemoteLinkStatus, RuntimeHostInfo } from '@taiji/shared'
import { rlGetStatus, rlOnStatusUpdated } from '@/lib/ipc'

/** 对话框预填：主机存档直连（列表「连接」钮）或手动/粘贴预填（设置页添加主机） */
export interface RemoteLinkDialogPreset { // oe-exempt:20261201:framework:跨组件对话框装配契约（store→dialog 单一装配通道）
  /** 已保存主机：打开即按 recordId 直连（不走表单面板） */
  record?: RemoteHostView
  /** 手动预填（连接串解析结果）：表单面板带值进入，可改可保存 */
  parts?: { host: string; port: number; token: string }
  /** 是否展示「保存到主机列表」通道（设置页入口 = true，侧栏入口 = false） */
  savable?: boolean
}

export const useRemoteLinkStore = defineStore('remote-link', () => {
  /** main RuntimeLink 相位快照（订阅前 idle 初始态） */
  const status = ref<RemoteLinkStatus>({ phase: 'idle' })
  /** rl:status-updated 订阅是否已安装（幂等守卫；应用生命周期内不退订） */
  let subscribed = false

  /** 连接对话框开合态 */
  const dialogOpen = ref(false)
  /** 打开时的预填（null = 手动空表单） */
  const dialogPreset = ref<RemoteLinkDialogPreset | null>(null)

  /** 已连接（含断线重连等待态——重连是连接态的临时降级，状态条持续显形） */
  const isConnected = computed(() => status.value.phase === 'connected' || status.value.phase === 'reconnecting')

  /**
   * hostInfo 到达时刻（本机 ms epoch）。main 侧 hostInfo.uptime 冻结在握手时刻（缓存值
   * 随状态推送重复下发，不增长），消费方（状态条 uptime 行）用它做本端推算：
   * uptime + 到达后流逝秒数。null = 当前无 hostInfo。
   */
  const hostInfoReceivedAt = ref<number | null>(null)
  /** 上一次收到的 hostInfo 内容：内容变化 = 新握手（首连 / 重连重握手），才重置推算基准 */
  let lastHostInfo: RuntimeHostInfo | undefined

  /** hostInfo 逐字段比较（IPC 每次推送反序列化出新对象，引用比较恒 false；内容相同 = 同一次握手） */
  function isSameHostInfo(a: RuntimeHostInfo | undefined, b: RuntimeHostInfo): boolean {
    return a !== undefined
      && a.hostname === b.hostname
      && a.platform === b.platform
      && a.osVersion === b.osVersion
      && a.appVersion === b.appVersion
      && a.protocolVersion === b.protocolVersion
      && a.runtimeId === b.runtimeId
      && a.startedAt === b.startedAt
      && a.uptime === b.uptime
  }

  /** 状态快照统一落点：写 status + 维护 hostInfo 推算基准（与 status 同步更新，不同步即失准） */
  function applyStatus(s: RemoteLinkStatus): void {
    status.value = s
    const info = s.hostInfo
    if (info === undefined) {
      // 离开连接态（idle/failed）：推算基准一并清掉，不残留旧握手的时间戳
      lastHostInfo = undefined
      hostInfoReceivedAt.value = null
      return
    }
    if (!isSameHostInfo(lastHostInfo, info)) {
      lastHostInfo = info
      hostInfoReceivedAt.value = Date.now()
    }
  }

  /**
   * 安装 rl:* 订阅（幂等）：先拉取当前快照（时序竞争主动拉取——推送可能早于订阅安装，
   * 对齐「Runtime broadcast 时序竞争」规则），再订阅增量推送。多次调用只装一份。
   */
  function ensureSubscribed(): void {
    if (subscribed) return
    subscribed = true
    void rlGetStatus()
      .then((s) => { applyStatus(s) })
      .catch((e: unknown) => { console.warn('[remote-link] rlGetStatus failed:', e) })
    rlOnStatusUpdated((s) => { applyStatus(s) })
  }

  /** 打开连接对话框（预填缺省 = 空表单、无保存通道） */
  function openDialog(preset: RemoteLinkDialogPreset | null = null): void {
    dialogPreset.value = preset
    dialogOpen.value = true
  }

  /** 关闭连接对话框并清预填（下次打开不残留上次表单上下文） */
  function closeDialog(): void {
    dialogOpen.value = false
    dialogPreset.value = null
  }

  return { status, isConnected, hostInfoReceivedAt, dialogOpen, dialogPreset, ensureSubscribed, openDialog, closeDialog }
})
