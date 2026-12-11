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
 * remote-link/loopback-control，本文件不持配置状态、零监听拓扑编排。ack 结果按四支处置
 *（(a) 成功落地；(b) in-flight / (c) reverted-to 恢复点击前开关值；(d) 其余未知/不可达
 * 回查 /health 绑定面，仍不可知按最严态（关）落盘并显式标注不可知，面板跟事实走，
 * R3/R4/C2-F2）。
 *
 * [HISTORICAL] 不变量：
 * - 桥接 handler 不做输入校验（只读/委托，无安全风险；remote-access 域除外，见上）
 * - createWindow 触发 broadcastWindowList（通知所有 renderer 窗口列表变化）
 * - windowManager.setOnWindowListChanged 注册 broadcastWindowList 回调
 *
 * 依赖方向：bridge-handlers → electron(ipcMain) + node:fs/os/path + interfaces
 * + remote-access(store / lan-addresses / mobile-dist) + remote-link(loopback-control /
 * server-binding)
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
  REMOTE_ACCESS_DETAIL_IN_FLIGHT,
  REMOTE_ACCESS_DETAIL_REVERTED_TO,
} from '@taiji/shared'
import type { RemoteAccessConfig, RemoteAccessInfo, RuntimeTargetSnapshot } from '@taiji/shared'
import type { IpcHandlerDeps } from '../interfaces.js'
import { enumerateLanAddresses } from '../remote-access/lan-addresses.js'
import { resolveMobileDistEnv, resolveMobileDistPath } from '../remote-access/mobile-dist.js'
import { readRemoteAccessConfig, rotateRemoteAccessToken, setRemoteAccessEnabled } from '../remote-access/store.js'
import { sendRuntimeRemoteAccessFrame } from '../remote-link/loopback-control.js'
import { readServerLanBound } from '../remote-link/server-binding.js'
import { isValidRemoteAccessEnabled } from './input-validators.js'

/**
 * 失败回滚：只把开关值恢复成点击前值，不动 token（NF-03）。
 *
 * 为什么不用整份快照写回：点击前快照里的 token 是点击瞬间读到的旧值，而 ack 等待窗内
 * 用户可能在设置页做了轮换——整份写回会把刚轮换的新 token 覆盖成旧值，让刚失效的凭据
 * 复活、安全操作被静默回滚。setRemoteAccessEnabled 读当前文件、只改 enabled，token 沿用
 * 既有值（唯一例外：存量 token 不合 64-hex 判据时 store 顺带重新生成——回滚路径上等于
 * 一次隐式轮换，见 store 的 token 合法性兜底），回滚面被收窄到「本来就要恢复的那个字段」。
 *
 * 回滚自身失败不吞原始错误（C5-4）：只追加响亮日志（含恢复动作），调用方照常上抛
 * 原始 failureDetail——回滚是附带修复，不是错误路径的替代品。
 *
 * @param enabled 点击前的开关值（beforeConfig.enabled）
 */
function restoreEnabledOnly(enabled: boolean): void {
  try {
    setRemoteAccessEnabled(enabled)
  } catch (rollbackError) {
    const rollbackDetail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
    console.error(
      `[remote-access] 开关失败后的状态回滚也失败（${rollbackDetail}）— 文件仍可能停留在与 runtime 实际监听态不一致的值（回滚目标：开关=${enabled}）。` +
        '恢复：检查数据目录写权限后重试开关切换',
    )
  }
}

/** 换绑帧需求判定（desktop-remote-connect M2 A2）：无 runtime 快照（未在跑）恒不发帧；
 *  差异点击恒发帧；同向点击走 DR-9 对齐（本函数内 readServerLanBound 分支）。返回值 = 非空快照
 *  （需要发帧，后续帧链路用）或 null（无需发帧）。 */
async function resolveFrameTarget(
  snapshot: RuntimeTargetSnapshot | null,
  enabled: boolean,
  beforeEnabled: boolean,
): Promise<RuntimeTargetSnapshot | null> {
  if (snapshot === null) return null
  if (enabled !== beforeEnabled) return snapshot
  const lanBound = await readServerLanBound(snapshot.port)
  // DR-9 同向对齐：文件值已等于点击值，正常是幂等 no-op（无谓换绑会让监听瞬断）。
  // 但上一次 ack 超时可能留下「文件=关、server 实际 LAN 开」——此时同向点击是用户
  // 唯一能重新对齐的操作，被守卫直接吞掉就永远对不齐。故先问 server 事实：
  // 与文件不一致才发帧；一致则不发帧。
  // 不可知（null）不是「一致」的证据：既不静默返回文件值（那会把「不知道」冒充成
  // 「已对齐」，残留漂移永远暴露不了），也不发帧（换绑失败路径会把未知错记成关态）
  // ——显式失败，让用户稍后重试。
  if (lanBound === null) {
    throw new Error('runtime 监听态不可知（/health 不可读），未发换绑帧，请稍后重试')
  }
  return lanBound !== enabled ? snapshot : null
}

/** 发换绑帧并归类失败 detail（成功 = null）：ack 拒绝取 detail（缺省按 bound 描述）；帧不可达
 *  （R3 runtime 不可达形态）取异常消息——server 侧可能未受理本帧，也可能已受理而 ack
 *  丢失，结果未知，交给 disposeFrameFailure 的 (d) 分支回查 /health 事实后再落盘。 */
async function sendBindFrameOrFailure(snapshot: RuntimeTargetSnapshot, enabled: boolean): Promise<string | null> {
  try {
    const ack = await sendRuntimeRemoteAccessFrame(snapshot.port, snapshot.token, enabled)
    if (!ack.ok) {
      return ack.detail ?? `本机 runtime 换绑失败（目标绑定 ${ack.bound === 'lan' ? '0.0.0.0' : '127.0.0.1'}）`
    }
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** 失败回写分派（DR-1/DR-2，四支 = (a) 成功直通 + 三类失败回写；本函数承载失败三支，
 *  恒以 throw 收终）：
 *  (b) in-flight 并发冲突 → 恢复点击前值，上抛「操作冲突请重试」（DR-1）；
 *  (c) reverted-to 已回滚 → 恢复点击前值（= 实际态），原样上抛 detail（DR-2）；
 *  (d) 其余失败 → 回查 /health 事实落盘（throwAfterHealthReconcile）。
 *  (b)(c) 只回复开关值，不碰 token（NF-03，经 restoreEnabledOnly）。 */
async function disposeFrameFailure(
  snapshot: RuntimeTargetSnapshot,
  beforeEnabled: boolean,
  failureDetail: string,
): Promise<never> {
  if (failureDetail.includes(REMOTE_ACCESS_DETAIL_IN_FLIGHT)) {
    // (b) 并发冲突：先到帧正在换绑，本帧未受理且未改变 server 事实——恢复点击前
    // 值（面板跟事实走），错误可重试（DR-1）。
    restoreEnabledOnly(beforeEnabled)
    throw new Error(`操作冲突，请重试：另一处开关操作正在进行（${failureDetail}）`)
  }
  if (failureDetail.includes(REMOTE_ACCESS_DETAIL_REVERTED_TO)) {
    // (c) server 已回滚到原绑定面：点击前文件值即实际态，恢复它（DR-2），
    // 原始失败 detail 照常上抛显形。
    restoreEnabledOnly(beforeEnabled)
    throw new Error(failureDetail)
  }
  // (d) fatal / 帧不可达：ack 缺席不等于换绑失败——server 可能已经完成换绑、ack
  // 在回程丢失，结果未知。未知不直接写关（那会在 server 实际已开时制造「文件=关、
  // server 实际 LAN 开」的漂移，正是本设计非功能表要防的形态）：回查 /health，
  // 开态才自报 app:'taiji'，能确证开启/关态就按事实落盘；仍不可知按最严态（关）
  // 落盘并在错误消息显式标注不可知（ADR-0122 ⑨「未知显式标注」）。
  return throwAfterHealthReconcile(snapshot.port, failureDetail)
}

/** (d) 分支收终：回查 /health，能确证开启/关态就按事实落盘；仍不可知按最严态（关）
 *  落盘并在错误消息显式标注不可知（ADR-0122 ⑨「未知显式标注」）。恒 throw。 */
async function throwAfterHealthReconcile(port: number, failureDetail: string): Promise<never> {
  const lanBound = await readServerLanBound(port)
  // 回滚写包内层 try-catch（C5-4）：回滚自身失败不吞原始错误，只追加响亮日志。
  let configWriteFailed = false
  try {
    // lanBound === null（/health 也不可读）时写入 false = 最严态落盘（刻意语义）：
    // 文件形态无未知位，「不可知」与「确认关」的事后区分只经错误消息的显式标注
    // （下方 lanBound === null 分支），与 ADR-0122「未知显式标注」一致。
    setRemoteAccessEnabled(lanBound === true)
  } catch (rollbackError) {
    configWriteFailed = true
    const rollbackDetail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
    console.error(
      `[remote-access] 开关失败后的状态回写也失败（${rollbackDetail}）— 文件仍可能停留在与 runtime 实际监听态不一致的值。` +
        '恢复：检查数据目录写权限后重试开关切换',
    )
  }
  // 写失败时不能声称“已同步”：消息显式标注文件与事实可能不一致，避免向用户报假事实
  const writeNote = configWriteFailed ? '（开关文件回写失败，以 runtime 实际监听态为准）' : ''
  if (lanBound === true) {
    // server 确实已在 LAN 开态：文件跟事实走（写开启），错误只陈述「换绑结果未知」
    throw new Error(`换绑结果未知，已按 runtime 实际状态同步为开启${writeNote}：${failureDetail}`)
  }
  if (lanBound === false) {
    // server 明确处于关态：fail-closed 落盘语义正确
    throw new Error(`已确认 runtime 处于关态${writeNote}：${failureDetail}`)
  }
  // runtime 监听态不可知（回环 /health 也读不到）：最严态落盘（fail-closed 保留），
  // 但不得把超时说成「runtime 不可达」这个事实——不知道就是不知道，错误里显式标注。
  throw new Error(`runtime 监听态不可知（/health 不可读），已按最严态落盘${writeNote}：${failureDetail}`)
}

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
  // 失败回写分派（DR-1/DR-2，与 runtime 侧串行化/回滚机制联动；四支 = (a) 成功 + 三类
  // 失败回写）：
  //   (a) ack ok → 保持返回（换绑已落地）；
  //   (b) ok:false 且 detail 含 in-flight 标记 → server 未受理本帧（监听态未变），文件恢复
  //       点击前值，上抛「操作冲突请重试」——不写关态（那会把先到帧的终态覆盖成漂移）；
  //   (c) ok:false 且 detail 含 reverted-to 标记 → server 已回滚到原绑定面，点击前文件值
  //       即实际态，恢复它并上抛原始 detail；
  //   (d) 其余失败（回滚也失败的 fatal / 帧不可达 R3）→ 结果未知或 server 已不可用，
  //       先回查 /health 的绑定面再落盘（C2-F2）：能确证就按事实写，仍不可知按最严态
  //       （关）落盘并显式标注不可知，见该分支注释；
  //       回滚写内层保护（C5-4 可归因）。
  ipcMain.handle(SET_REMOTE_ACCESS_ENABLED, async (_event, enabled: unknown) => {
    if (!isValidRemoteAccessEnabled(enabled)) {
      throw new Error('set-remote-access-enabled: enabled must be a boolean')
    }
    // 点击前快照（DR-1/DR-2 的恢复值）：只取 enabled——token 不从快照回写（NF-03：等待窗
    // 内可能已被轮换，整份写回会覆盖新 token）
    const beforeConfig = readRemoteAccessConfig()
    setRemoteAccessEnabled(enabled)
    const frameTarget = await resolveFrameTarget(deps.runtime.targetSnapshot, enabled, beforeConfig.enabled)
    if (frameTarget !== null) {
      const failureDetail = await sendBindFrameOrFailure(frameTarget, enabled)
      if (failureDetail !== null) await disposeFrameFailure(frameTarget, beforeConfig.enabled, failureDetail)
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
