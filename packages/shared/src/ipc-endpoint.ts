/**
 * IPC 端点（跨进程契约 SSOT）：Unix domain socket（darwin / linux）与 named pipe（win32）
 * 的地址构造 / 探活 / 残留判定 / 长度门禁。
 *
 * 为什么在 shared 独立子路径（不入 barrel）：消费方是 Electron main / pi-holder 子进程与
 * runtime 的 subagent-control 三方，地址公式是跨进程事实契约——任一侧独立实现都会在
 * 公式演化时劈叉（曾以 4 级深相对路径直引 runtime infra 源码，holder bundle 与 main
 * bundle 各编译一份，改公式只重启不重建即漂移）。不进 barrel 是防 renderer 连带拉入
 * node:net；subpath exports 与 fs-semantics 同位（同为跨进程事实契约）。
 */
import * as net from 'node:net'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

export interface IpcEndpoint { // oe-exempt:20261201:framework:跨平台端口契约，Unix socket 与 named pipe 两实现由唯一工厂选择
  /** family 隔离通道族；instanceKey 为空时地址跨重启稳定。 */
  addressFor(dataDir: string, family: string, instanceKey?: string): string
  /** 连接成功表示有活跃监听者。Unix socket 以 connect/error 事件为完成信号。 */
  probe(addr: string): Promise<boolean>
  /** 监听结束后是否留下需要清扫的文件系统对象。 */
  readonly leavesFileResidue: boolean
  /** Unix domain socket 104 字节上限；named pipe 是内核对象名，不受此限。 */
  assertAddressLength(addr: string): void
}

export const UNIX_SOCKET_PATH_MAX_BYTES = 104

export function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect({ path: socketPath })
    let settled = false
    const finish = (alive: boolean): void => {
      if (settled) return
      settled = true
      probe.destroy()
      resolve(alive)
    }
    probe.once('connect', () => finish(true))
    probe.once('error', () => finish(false))
  })
}

export const unixSocketEndpoint = {
  leavesFileResidue: true,
  addressFor(dataDir: string, family: string, instanceKey?: string): string {
    return join(dataDir, 'run', `${family}${instanceKey ? `-${instanceKey}` : ''}.sock`)
  },
  probe: probeSocketAlive,
  assertAddressLength(addr: string): void {
    const bytes = Buffer.byteLength(addr, 'utf8')
    if (bytes > UNIX_SOCKET_PATH_MAX_BYTES) {
      throw new Error(
        `[subagent-control] socket path too long for unix domain socket: ${addr} `
        + `(${bytes} bytes > ${UNIX_SOCKET_PATH_MAX_BYTES}). `
        + 'Recovery: 缩短数据目录路径（TAIJI_AGENT_DATA_DIR）后重启。',
      )
    }
  },
} satisfies IpcEndpoint

const DATA_DIR_HASH_CHARS = 8

function stableDataDirKey(dataDir: string): string {
  return createHash('sha256').update(dataDir).digest('hex').slice(0, DATA_DIR_HASH_CHARS)
}

export const namedPipeEndpoint = {
  leavesFileResidue: false,
  addressFor(dataDir: string, family: string, instanceKey?: string): string {
    return `\\\\.\\pipe\\taiji-${family}-${instanceKey ?? stableDataDirKey(dataDir)}`
  },
  async probe(): Promise<boolean> { return false },
  assertAddressLength(): void {},
} satisfies IpcEndpoint

/** 唯一平台选择点；调用方注入平台，不在工厂内读取进程环境。 */
export function createIpcEndpoint(platform: NodeJS.Platform): IpcEndpoint {
  switch (platform) {
    case 'darwin':
    case 'linux':
      return unixSocketEndpoint
    case 'win32':
      return namedPipeEndpoint
    default:
      throw new Error(`unsupported IPC endpoint platform: ${platform}`)
  }
}

let singleton: IpcEndpoint | undefined

export function getIpcEndpoint(): IpcEndpoint {
  singleton ??= createIpcEndpoint(process.platform)
  return singleton
}
