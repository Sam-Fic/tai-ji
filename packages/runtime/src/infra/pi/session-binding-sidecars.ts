/**
 * Session binding sidecar 家族（preset / project / agent）。
 *
 * 从 session-file-utils.ts 拆出以控制文件行数；原文件经 re-export 保持既有导入路径。
 * 底层原子写 / 读侧降级 / 缓存失效骨架委托同目录叶子模块 `./session-binding-sidecar-io.ts`。
 */

import { existsSync, unlinkSync } from 'node:fs'
import {
  invalidateScanDirCache,
  persistBindingSidecar,
  readBindingSidecar,
  sessionMetaCache,
  type PersistBindingSidecarOpts,
} from './session-binding-sidecar-io.js'

/** 计算 session preset sidecar 路径：`<sessionFile>.preset.json`。 */
export function presetSidecarPath(filePath: string): string {
  return filePath + '.preset.json'
}

/** 计算 session agent binding sidecar 路径：`<sessionFile>.agent.json`。 */
export function agentSidecarPath(filePath: string): string {
  return filePath + '.agent.json'
}

/** 计算 session project 归属 sidecar 路径：`<sessionFile>.project.json`。 */
export function projectSidecarPath(filePath: string): string {
  return filePath + '.project.json'
}

/**
 * 将 session 归属 project 持久化到 sidecar `.project.json`。
 * 空 projectId（归回默认项目）= 删除已存在的绑定 sidecar。
 */
export function persistProjectBinding(filePath: string, projectId: string, opts?: PersistBindingSidecarOpts): void {
  if (!filePath) return
  if (!projectId) {
    const sidecarPath = projectSidecarPath(filePath)
    try {
      if (existsSync(sidecarPath)) {
        unlinkSync(sidecarPath)
        sessionMetaCache.delete(filePath)
        invalidateScanDirCache()
      }
    } catch (e) {
      // file delete: best-effort, failure must not crash caller
      console.error(`[session-file-utils] persistProjectBinding: failed to delete sidecar: ${sidecarPath}`, e)
    }
    return
  }
  persistBindingSidecar(filePath, projectSidecarPath, { projectId, version: 1 as const }, 'project', opts)
}

/** 从 `.project.json` sidecar 读取 session 归属 project id。 */
export function readProjectBinding(filePath: string): string | undefined {
  return readBindingSidecar(projectSidecarPath(filePath), (binding) => {
    const b = binding as Record<string, unknown> | undefined
    return b && typeof b.projectId === 'string' ? b.projectId : undefined
  })
}

/** 将 agent binding 持久化到 sidecar `.agent.json`。 */
export function persistAgentBinding(
  filePath: string,
  spawnSource: 'user' | 'agent',
  parentAgentSessionId: string | undefined,
  opts?: PersistBindingSidecarOpts,
): void {
  persistBindingSidecar(
    filePath,
    agentSidecarPath,
    { spawnSource, parentAgentSessionId, version: 1 as const },
    'agent',
    { invalidateScanDir: true, ...opts },
  )
}

/** 从 `.agent.json` sidecar 读取 agent binding。 */
export function readAgentBinding(filePath: string): { spawnSource: 'user' | 'agent'; parentAgentSessionId: string | undefined } | undefined {
  return readBindingSidecar(agentSidecarPath(filePath), (binding) => {
    const b = binding as Record<string, unknown> | undefined
    if (b && (b.spawnSource === 'user' || b.spawnSource === 'agent')) {
      return {
        spawnSource: b.spawnSource,
        parentAgentSessionId: typeof b.parentAgentSessionId === 'string' ? b.parentAgentSessionId : undefined,
      }
    }
    return undefined
  })
}

/** 将 launch preset 绑定持久化到 sidecar `.preset.json`。 */
export function persistPresetBinding(filePath: string, presetId: string, opts?: PersistBindingSidecarOpts): void {
  persistBindingSidecar(filePath, presetSidecarPath, { presetId, version: 1 as const }, 'preset', opts)
}

/** 从 `.preset.json` sidecar 读取 launch preset 绑定。 */
export function readPresetBinding(filePath: string): string | undefined {
  return readBindingSidecar(presetSidecarPath(filePath), (binding) => {
    const b = binding as Record<string, unknown> | undefined
    return b && typeof b.presetId === 'string' ? b.presetId : undefined
  })
}
