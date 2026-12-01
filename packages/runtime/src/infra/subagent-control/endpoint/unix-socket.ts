import * as net from 'node:net'
import { join } from 'node:path'
import type { IpcEndpoint } from './ipc-endpoint.js'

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
