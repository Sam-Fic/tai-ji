/**
 * 扩展侧子开关读取（`<dataDir>/extension-features.json`，W0）。
 *
 * 语义：
 * - `TAIJI_AGENT_DATA_DIR` 缺失（独立 pi）或文件缺失 → null（子开关全开，按声明 default）
 * - JSON 非法 / 形状不符 / 读盘失败（非 ENOENT）→ 抛 ExtensionFeaturesFileError（fail-visible，不猜）
 * - 每进程读一次（模块级缓存，零轮询、无文件监视）——快照是 spawn 期事实输入
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  EXTENSION_FEATURES_FILE_NAME,
  ExtensionFeaturesFileError,
  parseExtensionFeaturesFile,
  type ExtensionFeaturesSnapshot,
} from '@zhushanwen/extension-protocol/extension-features'

export { ExtensionFeaturesFileError }
export type { ExtensionFeaturesSnapshot }

let cached: { snapshot: ExtensionFeaturesSnapshot | null } | null = null

/** 读取快照（一次缓存）：无 env / 文件缺失 → null；非法 → 抛 ExtensionFeaturesFileError */
export function readExtensionFeatures(): ExtensionFeaturesSnapshot | null {
  if (cached !== null) return cached.snapshot
  const dataDir = process.env['TAIJI_AGENT_DATA_DIR']
  if (!dataDir) {
    cached = { snapshot: null }
    return null
  }
  const file = join(dataDir, EXTENSION_FEATURES_FILE_NAME)
  let raw: string
  try {
    raw = readFileSync(file, 'utf-8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      cached = { snapshot: null }
      return null
    }
    throw new ExtensionFeaturesFileError(
      `extension-features: 读取 ${file} 失败: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new ExtensionFeaturesFileError(
      `extension-features: ${file} 不是合法 JSON: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  const snapshot = parseExtensionFeaturesFile(parsed)
  if (snapshot === null) {
    throw new ExtensionFeaturesFileError(`extension-features: ${file} 形状不符（应为 { pkg: { featureId: boolean } }）`)
  }
  cached = { snapshot }
  return snapshot
}

/**
 * 子开关生效判定：快照缺失 / 包缺键 / feature 缺键 → defaultEnabled；否则取快照值。
 * 调用方（合包波次 W3–W7）在工厂初始化或 session_start 决定是否注册工具 / hook / 路由 provider。
 */
export function isFeatureEnabled(pkgName: string, featureId: string, defaultEnabled: boolean): boolean {
  const snapshot = readExtensionFeatures()
  if (snapshot === null) return defaultEnabled
  const pkg = snapshot[pkgName]
  if (pkg === undefined) return defaultEnabled
  const value = pkg[featureId]
  return typeof value === 'boolean' ? value : defaultEnabled
}

/** 仅供测试：清空进程级缓存 */
export function _resetExtensionFeaturesCacheForTest(): void {
  cached = null
}
