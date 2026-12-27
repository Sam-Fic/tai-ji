// ── 旧扩展包名 → 合包后目标的归一表（W0）────────────────────────────────────────
//
// 合包（10 包收口）后旧包名不再存在。用户自定义预设的 allowedExtensions/deniedExtensions
// 与 disabled-packages.json 里的旧包名需要归一成新键。归一严格按「目标包在场」gating：
// 目标包尚未落地（或在场的仍是旧包本身）时恒等，绝不误改现存旧包的语义。
//
// 条目逐条来自 10 包锁定终案 §二（extensions 24→10 的吞并关系）。

import { formatExtensionFeatureKey, parseExtensionFeatureKey } from './extension-features'

export type ExtensionAliasTarget = {
  readonly pkg: string
  readonly feature?: string
}

/** 19 条别名（旧 npm 包名 → 新包 + 可选子开关） */
export const EXTENSION_ALIASES: Readonly<Record<string, ExtensionAliasTarget>> = {
  '@zhushanwen/pi-plan': { pkg: '@zhushanwen/pi-goal', feature: 'plan' },
  '@zhushanwen/pi-todo': { pkg: '@zhushanwen/pi-goal', feature: 'todo' },
  '@zhushanwen/pi-scheduler': { pkg: '@zhushanwen/pi-goal', feature: 'scheduler' },
  '@zhushanwen/pi-ask-user': { pkg: '@zhushanwen/pi-permission', feature: 'askUser' },
  '@zhushanwen/pi-session-reader': { pkg: '@zhushanwen/pi-session' },
  '@zhushanwen/pi-session-manager': { pkg: '@zhushanwen/pi-session', feature: 'manage' },
  '@zhushanwen/pi-rename-session': { pkg: '@zhushanwen/pi-session', feature: 'rename' },
  '@zhushanwen/pi-provider-aggregation': { pkg: '@zhushanwen/pi-provider', feature: 'routes' },
  '@zhushanwen/pi-provider-live-sync': { pkg: '@zhushanwen/pi-provider' },
  '@zhushanwen/pi-network-proxy': { pkg: '@zhushanwen/pi-provider', feature: 'networkProxy' },
  '@zhushanwen/pi-retry-rules': { pkg: '@zhushanwen/pi-provider', feature: 'retryRules' },
  '@zhushanwen/pi-host-internals': { pkg: '@zhushanwen/pi-host-bridge' },
  '@zhushanwen/pi-system-prompt': { pkg: '@zhushanwen/pi-host-bridge' },
  '@zhushanwen/pi-system-prompt-trace': { pkg: '@zhushanwen/pi-host-bridge', feature: 'trace' },
  '@zhushanwen/pi-artifact': { pkg: '@zhushanwen/pi-host-bridge', feature: 'artifact' },
  '@zhushanwen/pi-base-tool-enhance': { pkg: '@zhushanwen/pi-base-tools', feature: 'bashEnhance' },
  '@zhushanwen/pi-structured-output': { pkg: '@zhushanwen/pi-base-tools' },
  '@zhushanwen/pi-pending-notifications': { pkg: '@zhushanwen/pi-notify' },
  '@zhushanwen/pi-delivery-port': { pkg: '@zhushanwen/pi-notify' },
}

/**
 * 旧包名归一：仅当目标包在场（`presentPackages.has(alias.pkg)`）时返回目标，否则 null（恒等）。
 *
 * `featureDeclared`（可选）是子开关别名的第二道在场判据：带 `feature` 的别名要求目标包
 * **已声明**该子开关（`mandatory-extensions.json` features）。原因：合包后的新包名有的
 * 在合包前就已有同名旧包（如 `@zhushanwen/pi-goal` 今天已是 goal 扩展，尚未吞并 plan /
 * todo / scheduler）——只看「包名在场」会把 `npm:@zhushanwen/pi-plan` 在 W0–W2 期就误归一
 * 成 `pi-goal#plan`（旧包 pi-plan 的整包禁用失效）。以「目标包已声明该 feature」为在场
 * 事实（声明 = 发行版事实），W3 起声明落地才归一，之前恒等。
 */
export function resolveExtensionAlias(
  pkgName: string,
  presentPackages: ReadonlySet<string>,
  featureDeclared?: (pkg: string, feature: string) => boolean,
): ExtensionAliasTarget | null {
  const alias = EXTENSION_ALIASES[pkgName]
  if (!alias) return null
  if (!presentPackages.has(alias.pkg)) return null
  if (alias.feature !== undefined && featureDeclared && !featureDeclared(alias.pkg, alias.feature)) return null
  return alias
}

/** 扩展名归一（预设 allow/deny 用：包级名称） */
export function normalizeExtensionName(
  name: string,
  presentPackages: ReadonlySet<string>,
  featureDeclared?: (pkg: string, feature: string) => boolean,
): string {
  const alias = resolveExtensionAlias(name, presentPackages, featureDeclared)
  return alias ? alias.pkg : name
}

/**
 * disabled-packages.json 键归一：
 * - `npm:<old>` → `npm:<new>` 或 `npm:<new>#<feature>`（按别名；旧键自带 feature 时取旧键 feature）
 * - `discovery:` 键与无法解析的键原样保留
 * - 目标包不在场 → 恒等
 */
export function normalizeDisabledKey(
  key: string,
  presentPackages: ReadonlySet<string>,
  featureDeclared?: (pkg: string, feature: string) => boolean,
): string {
  const parsed = parseExtensionFeatureKey(key)
  if (!parsed || parsed.source !== 'npm') return key
  const alias = resolveExtensionAlias(parsed.pkg, presentPackages, featureDeclared)
  if (!alias) return key
  const feature = parsed.feature ?? alias.feature
  return feature ? formatExtensionFeatureKey(alias.pkg, feature) : `npm:${alias.pkg}`
}

/** 名称清单归一：逐项归一 + 保序去重 */
export function normalizeExtensionNameList(
  list: readonly string[],
  presentPackages: ReadonlySet<string>,
  featureDeclared?: (pkg: string, feature: string) => boolean,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const name of list) {
    const normalized = normalizeExtensionName(name, presentPackages, featureDeclared)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * 禁用键清单迁移（写路径用）：逐项归一 + 保序去重；返回是否发生变更（幂等：二次调用 changed=false）。
 * 未知键与 discovery 键原样保留。
 */
export function migrateDisabledKeys(
  keys: readonly string[],
  presentPackages: ReadonlySet<string>,
  featureDeclared?: (pkg: string, feature: string) => boolean,
): { next: string[]; changed: boolean } {
  const next: string[] = []
  const seen = new Set<string>()
  for (const key of keys) {
    const normalized = normalizeDisabledKey(key, presentPackages, featureDeclared)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    next.push(normalized)
  }
  const changed = next.length !== keys.length || next.some((k, i) => k !== keys[i])
  return { next, changed }
}
