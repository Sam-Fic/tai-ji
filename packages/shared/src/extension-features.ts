// ── 扩展子开关契约（W0）───────────────────────────────────────────────────────
//
// 子开关是「包内子能力的持久禁用事实」：声明（发行版事实）在 mandatory-extensions.json
// 的 features 字段；禁用事实在 disabled-packages.json 的 `npm:<pkg>#<featureId>` 键；
// 生效状态由两者派生（读侧不落盘）。本文件是键 codec、声明校验与派生逻辑的唯一单源。

// ── 子开关全量清单（15 个；随合包波次在 M 声明）──────────────────────────────
// pi-goal：plan / todo / scheduler（W3 已声明于 mandatory-extensions.json）；
// pi-session：manage / rename / autoTitle；pi-provider：routes / quotaWatch / networkProxy / retryRules；
// pi-permission：askUser；pi-base-tools：bashEnhance / structuredOutputDaily；pi-host-bridge：trace / artifact。
// 各 id 的 default 均为 true（锁定终案 §二）；后续声明波次 = W4 host-bridge / W5 session /
// W6 provider / W7 permission + base-tools（声明指向尚不存在的包前不预置）。

/** 子开关声明（M 条目 features[] 的形状；发行版事实，只读自 mandatory-extensions.json） */
export type ExtensionFeatureDeclaration = {
  readonly id: string
  readonly label: string
  readonly default: boolean
}

/** 下发给 UI 的派生视图（随 ExtensionInfo.features；enabled = default ∧ 未被禁用键关闭） */
export type ExtensionFeatureInfo = {
  readonly id: string
  readonly label: string
  readonly enabled: boolean
}

/** 子开关 id 词表约束：camelCase（与 `npm:<pkg>#<featureId>` 子键形态一致，避免歧义分隔符） */
export const EXTENSION_FEATURE_ID_PATTERN = /^[a-z][A-Za-z0-9]*$/

/** 扩展键解析结果（disabled-packages.json 的键空间：整包键 / 子开关键 / discovery 键） */
export type ParsedExtensionKey = {
  readonly source: 'npm' | 'discovery'
  readonly pkg: string
  readonly feature?: string
}

/** 子开关键单点构造：`npm:<pkg>#<featureId>`（整包禁用仍为 `npm:<pkg>`，二者正交） */
export function formatExtensionFeatureKey(pkgName: string, featureId: string): string {
  return `npm:${pkgName}#${featureId}`
}

/**
 * 子开关 UI 文案的 locale 键单点构造：`settings.extension.feature.<pkg>.<featureId>`，
 * 其中 <pkg> = 包名剥 scope（`@zhushanwen/`）与 `pi-` 前缀（如 @zhushanwen/pi-goal → goal，
 * @zhushanwen/pi-host-bridge → host-bridge，连字符保留）。键形如 settings.extension.feature.goal.plan。
 *
 * 为什么放本文件：locale 键与子开关键同源派生自 (pkgName, featureId)，键形态的单一口径
 * 必须与 formatExtensionFeatureKey 同地维护；UI 侧 te(key) 不命中时回落 manifest 的
 * label 原文（label 字段保留，正是回落依赖），新增声明漏补 locale 键时显示英文而非空白。
 */
export function extensionFeatureLabelKey(pkgName: string, featureId: string): string {
  return `settings.extension.feature.${pkgName.replace(/^@[^/]+\//, '').replace(/^pi-/, '')}.${featureId}`
}

/**
 * 解析扩展键（不猜：形态不合法一律 null）。
 * - `npm:<pkg>#<featureId>` → `{ source: 'npm', pkg, feature }`
 * - `npm:<pkg>` → `{ source: 'npm', pkg, feature: undefined }`
 * - `discovery:<name>` → `{ source: 'discovery', pkg: name }`（discovery 命名空间不参与子键）
 */
/** npm: 键 `pkg#feature` 最多一段 # 分隔 → 段数上限；多段 = 形态非法。 */
const NPM_KEY_MAX_SEGMENTS = 2

export function parseExtensionFeatureKey(key: string): ParsedExtensionKey | null {
  if (typeof key !== 'string') return null
  if (key.startsWith('discovery:')) {
    const name = key.slice('discovery:'.length)
    if (!name || name.includes('#') || name.includes(':')) return null
    return { source: 'discovery', pkg: name }
  }
  if (!key.startsWith('npm:')) return null
  const body = key.slice('npm:'.length)
  if (!body) return null
  const parts = body.split('#')
  if (parts.length > NPM_KEY_MAX_SEGMENTS) return null
  const pkg = parts[0]
  if (!pkg) return null
  if (parts.length === 1) return { source: 'npm', pkg }
  const feature = parts[1]
  if (!feature || !EXTENSION_FEATURE_ID_PATTERN.test(feature)) return null
  return { source: 'npm', pkg, feature }
}

const FEATURE_DECLARATION_KEYS = ['id', 'label', 'default'] as const

/**
 * 校验 features 声明（结构级）：返回问题清单（空 = 合法）。
 * 供 runtime 启动 fail-fast 与 scripts/lib/extension-features.mjs 脚本校验共用同一规则文本；
 * 脚本侧是零依赖副本（mjs 不 import TS），两侧结构规则在此文件头登记为单一口径。
 */
export function validateExtensionFeatureDeclarations(features: unknown): string[] {
  if (features === undefined) return []
  if (!Array.isArray(features)) return ['features 必须是数组']
  const problems: string[] = []
  const seen = new Set<string>()
  features.forEach((raw, index) => {
    const where = `features[${index}]`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      problems.push(`${where} 必须是对象`)
      return
    }
    const entry = raw as Record<string, unknown>
    for (const key of Object.keys(entry)) {
      if (!(FEATURE_DECLARATION_KEYS as readonly string[]).includes(key)) {
        problems.push(`${where} 含未知字段 ${key}`)
      }
    }
    const id = entry['id']
    if (typeof id !== 'string' || !EXTENSION_FEATURE_ID_PATTERN.test(id)) {
      problems.push(`${where}.id 必须是匹配 ${EXTENSION_FEATURE_ID_PATTERN.source} 的 camelCase 字符串`)
    } else if (seen.has(id)) {
      problems.push(`${where}.id 重复: ${id}`)
    } else {
      seen.add(id)
    }
    const label = entry['label']
    if (typeof label !== 'string' || label.trim() === '') {
      problems.push(`${where}.label 必须是非空字符串`)
    }
    if (typeof entry['default'] !== 'boolean') {
      problems.push(`${where}.default 必须是布尔`)
    }
  })
  return problems
}

/**
 * 派生某包的子开关生效视图：enabled = default ∧ 未被 `npm:<pkg>#<id>` 禁用键关闭。
 * 整包禁用键（`npm:<pkg>`）不参与派生——整包开关与子开关正交（整包关 = 包不加载，
 * 子开关状态仍是它自己的事实；infrastructure 包本就恒加载，整包键对之不生效）。
 */
export function extensionFeaturesOf(
  pkgName: string,
  declarations: readonly ExtensionFeatureDeclaration[],
  disabled: ReadonlySet<string>,
): ExtensionFeatureInfo[] {
  return declarations.map((decl) => ({
    id: decl.id,
    label: decl.label,
    enabled: decl.default && !disabled.has(formatExtensionFeatureKey(pkgName, decl.id)),
  }))
}
