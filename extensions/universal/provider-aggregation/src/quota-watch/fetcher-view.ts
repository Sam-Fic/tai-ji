/**
 * preset 匹配数据源视图（扩展侧；B-route：fetcher 未配置时的 preset 自动匹配）。
 *
 * fetcher「基线 ⊕ 远程覆盖」合并视图已退役（watch-registry 枝）：基线单源在
 * @taiji/quota-fetchers 包内，扩展 arm 与守望 CLI 经 quota-watch/watch-registry.ts
 * 读同一份 overlay 过同一个域 guard 构建注册表——本模块只保留 preset 半边。
 *
 * - 远程：`<dataDir>/remote-config/quota-fetchers.json`（路径公式单源
 *   provider-store-paths）。**生产写方 = runtime remote-config 拉取器，磁盘形态 =
 *   缓存信封** `{version, checkedAt, source?, etags?, data}`（写侧 SSOT =
 *   runtime remote-config-fetch persistCache）——信封检测（checkedAt 数字 + data 在场）
 *   取 `data` 段为 presets 段；裸表形态 `{version, presets?}` 仅为探针 fixture 兼容
 *   保留，信封检测优先于裸表字段。
 * - presets 段在场即整体替换基线——与 runtime listQuotaPresets 同序语义（缺席/损坏
 *   回退基线；元素经 isQuotaPreset 逐条 guard，畸形元素随整段拒用）。与 fetchers 段
 *   的域 guard（watch-registry.ts）各自校验——两段独立是现状裁决（design.md 显式不做：
 *   presets 段守望侧并入域 guard 不在本次）。
 */

import { readFileSync } from 'node:fs'

import { isQuotaPreset, QUOTA_PRESETS, type QuotaPreset } from '@taiji/shared/quota-presets'
import { getRemoteConfigCachePath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { probeReadableFile } from './fs-read-guard.ts'
import { overlayDegradeWarnMessage } from './watch-registry.ts'

const logger = getLogger('provider-aggregation')

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// ── preset 视图（B-route：fetcher 未配置时的 preset 自动匹配数据源） ──────────

/**
 * 远程覆盖文件 → preset 表（纯函数，单测覆盖）：presets 段在场即整体替换基线
 * （与 runtime listQuotaPresets 同序语义）；元素逐条 isQuotaPreset guard——畸形元素
 * 随整段拒用（返回 null = 回退基线，与 runtime 整体拒用同语义）；段缺席 = null。
 */
export function overlayPresetsOf(file: unknown): readonly QuotaPreset[] | null {
  if (!isPlainObject(file)) return null
  let section: unknown
  if (typeof file['checkedAt'] === 'number' && 'data' in file) {
    const data = file['data']
    if (!isPlainObject(data) || data['version'] !== 1) return null
    section = data['presets']
  } else {
    if (file['version'] !== 1) return null
    section = file['presets']
  }
  if (section === undefined) return null
  if (!Array.isArray(section)) return null
  if (!section.every(isQuotaPreset)) return null
  return section as readonly QuotaPreset[]
}

/**
 * preset 匹配权威（fs 适配）：基线 QUOTA_PRESETS ⊕ 远程 presets 整体替换。
 * 与 runtime listQuotaPresets 同源同语义——匹配链不另立数据源。
 * 读前文件类型守卫（card-05-2，助手 fs-read-guard）：本函数与 readOverlaySection 读
 * 同一份 overlay 文件（arm 调用链第二读点），FIFO/设备同样不进 open。warn 缺省落
 * logger；arm 调用链注入去重 sink（card-05-4：同一故障单行告警——registry 与 presets
 * 两个读点对同一 overlay 故障不再各落一行）。
 */
export function buildQuotaPresetView(dataDir: string, warn: (message: string) => void = (m) => logger.warn(m)): readonly QuotaPreset[] {
  const overlayPath = getRemoteConfigCachePath(dataDir, 'quota-fetchers')
  const probe = probeReadableFile(overlayPath)
  if (probe.kind === 'irregular' || probe.kind === 'failed') {
    // 分因文案单源 watch-registry.overlayDegradeWarnMessage——与 registry 读点同串，
    // arm 调用链的去重 sink（card-05-4）对同一故障只落一行。
    warn(probe.kind === 'irregular'
      ? overlayDegradeWarnMessage('irregular', probe.description)
      : overlayDegradeWarnMessage('unreadable', probe.error instanceof Error ? probe.error.message : String(probe.error)))
    return QUOTA_PRESETS
  }
  if (probe.kind === 'regular') {
    try {
      const overlayPresets = overlayPresetsOf(JSON.parse(readFileSync(overlayPath, 'utf8')))
      if (overlayPresets !== null) return overlayPresets
    } catch {
      warn(overlayDegradeWarnMessage('invalid-json'))
    }
  }
  return QUOTA_PRESETS
}
