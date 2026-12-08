/**
 * preset 匹配数据源视图（扩展侧；B-route：fetcher 未配置时的 preset 自动匹配）。
 *
 * fetcher「基线 ⊕ 远程覆盖」合并视图已退役（watch-registry 枝）：基线单源在
 * @taiji/quota-fetchers 包内。preset 半边的数据源 = overlay 单读产物（rr-5 单读改造）：
 * 注册表段与 presets 段同源派生自 watch-registry.readOverlaySectionWithFingerprint 的
 * 一次读盘，本模块不再自己 open 文件。fetchers 段畸形经域 guard 连坐整份 overlay
 * （读点返回 section = null），presets 视图随之回退基线——与 runtime 的单处读点连坐
 * 结论一致（rr-12：「两段各自校验」是迁移前事实，单读后守望侧两段不再各自校验）。
 *
 * - 远程磁盘形态（`<dataDir>/remote-config/quota-fetchers.json`，生产写方 = runtime
 *   remote-config 拉取器，磁盘形态 = 缓存信封）与信封检测的读侧说明单源在
 *   watch-registry.ts 头注与 overlaySectionOf。
 * - presets 段在场即整体替换基线——与 runtime listQuotaPresets 同序语义（缺席/损坏
 *   回退基线；元素经 isQuotaPreset 逐条 guard，畸形元素随整段拒用）。
 */

import { isQuotaPreset, QUOTA_PRESETS, type QuotaPreset } from '@taiji/shared/quota-presets'

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// ── preset 视图（B-route：fetcher 未配置时的 preset 自动匹配数据源） ──────────

/**
 * overlay 数据段 → preset 表（纯函数，单测覆盖）：presets 段在场即整体替换基线
 * （与 runtime listQuotaPresets 同序语义）；元素逐条 isQuotaPreset guard——畸形元素
 * 随整段拒用（返回 null = 回退基线，与 runtime 整体拒用同语义）；段缺席 = null。
 * 入参 = 信封 data 段或裸表整体（探针 fixture 直写形态，无信封键时按裸表读）。
 */
export function overlayPresetsOf(section: unknown): readonly QuotaPreset[] | null {
  if (!isPlainObject(section)) return null
  let presets: unknown
  if (typeof section['checkedAt'] === 'number' && 'data' in section) {
    const data = section['data']
    if (!isPlainObject(data) || data['version'] !== 1) return null
    presets = data['presets']
  } else {
    if (section['version'] !== 1) return null
    presets = section['presets']
  }
  if (presets === undefined) return null
  if (!Array.isArray(presets)) return null
  if (!presets.every(isQuotaPreset)) return null
  return presets as readonly QuotaPreset[]
}

/**
 * preset 匹配权威（纯派生，rr-5 单读改造）：输入 = overlay 唯一读点
 * （watch-registry.readOverlaySectionWithFingerprint）返回的过域 guard 数据段
 * （null = 覆盖缺席或 fetchers 段畸形连坐拒用）→ 基线 QUOTA_PRESETS ⊕ 远程 presets
 * 整体替换。与 runtime listQuotaPresets 同源同语义——匹配链不另立数据源。
 */
export function buildQuotaPresetView(section: unknown): readonly QuotaPreset[] {
  const overlayPresets = section === null ? null : overlayPresetsOf(section)
  return overlayPresets ?? QUOTA_PRESETS
}
