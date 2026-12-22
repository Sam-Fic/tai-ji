/**
 * subagent-control 基建路径解析（M3，设计 relay-spawn-transport §3.4.3 / §3.4.5）。
 *
 * 为什么独立模块：socket / 引擎 pid 文件两类路径被 control-server（listen / spawn 登记）、
 * sweep（跨代扫描）与 process-manager（env 注入侧 getActiveControlSocketPath）三方消费，
 * 统一从 getDataDir() 动态推导（排查规则：路径白名单禁止写死绝对路径）。dataDir 经参数
 * 注入、缺省走 SSOT——测试需要隔离目录（同进程多实例不能共用 pid 命名的 socket）。
 *
 * 布局（§3.4.5 状态写入点表）：
 * - `<dataDir>/run/subagent-control.sock`  control socket（win32 为 named pipe，无文件残留）
 * - `<dataDir>/run/subagent-engines/*.pid`  引擎通道 pid 文件
 * - `<dataDir>/run/relay-<pid>.sock` + `<dataDir>/run/relay-children/<subagentId>.pid`
 *   旧 relay 时代残片（只读收割面，见 getLegacyRelayChildrenDir 注释）
 */
import { join } from 'node:path'
import { getDataDir } from '@taiji/shared/paths'
import { getIpcEndpoint } from '@taiji/shared/ipc-endpoint'

/** 引擎 pid 文件目录名（<dataDir>/run/subagent-engines/，D7）。 */
export const CONTROL_ENGINES_DIR_NAME = 'subagent-engines'

/** control socket 父目录（<dataDir>/run/）。 */
export function getControlRunDir(dataDir: string = getDataDir()): string {
  return join(dataDir, 'run')
}

/**
 * 旧 relay 时代的跨代残片路径（S-13）：relay 实现已整体退役（u-m3-delete），本模块只
 * 保留路径构造供启动 sweep 收割升级前崩溃留下的残片——socket 残片形态 =
 * `<dataDir>/run/relay-<pid>.sock`（sweep 扫 runDir 时按 `relay-` 前缀匹配，无独立
 * 路径函数）；pid 残片目录 = `<dataDir>/run/relay-children/`。这些路径不再有写方。
 */
export const LEGACY_RELAY_CHILDREN_DIR_NAME = 'relay-children'

/** 旧 relay 子进程 pid 文件目录（残片收割只读）。 */
export function getLegacyRelayChildrenDir(dataDir: string = getDataDir()): string {
  return join(getControlRunDir(dataDir), LEGACY_RELAY_CHILDREN_DIR_NAME)
}

/** 引擎通道 pid 文件目录。 */
export function getControlEnginesDir(dataDir: string = getDataDir()): string {
  return join(getControlRunDir(dataDir), CONTROL_ENGINES_DIR_NAME)
}

/**
 * control socket 监听路径：跨 runtime 重启稳定（路径不含 pid——存活 pi 的
 * TAIJI_SUBAGENT_CONTROL_SOCKET 环境值在新 runtime 中仍有效）。
 * win32 用 named pipe（node:net 同 API 形态传 pipe 名，无文件系统残留，故启动探活跳过）。
 */
export function getControlSocketPath(dataDir: string = getDataDir()): string {
  return getIpcEndpoint().addressFor(dataDir, 'subagent-control')
}

/**
 * socket 路径长度门禁（D4）：macOS unix domain socket 路径上限 104 字节，dataDir 过深
 * 时 listen 静默失败/报 ENAMETOOLONG 类错——fail-fast 并给「缩短 dataDir」恢复指引
 * （win32 named pipe 是内核对象名，不受此限）。
 */
export { UNIX_SOCKET_PATH_MAX_BYTES } from '@taiji/shared/ipc-endpoint'

export function assertSocketPathLength(socketPath: string): void {
  getIpcEndpoint().assertAddressLength(socketPath)
}

/**
 * 引擎通道 pid 文件路径：<enginesDir>/<mainSessionId>-<engineId>-<channelId>.pid（D7）。
 * 三段组件经 sanitize（防路径穿越/异常字符撑爆文件名）——组件来源是帧字段（外部输入），
 * 不做语义校验但做文件名安全收窄；channelId 是 runtime 自生成（天然安全），双保险仍过
 * 同一清洗。
 */
const PID_FILE_COMPONENT_MAX_CHARS = 64
const PID_COMPONENT_SAFE_RE = /[^a-zA-Z0-9._-]/g

function sanitizeComponent(raw: string): string {
  const cleaned = raw.replace(PID_COMPONENT_SAFE_RE, '_').slice(0, PID_FILE_COMPONENT_MAX_CHARS)
  return cleaned.length > 0 ? cleaned : '_'
}

export function getEnginePidFilePath(
  mainSessionId: string,
  engineId: string,
  channelId: string,
  dataDir: string = getDataDir(),
): string {
  return join(
    getControlEnginesDir(dataDir),
    `${sanitizeComponent(mainSessionId)}-${sanitizeComponent(engineId)}-${sanitizeComponent(channelId)}.pid`,
  )
}
