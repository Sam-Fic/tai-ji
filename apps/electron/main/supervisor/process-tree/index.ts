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

/**
 * 每次按当前平台取实现。两个实现都是无状态常量对象，调用成本为零，因此不做模块级
 * 缓存——缓存会让「运行期改写 process.platform」的既有测试串用上一平台实现，
 * 破坏 platform-ports 枝「纯重构行为不变」的基线（2026-12-03 回归）。
 */
export function getProcessTreeOps(): ProcessTreeOps {
  return createProcessTreeOps(process.platform)
}
