import type { IpcEndpoint } from './ipc-endpoint.js'
import { namedPipeEndpoint } from './named-pipe.js'
import { unixSocketEndpoint } from './unix-socket.js'

export type { IpcEndpoint } from './ipc-endpoint.js'
export { UNIX_SOCKET_PATH_MAX_BYTES } from './unix-socket.js'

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
