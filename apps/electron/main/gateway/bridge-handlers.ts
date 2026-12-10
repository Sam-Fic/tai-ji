/**
 * 桥接 IPC handler（纯转发，无副作用）。
 *
 * 对应 spec §4.2 M4「桥接 handler」：getRuntimeTargetSnapshot /
 * getRuntimeStartError / restartRuntime / getWindows / focusWindow / createWindow。
 * 只读 Main 内部状态或委托给 windowManager/runtime，无 OS 副作用。
 * remote-access 域（get-remote-access-info / rotate-remote-access-token /
 * set-remote-access-enabled）是本文件的受控例外：写配置文件；开关联动（M2 A2 免重启）
 * 经回环控制连接向 runtime 发换绑帧等 ack（sendRuntimeRemoteAccessFrame），有输入校验
 *（isValidRemoteAccessEnabled）——写侧委托 remote-access store，帧链路委托
 * remote-link/loopback-control，本文件不持配置状态、零监听拓扑编排；ack 失败/不可达时
 * 回写关态并上抛（面板跟事实走，R3/R4）。
 *
 * [HISTORICAL] 不变量：
 * - 桥接 handler 不做输入校验（只读/委托，无安全风险；remote-access 域除外，见上）
 * - createWindow 触发 broadcastWindowList（通知所有 renderer 窗口列表变化）
 * - windowManager.setOnWindowListChanged 注册 broadcastWindowList 回调
 *
 * 依赖方向：bridge-handlers → electron(ipcMain) + interfaces + remote-access(store/lan)
 * + remote-link(loopback-control)
 */
import { ipcMain, BrowserWindow } from 'electron'
import { statSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { sep } from 'node:path'
import { getDataDir } from '@taiji/shared/paths'
import {
  GET_RUNTIME_TARGET_SNAPSHOT,
  GET_RUNTIME_START_ERROR,
  RUNTIME_RESTART,
  GET_DATA_DIR,
  GET_REMOTE_ACCESS_INFO,
  ROTATE_REMOTE_ACCESS_TOKEN,
  SET_REMOTE_ACCESS_ENABLED,
  CREATE_WINDOW,
  GET_WINDOWS,
  FOCUS_WINDOW,
  WINDOW_LIST_UPDATED,
} from '@taiji/shared'
import type { RemoteAccessConfig, RemoteAccessInfo } from '@taiji/shared'
import type { IpcHandlerDeps } from '../interfaces.js'
import { enumerateLanAddresses } from '../remote-access/lan-addresses.js'
import { resolveMobileDistEnv, resolveMobileDistPath } from '../remote-access/mobile-dist.js'
import { readRemoteAccessConfig, rotateRemoteAccessToken, setRemoteAccessEnabled } from '../remote-access/store.js'
import { sendRuntimeRemoteAccessFrame } from '../remote-link/loopback-control.js'
import { isValidRemoteAccessEnabled } from './input-validators.js'

/**
 * 注册桥接 IPC handler（runtime 连接目标 / 窗口管理系列）。
 *
 * @param deps 注入的依赖（runtime/windowManager/createWindow）
 */
export function registerBridgeHandlers(deps: IpcHandlerDeps): void {
  // ── runtime 连接目标（只读 supervisor 状态）───────────────────
  // connection-datasync-ssot §6.1：连接目标快照单一权威读口——{seq, runtimeId, port, token}
  // 并置只读 supervisor 状态；未启动返回 null（renderer 连接控制器进等待态）。
  // remote 活跃期（desktop-remote-connect M1）经 remoteLink.decorateSnapshot 装饰：
  // port=本地代理端口 + mode/hostInfo/linkStatus 三字段；local 态（含未注入）原样返回
  // 同一引用——现有 supervisor 快照链路行为零变化。
  ipcMain.handle(GET_RUNTIME_TARGET_SNAPSHOT, () => deps.remoteLink?.decorateSnapshot(deps.runtime.targetSnapshot) ?? deps.runtime.targetSnapshot)
  // RD-3#2：启动失败真因拉取（同款只读 supervisor 状态）。
  // runtime-error 推送可能早于 renderer 订阅安装（boot 竞态，webContents.send 静默丢失）
  // ——renderer 连接编排 init 时主动拉取，徒劳自动重试短路 + 连接屏显示真实原因。
  ipcMain.handle(GET_RUNTIME_START_ERROR, () => deps.runtime.startError)

  // ── 数据目录（只读，Settings 强制目录展示动态化用）─────────────────
  // 返回 ~ 缩写的展示路径（home 前缀 → ~），dev 下为 ~/.taiji-dev，prod 为 ~/.taiji。
  // 修复 SettingsResourcePage forcedDirs 硬编码 '~/.taiji/skills' 在 dev 下误导的问题。
  ipcMain.handle(GET_DATA_DIR, () => {
    const dir = getDataDir()
    const home = homedir()
    // 路径分隔符边界：home 自身（/Users/alice）满足 startsWith，但 /Users/alice2 不是其子路径，
    // 必须要求 home + sep 前缀才缩写，避免把同前缀兄弟目录误缩成 ~/lice2（M7-06）。
    return dir.startsWith(home + sep) ? '~' + dir.slice(home.length) : dir
  })

  // ── runtime 手动重启（runtime 意外退出进 failed 态后，用户从状态条点重试触发）──
  // 委托 supervisor.restartRuntime：start + 广播端口/失败
  ipcMain.handle(RUNTIME_RESTART, async () => {
    await deps.runtime.restartRuntime()
  })

  // ── remote-access 连接信息（配置 + LAN 候选 + 轮换 + 开关切换）────────
  // remote-access D2/D6/D9：main 是 remote-access.json 唯一写方；连接 URL 候选 =
  // LAN IPv4 枚举 × 当前 runtime 端口（runtime 未启动 → 空列表，面板不产死链接）。
  ipcMain.handle(GET_REMOTE_ACCESS_INFO, () => buildRemoteAccessInfo(deps))

  // 轮换 token：重写文件即生效（runtime 每次握手热读，不触发重启），返回新配置。
  // 复用轮换返回值构建 payload（同步写读之间无其他写方，读回恒等于写入值，免一次文件读）。
  ipcMain.handle(ROTATE_REMOTE_ACCESS_TOKEN, () => {
    return buildRemoteAccessInfo(deps, rotateRemoteAccessToken())
  })

  // 开关切换（desktop-remote-connect M2 A2 免重启）：先落盘（开关权威态 = remote-access.json）；
  // 开关状态实际变化且 runtime 在跑（目标快照在场）时经回环控制连接发换绑帧等 ack——
  // 监听地址切换在 runtime 进程内完成（close→listen，存量连接存活），本层零重启编排。
  // ack ok:false / 帧不可达：文件回写关态并上抛（面板跟事实走，R3/R4）；runtime 未跑
  // 只落盘，下次启动自然生效。E27：返回直接复用 RemoteAccessInfo（restarted 信封已删）。
  ipcMain.handle(SET_REMOTE_ACCESS_ENABLED, async (_event, enabled: unknown) => {
    if (!isValidRemoteAccessEnabled(enabled)) {
      throw new Error('set-remote-access-enabled: enabled must be a boolean')
    }
    const before = readRemoteAccessConfig().enabled
    setRemoteAccessEnabled(enabled)
    const snapshot = deps.runtime.targetSnapshot
    if (enabled !== before && snapshot !== null) {
      try {
        const ack = await sendRuntimeRemoteAccessFrame(snapshot.port, snapshot.token, enabled)
        if (!ack.ok) {
          throw new Error(ack.detail ?? `本机 runtime 换绑失败（目标绑定 ${ack.bound === 'lan' ? '0.0.0.0' : '127.0.0.1'}）`)
        }
      } catch (error) {
        // ack ok:false / 帧不可达（R3/R4）：文件回写关态——面板展示的开关态跟随文件事实，
        // 不保留「实际未生效」的开启态；错误上抛 renderer 显形（错误可操作文案由链路层给出）。
        // 回滚写包内层 try-catch（C5-4）：回滚自身失败（如 dataDir 只读）不吞原始帧错误——
        // 回滚失败只追加响亮日志（可归因：磁盘错误是第二故障，不该覆盖换绑失败原因），
        // 原始错误照常上抛。
        try {
          setRemoteAccessEnabled(false)
        } catch (rollbackError) {
          const rollbackDetail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          console.error(
            `[remote-access] 开关失败后的关态回写也失败（${rollbackDetail}）— 文件仍可能停留在非关态，以 runtime 实际监听态为准。` +
              '恢复：检查数据目录写权限后重试开关切换',
          )
        }
        throw error instanceof Error ? error : new Error(String(error))
      }
    }
    return buildRemoteAccessInfo(deps)
  })

  // ── 窗口管理 ─────────────────────────────────────────────────────
  ipcMain.handle(CREATE_WINDOW, async (_event, options?: { sessionId?: string }) => {
    const windowId = deps.windowManager.generateId()
    const win = await deps.createWindow({ windowId, sessionId: options?.sessionId })
    deps.windowManager.register(windowId, win)
    // 通知所有已存在窗口：窗口列表变化
    broadcastWindowList()
    return { windowId }
  })

  ipcMain.handle(GET_WINDOWS, () => {
    return deps.windowManager.getAll()
  })

  ipcMain.handle(FOCUS_WINDOW, (_event, windowId: string) => {
    deps.windowManager.focus(windowId)
  })

  // 窗口列表变化回调：create/close 时触发广播
  deps.windowManager.setOnWindowListChanged(() => {
    broadcastWindowList()
  })
}

/**
 * 广播窗口列表变化到所有 renderer 进程。
 * 在 createWindow / window close 时触发。
 */
export function broadcastWindowList(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(WINDOW_LIST_UPDATED)
    }
  }
}

// ── remote-access 连接信息（helper，模式对齐 broadcastWindowList：实时取窗口，不存引用）──

/**
 * 移动壳 dist 产物就绪探测（面板读取时刻的点测）。
 *
 * [时间点] 本探测发生在面板读取时刻，与 runtime 启动期的 E5 探测
 * （resolveMobileStaticRoot）存在窗口差——两次探测之间 dist 可能被构建/删除，
 * 本结论是可接受的近似（E5 显形的目标是「用户有提示」，静态资源挂载的权威判据
 * 仍在 runtime 启动期探测）。
 */
function isMobileDistReady(): boolean {
  // 三元组经 resolveMobileDistEnv 单点工厂（与 spawnRuntimeProcess 拼参同源，
  // 防面板点测与 spawn 实参对同一 dist 判定漂移）
  try {
    return statSync(resolveMobileDistPath(resolveMobileDistEnv())).isDirectory()
  } catch {
    return false
  }
}

/** 当前配置 + LAN 候选（端口来自 supervisor 的既有端口发现，未启动为 null → 空列表）。 */
function buildRemoteAccessInfo(deps: IpcHandlerDeps, config: RemoteAccessConfig = readRemoteAccessConfig()): RemoteAccessInfo {
  return {
    enabled: config.enabled,
    token: config.token,
    createdAt: config.createdAt,
    urls: enumerateLanAddresses(networkInterfaces(), deps.runtime.port),
    mobileDistReady: isMobileDistReady(),
  }
}
