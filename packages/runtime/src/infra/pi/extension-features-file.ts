/**
 * extension-features.json 写侧（W0 子开关派生快照）。
 *
 * 语义：spawn pi 前（rpc-client.start，紧邻 recordSpawnMarkers）把「已声明 features 的包 ×
 * 生效布尔表」覆盖写进 `<dataDir>/extension-features.json`（tmp + rename 原子写）。
 * 这是 spawn 期派生快照（非权威、可删可重建）：权威事实 = mandatory-extensions.json（声明）
 * + disabled-packages.json（禁用键）。缺失 = 子开关全开（独立 pi 兼容）。
 *
 * 写失败上抛（调用方 rpc-client.start 不 catch → spawn 拒绝）——不静默全开。
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  EXTENSION_FEATURES_FILE_NAME,
  type ExtensionFeaturesSnapshot,
} from '@zhushanwen/extension-protocol/extension-features'
import {
  extensionFeaturesOf,
  mandatoryExtensions,
  normalizeDisabledKey,
  type ExtensionFeatureDeclaration,
} from '@taiji/shared'

import { PiExtensionSettings } from './pi-extension-settings.js'
import { getConfigDir, getPiAgentDir } from './pi-paths.js'

export { EXTENSION_FEATURES_FILE_NAME }
export type { ExtensionFeaturesSnapshot }

/** 单个包的子开关声明（`buildExtensionFeaturesSnapshot` 输入条目） */
export type PackageFeatureDeclarations = {
  readonly pkg: string
  readonly features: readonly ExtensionFeatureDeclaration[]
}

/**
 * 构造快照（全量形态：声明了 features 的包逐项写入生效布尔值，含 default=true 项）。
 * 未声明 features 的包不进快照（省略）。
 */
export function buildExtensionFeaturesSnapshot(
  declarations: ReadonlyArray<PackageFeatureDeclarations>,
  disabled: ReadonlySet<string>,
): ExtensionFeaturesSnapshot {
  const snapshot: ExtensionFeaturesSnapshot = {}
  for (const { pkg, features } of declarations) {
    if (features.length === 0) continue
    const entry: Record<string, boolean> = {}
    for (const info of extensionFeaturesOf(pkg, features, disabled)) {
      entry[info.id] = info.enabled
    }
    snapshot[pkg] = entry
  }
  return snapshot
}

/** 原子写快照文件（tmp + rename）；失败上抛（不静默）。 */
export function writeExtensionFeaturesFile(dataDir: string, snapshot: ExtensionFeaturesSnapshot): void {
  const target = join(dataDir, EXTENSION_FEATURES_FILE_NAME)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf-8')
    renameSync(tmp, target)
  } catch (e) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // tmp 清理失败不掩盖原始写错误
    }
    throw e
  }
}

/**
 * 构造 spawn 快照（含禁用键别名归一，与 UI / filter 同源）：
 * `disabled-packages.json` 里的旧包名键先经 shared 的 `normalizeDisabledKey` 归一
 * （present = 声明清单包名集合；带 feature 的别名要求目标包已声明该 feature，与
 * extension-filter 的 `featureDeclaredOf` 同一判据），再派生生效布尔表。
 * 不归一会出现「UI 显示子开关关闭（读侧归一后关闭）、spawn 快照按原始旧键查不到 →
 * 写 true」的静默不一致（must-fix M1）。
 */
export function buildSpawnExtensionFeaturesSnapshot(
  declarations: ReadonlyArray<PackageFeatureDeclarations>,
  disabledKeys: readonly string[],
): ExtensionFeaturesSnapshot {
  const present = new Set(declarations.map((d) => d.pkg))
  const declared = new Set(declarations.flatMap((d) => d.features.map((f) => `${d.pkg}#${f.id}`)))
  const featureDeclared = (pkg: string, feature: string): boolean => declared.has(`${pkg}#${feature}`)
  const normalized = new Set(disabledKeys.map((key) => normalizeDisabledKey(key, present, featureDeclared)))
  return buildExtensionFeaturesSnapshot(declarations, normalized)
}

/**
 * spawn 前写快照：声明取 mandatory-extensions.json，禁用事实取 disabled-packages.json。
 * 写失败上抛（fail-visible：不静默全开，spawn 路径据此拒绝 spawn）。
 */
export function writeSpawnExtensionFeaturesFile(options?: {
  dataDir?: string
  settingsDir?: string
  /** 测试注入合成声明（缺省 = M 现况） */
  declarations?: ReadonlyArray<PackageFeatureDeclarations>
}): void {
  const declarations: ReadonlyArray<PackageFeatureDeclarations> = options?.declarations ??
    mandatoryExtensions.map((ext) => ({
      pkg: ext.name,
      features: ext.features ?? [],
    }))
  const disabledKeys = new PiExtensionSettings(options?.settingsDir ?? getPiAgentDir()).getDisabled()
  const snapshot = buildSpawnExtensionFeaturesSnapshot(declarations, disabledKeys)
  writeExtensionFeaturesFile(options?.dataDir ?? getConfigDir(), snapshot)
}
