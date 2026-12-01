import { posixProcessTreeOps } from './posix.js'
import type { ProcessTreeOps } from './process-tree-ops.js'
import { windowsProcessTreeOps } from './windows.js'

export type { ProcessTreeOps } from './process-tree-ops.js'

/** 唯一平台选择点；调用方注入平台，不在工厂内读取进程环境。 */
export function createProcessTreeOps(platform: NodeJS.Platform): ProcessTreeOps {
  switch (platform) {
    case 'darwin':
    case 'linux':
      return posixProcessTreeOps
    case 'win32':
      return windowsProcessTreeOps
    default:
      throw new Error(`unsupported process tree platform: ${platform}`)
  }
}

let singleton: ProcessTreeOps | undefined

export function getProcessTreeOps(): ProcessTreeOps {
  singleton ??= createProcessTreeOps(process.platform)
  return singleton
}
