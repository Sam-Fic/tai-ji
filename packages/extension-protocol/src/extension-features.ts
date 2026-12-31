/**
 * extension-features.json 契约单源（W0 子开关派生快照）。
 *
 * runtime spawn pi 前把「已声明子开关的包 × 生效布尔表」写到 `<dataDir>/extension-features.json`
 * （非权威派生快照：可删可重建，缺失 = 子开关全开）；pi 进程内的扩展工厂期读一次（零轮询）。
 * 文件名 / 快照形状 / 解析 / 错误类在 runtime 写侧与扩展读侧（@zhushanwen/pi-ext-kit/config）
 * 共用本文件，避免两侧字面量漂移。
 */

/** 装配期派生快照文件名（位于 `TAIJI_AGENT_DATA_DIR` 根下） */
export const EXTENSION_FEATURES_FILE_NAME = 'extension-features.json'

/** 快照形状：`{ [包名]: { [featureId]: enabled } }`（只含声明了 features 的包） */
export type ExtensionFeaturesSnapshot = Record<string, Record<string, boolean>>

/** 读侧解析失败（JSON 非法 / 形状不符 / 读盘失败）的 fail-visible 错误（不静默全开） */
export class ExtensionFeaturesFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExtensionFeaturesFileError'
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 严格解析快照形状（不猜）：顶层必须是对象，包条目必须是对象，子开关值必须是布尔。
 * 形状不符返回 null（调用侧 readExtensionFeatures 据此抛 ExtensionFeaturesFileError）。
 */
export function parseExtensionFeaturesFile(value: unknown): ExtensionFeaturesSnapshot | null {
  if (!isPlainRecord(value)) return null
  const out: ExtensionFeaturesSnapshot = {}
  for (const [pkg, entry] of Object.entries(value)) {
    if (!pkg || !isPlainRecord(entry)) return null
    const features: Record<string, boolean> = {}
    for (const [featureId, enabled] of Object.entries(entry)) {
      if (typeof enabled !== 'boolean') return null
      features[featureId] = enabled
    }
    out[pkg] = features
  }
  return out
}
