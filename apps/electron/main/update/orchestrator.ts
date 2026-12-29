/**
 * 升级流程编排器（纯逻辑，不调 app.quit）。
 *
 * unified-update-domain L2 缩薄：检查/下载源已迁 runtime（B1 委托承接），本模块只保留
 * 安装执行面（installUpdate：写 replacing 标记 → 平台分发 spawn 换装脚本 → 据 ref.kind
 * 返回值）。app.quit() 由 update-handlers 在收到 triggerRestart=true 后调用。
 *
 * [HISTORICAL] 不变量：
 * - orchestrator 不调 app.quit()（保持纯逻辑可测，quit 由 handler 调）
 * - onProgress 单回调：handler 负责转成 update:progress IPC 事件推 renderer
 * - 失败时 throw UpdateError/UpdateUnsupportedError，handler catch 后推 update:error 事件
 * - linux deb 用户（APPIMAGE undefined）：prepareUpdate 抛 UpdateUnsupportedError
 *   （携带 fallbackUrl），orchestrator 透传给 handler
 * - 并发保护：module-level updating 标志，installUpdate 进行中时拒绝重入（避免重复 spawn 脚本）
 * - win 与 mac/linux 统一 detached-script 语义（设计 §3.4 批次 2）：wrapper 在
 *   prepareUpdate 内 spawn，orchestrator 不再延迟 spawn NSIS 安装器
 *
 * 依赖方向：orchestrator → platform-updater + constants + types + utils/atomic-write-json
 *   + @taiji/shared
 */
import { mkdirSync } from 'node:fs'
import type { LatestReleaseInfo, UpdateStage } from '@taiji/shared'
import { atomicWriteJsonFile } from '../utils/atomic-write-json.js'
import { createPlatformUpdater } from './platform-updater.js'
import { getUpdateDir, getUpdateResultFile } from './constants.js'
import { UpdateError, UpdateUnsupportedError } from './types.js'
import type { UpdateScriptRef } from './types.js'

/** 进度完成百分比 */
const PROGRESS_COMPLETE = 100

/** 升级进度回调签名 */
export type UpdateProgressCallback = (stage: UpdateStage, percent: number) => void

/** 升级编排器 Facade 接口（DI 契约，供 handler 注入）。
 *
 * handler（update-handlers.ts）的全部安装能力都经此接口调用，禁止绕过 DI
 * 直接 import installUpdate——安装能力可在测试中经 mock DI 接口替换，而非靠
 * mock 模块本身（见 S#11 arch-boundary）。
 */
export interface IUpdateOrchestrator {
  /**
   * 安装阶段：平台分发（生成替换脚本 + 触发替换）+ 据 ref.kind 决定返回值。
   *
   * filePath 必须是已通过 sha256 校验的下载产物（install 权威源 = preloaded 登记）。
   *
   * @param release 当前 release 信息（取 sha256 / version / htmlUrl，注入替换脚本）
   * @param filePath preloaded 登记的已校验文件路径
   * @param onProgress 进度回调（仅 replacing 阶段）。可为 undefined
   * @returns triggerRestart=true 表示需要重启（handler 调 app.quit）
   * @throws UpdateError/UpdateUnsupportedError 准备替换失败
   */
  installUpdate(
    release: LatestReleaseInfo,
    filePath: string,
    onProgress?: UpdateProgressCallback,
  ): Promise<{ triggerRestart: boolean }>
}

/**
 * 并发保护：installUpdate 进行中时拒绝重入。
 *
 * 重复调用会竞争写 update-result.json + spawn 多个 detached 脚本（文件锁冲突 /
 * 多脚本同时替换导致破损）。用 module-level 单例标志做互斥。
 * 注意：进程内互斥即可（handler 单线程调用），跨进程由 update-result.json SSOT 兜底。
 */
let updating = false

/**
 * 安装阶段：平台分发（生成替换脚本 + 触发替换）+ 据 ref.kind 决定返回值。
 *
 * filePath 必须是已通过 sha256 校验的下载产物。
 *
 * @param release 当前 release 信息（取 sha256 / version / htmlUrl，注入替换脚本）
 * @param filePath preloaded 登记的已校验文件路径
 * @param onProgress 进度回调（仅 replacing 阶段）。可为 undefined（预下载场景不适用）
 * @returns triggerRestart=true 表示需要重启（handler 调 app.quit）
 * @throws UpdateError/UpdateUnsupportedError 准备替换失败
 */
export async function installUpdate(
  release: LatestReleaseInfo,
  filePath: string,
  onProgress?: UpdateProgressCallback,
): Promise<{ triggerRestart: boolean }> {
  // 复用 updating 锁：installUpdate 会 spawn 替换脚本，与其他安装调用互斥
  if (updating) {
    throw new UpdateError('update already in progress', 'replacing')
  }
  updating = true
  try {
    // 写 update-result.json status='replacing'（self-healer 启动时检测中断）。
    // replacing 标记是 self-healer 检测「正在替换、崩溃需回滚」的关键信号，
    // 必须在真正触发替换前写入。
    try {
      mkdirSync(getUpdateDir(), { recursive: true })
      writeUpdateResult('replacing', release.version)
    } catch (writeErr) {
      // 权限错误分类
      if (writeErr instanceof Error && (writeErr.message.includes('EACCES') || writeErr.message.includes('permission'))) {
        throw new UpdateError(
          'permission denied when writing update status',
          'replacing',
          'UPDATE_PERMISSION_DENIED',
        )
      }
      // 磁盘空间不足
      if (writeErr instanceof Error && (writeErr.message.includes('ENOSPC') || writeErr.message.includes('disk space'))) {
        throw new UpdateError(
          'insufficient disk space for update status file',
          'downloading',
          'UPDATE_DISK_SPACE',
        )
      }
      throw writeErr
    }

    // 平台分发（生成脚本 + 触发替换）
    onProgress?.('replacing', 0)
    const updater = createPlatformUpdater()
    let ref: UpdateScriptRef
    try {
      ref = updater.prepareUpdate(filePath, release)
    } catch (prepErr) {
      // 权限错误分类
      if (prepErr instanceof Error && (prepErr.message.includes('EACCES') || prepErr.message.includes('permission'))) {
        throw new UpdateError(
          'permission denied during update preparation',
          'replacing',
          'UPDATE_PERMISSION_DENIED',
        )
      }
      throw prepErr
    }
    onProgress?.('replacing', PROGRESS_COMPLETE)

    // 据 ref.kind 决定返回值
    return handleScriptRef(ref)
  } finally {
    updating = false
  }
}

/**
 * 根据平台升级器返回的 UpdateScriptRef 决定后续动作。
 *
 * - detached-script：三平台统一语义——替换脚本已在 prepareUpdate 内 spawn detached
 *   （win 为 cmd wrapper，见 win-updater-cmd.ts），orchestrator 只透传 triggerRestart
 * - unsupported：抛 UpdateUnsupportedError
 */
function handleScriptRef(ref: UpdateScriptRef): { triggerRestart: boolean } {
  switch (ref.kind) {
    case 'detached-script':
      // 三平台统一：脚本已 spawn detached，返回 triggerRestart=true（handler 调 app.quit）
      return { triggerRestart: true }
    case 'unsupported':
      throw new UpdateUnsupportedError(ref.reason, ref.fallbackUrl)
    default: {
      // 不可达分支（TS 已穷尽：UpdateScriptRef 只剩 detached-script / unsupported 两个
      // kind）。保留防御性 fail-fast 的理由：ref 来自 platform-updater 的返回值，未来
      // 若新增 kind 而此处漏改，静默透传会让升级停在一个没人报错的中间态——比抛错难查。
      const exhaustive: never = ref
      throw new UpdateError(`unexpected script ref kind: ${exhaustive}`, 'replacing')
    }
  }
}

/**
 * 写 update-result.json（跨进程 SSOT）。
 *
 * @param status replacing|done|failed|rolled-back
 * @param version 目标版本
 * @param error 可选错误信息（failed 时）
 *
 * 注意：写入失败直接抛错（不吞错）。调用方决定容错策略：
 *   - 初始 replacing 标记：必须成功（self-healer 检测中断的关键信号），失败应中断升级
 *   - 成功/失败终态标记：调用方可在 catch 内 best-effort 记录（不影响安全）
 */
function writeUpdateResult(status: string, version: string, error?: string): void {
  const data = { status, version, at: new Date().toISOString(), error }
  // 原子写（批次 5 m12 / §3.7.2，已收敛至单一助手 atomicWriteJsonFile）：读方
  // （self-healer）不会读到半截 JSON——半截 replacing 会被 corrupt-json 分支误判触发回滚
  atomicWriteJsonFile(getUpdateResultFile(), data)
}

/**
 * 升级编排器单例（注入 IpcHandlerDeps）。
 *
 * 实现 {@link IUpdateOrchestrator} 的 installUpdate。
 * handler 经 deps.updateOrchestrator.installUpdate 调用——安装能力走 DI，可经
 * mock 接口替换测试（见 S#11 arch-boundary：消除「DI 契约只含旧一键方法，新能力绕过 DI」的分裂）。
 */
export const updateOrchestrator: IUpdateOrchestrator = {
  installUpdate,
}
