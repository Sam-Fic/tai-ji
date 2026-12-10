/**
 * rl:* IPC handler（远程互连 RuntimeLink 面，desktop-remote-connect M1）。
 *
 * 通道族 SSOT = @taiji/shared ipc-channels 的 rl:* 常量（RL_GET_STATUS /
 * RL_STATUS_UPDATED 推送由 controller 广播，此处只注册 invoke 族）。本文件是纯
 * 装配层：输入校验（validators 纯函数）→ 委托 RemoteLinkController / RemoteHostStore，
 * 不持连接状态、零编排。
 *
 * 校验失败 throw（invoke rejection，对齐 bridge-handlers 的 remote-access 校验形态——
 * payload 畸形归 renderer 编程错误）；语义失败（连不上 / 重启被拒）走 controller 的
 * 结构化结果对象（{ok:false, failure/detail}），不 throw。
 *
 * deps.remoteLink 未注入时不注册任何通道（存量测试装配与 controller 缺席形态零影响；
 * prod main.ts 恒注入）。
 *
 * 依赖方向：remote-link-handlers → electron(ipcMain) + interfaces + remote-link(controller/validators)。
 */
import { ipcMain } from 'electron'
import {
  RL_GET_STATUS,
  RL_CONNECT,
  RL_DISCONNECT,
  RL_RESTART_RUNTIME,
  RL_DISCOVER,
  RL_HOSTS_LIST,
  RL_HOSTS_SAVE,
  RL_HOSTS_REMOVE,
} from '@taiji/shared'
import type { IpcHandlerDeps } from '../interfaces.js'
import { parseRlConnectInput, parseRlHostsSaveInput, parseRlHostsRemoveInput } from '../remote-link/validators.js'

/**
 * 注册 rl:* invoke handler（controller 未注入时零注册）。
 *
 * @param deps 注入的依赖（remoteLink 由 main.ts 构造后提供）
 */
export function registerRemoteLinkHandlers(deps: IpcHandlerDeps): void {
  const controller = deps.remoteLink
  if (!controller) return

  ipcMain.handle(RL_GET_STATUS, () => controller.getStatus())

  ipcMain.handle(RL_CONNECT, (_event, payload: unknown) => {
    const input = parseRlConnectInput(payload)
    if (input === null) {
      throw new Error('rl:connect: payload must be { recordId } or { host, port, token, name?, save? } with valid field shapes')
    }
    return controller.connect(input)
  })

  ipcMain.handle(RL_DISCONNECT, () => controller.disconnect())

  ipcMain.handle(RL_RESTART_RUNTIME, () => controller.restartRuntime())

  // 局域网扫描（desktop-remote-connect M2 B 期）：编排委托 controller.discover
  //（单扫描在途拒绝 + 渐进推送 + 终态快照）；扫描本体在 lan-discovery 纯函数模块
  ipcMain.handle(RL_DISCOVER, () => controller.discover())

  // hosts 存档面：list 恒返回 RemoteHostView[]（token 不离开 main 进程）+ connected
  // 装饰（当前远程会话所连记录，connectedRecordId 为 null 时全行 false）；save/remove
  // 走 store（save 的编辑态 id 不存在 throw → invoke rejection 显形）
  ipcMain.handle(RL_HOSTS_LIST, () =>
    controller.hosts.listViews().map((view) => ({ ...view, connected: view.id === controller.connectedRecordId() })),
  )

  ipcMain.handle(RL_HOSTS_SAVE, (_event, payload: unknown) => {
    const input = parseRlHostsSaveInput(payload)
    if (input === null) {
      throw new Error('rl:hosts:save: payload must be { id?, name, host, port, token? } with valid field shapes (token = 64-hex)')
    }
    return controller.hosts.save(input)
  })

  ipcMain.handle(RL_HOSTS_REMOVE, (_event, payload: unknown) => {
    const input = parseRlHostsRemoveInput(payload)
    if (input === null) {
      throw new Error('rl:hosts:remove: payload must be { id: string }')
    }
    controller.hosts.remove(input.id)
  })
}
