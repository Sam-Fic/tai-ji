/**
 * useRemoteLink —— 远程互连（rl:* 族）renderer 消费面（desktop-remote-connect M1）。
 *
 * 职责：状态订阅装配（store.ensureSubscribed）+ rl 连接 / 断开 / 远端重启 / 主机 CRUD /
 * 局域网扫描（discover）的调用封装。单例状态本体在 remote-link store（pinia），本 composable 是动作编排薄层；
 * 组件按需取用，不要直调 lib/ipc 的 rl* 函数（订阅装配与调用点收敛一条线）。
 *
 * 连接错误回执的语义：rlConnect 返回 { ok:false, failure } 是连接期的分类失败（超时 /
 * 鉴权被拒 / 版本不兼容等闭集），不是通道异常——调用方（连接对话框）按 failure.kind
 * 出恢复文案，不进 toast 通道；通道 reject（无 IPC 等）由调用方 catch 显形。
 */
import { storeToRefs } from 'pinia'
import type { RemoteDiscoverResult, RemoteHostView } from '@taiji/shared'
import type { RemoteHostSavePayload, RemoteLinkConnectPayload, RemoteLinkConnectResult } from '@/lib/ipc'
import {
  rlConnect,
  rlDisconnect,
  rlHostsList,
  rlHostsRemove,
  rlHostsSave,
  rlRestartRuntime,
} from '@/lib/ipc'
import { useRemoteLinkStore, type RemoteLinkDialogPreset } from '@/stores/remote-link'

export function useRemoteLink() {
  const store = useRemoteLinkStore()
  // storeToRefs 保响应式：解构消费方（组件模板 / computed）拿到的是 ref 而非值快照
  const { status, isConnected, hostInfoReceivedAt, dialogOpen, dialogPreset, discovery } = storeToRefs(store)

  /** 状态订阅装配（幂等；消费组件 onMounted 调用一次即可） */
  function ensureSubscribed(): void {
    store.ensureSubscribed()
  }

  /** 发起连接（表单直连 / 存档 subagentId 直连，payload 透传 main） */
  function connect(payload: RemoteLinkConnectPayload): Promise<RemoteLinkConnectResult> {
    return rlConnect(payload)
  }

  /** 断开当前连接（远程会话随之从侧栏移除，主机存档保留） */
  function disconnect(): Promise<void> {
    return rlDisconnect()
  }

  /**
   * 发起局域网扫描（用户触发一次性；desktop-remote-connect M2 B 期）：返回 invoke
   * 终态（in-flight 拒绝含内）；通道异常上抛由调用方显形。
   */
  function discover(): Promise<RemoteDiscoverResult> {
    return store.discover()
  }

  /** 请求远端 runtime 受控重启（远端换实例后经 hostInfo.runtimeId 变化感知） */
  function restartRuntime(): Promise<{ ok: true } | { ok: false; detail: string }> {
    return rlRestartRuntime()
  }

  /** 已保存主机清单（RemoteHostView，无 token） */
  function listHosts(): Promise<RemoteHostView[]> {
    return rlHostsList()
  }

  /** 保存主机记录（新建 / 编辑，id 定位） */
  function saveHost(payload: RemoteHostSavePayload): Promise<RemoteHostView> {
    return rlHostsSave(payload)
  }

  /** 移除主机记录（存档与凭据一并清除） */
  function removeHost(id: string): Promise<void> {
    return rlHostsRemove({ id })
  }

  /** 打开连接对话框（侧栏 CTA / 状态条 / 设置页三入口统一走此派发） */
  function openConnectDialog(preset?: RemoteLinkDialogPreset): void {
    store.openDialog(preset ?? null)
  }

  /** 关闭连接对话框 */
  function closeConnectDialog(): void {
    store.closeDialog()
  }

  return {
    status,
    isConnected,
    hostInfoReceivedAt,
    dialogOpen,
    dialogPreset,
    discovery,
    ensureSubscribed,
    connect,
    disconnect,
    discover,
    restartRuntime,
    listHosts,
    saveHost,
    removeHost,
    openConnectDialog,
    closeConnectDialog,
  }
}
