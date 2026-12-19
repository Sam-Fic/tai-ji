/**
 * holder 可接管最低版本门（E11 / G5 / F10）。
 *
 * 为什么是这条值：值 = 本修复首发版本（发布 bump 步骤核对，api.md 配置节登记义务）——
 * 首个携带守卫 A（installStdioErrorGuard）与 spawn 期文件 stderr 的 holder 版本。更早
 * 的 holder 在升级渡口被新 main 接管后，stderr 管道读端随旧 main 一起消失，首个未守卫
 * 的 stderr 写即 EPIPE exit 1（不走 beginShutdown：pid/socket 残留 + 渡口内全部 pi 失
 * 去宿主）。版本门是过渡窗的正面解：不达标不接管，走既有 killStaleHolder 链后 fresh
 * 启动（全量重启 pi 一次 = 已确认的过渡窗代价）。
 *
 * 比较规则（api.md 配置节契约）：major.minor.patch 三段数值逐段比较；预发布段视为低
 * 于同三段正式版；不可解析（含 holder 缺 TAIJI_APP_VERSION 时的 'unknown'）= 不可接管。
 */
export const MIN_ADOPTABLE_HOLDER_VERSION = '0.13.15'

// 预发布段字符集按 semver spec（字母数字连字符的点分 identifier）；三段禁前导零
//（semver 规范：'01' 非合法段）——前导零形态按「不可解析 = 不可接管」fail-closed。
const VERSION_SEGMENT = '(0|[1-9][0-9]*)'
const VERSION_PATTERN = new RegExp(`^${VERSION_SEGMENT}[.]${VERSION_SEGMENT}[.]${VERSION_SEGMENT}(?:-([0-9A-Za-z-]+(?:[.][0-9A-Za-z-]+)*))?$`)

function parseVersion(version: unknown): { major: number; minor: number; patch: number; prerelease: string[] | null } | null {
  if (typeof version !== 'string') return null
  const match = VERSION_PATTERN.exec(version.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    // null = 正式版；否则点分预发布 identifier 序列（semver 规则）。
    prerelease: match[4] === undefined ? null : match[4].split('.'),
  }
}

/** semver 预发布 identifier 比较的负零正：数字段数值比；数字段低于字母段；字母段 ASCII 序。 */
function comparePrereleaseIdentifier(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) {
    const an = Number(a)
    const bn = Number(b)
    return an === bn ? 0 : an < bn ? -1 : 1
  }
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a === b ? 0 : a < b ? -1 : 1
}

function compareParsed(
  a: { major: number; minor: number; patch: number; prerelease: string[] | null },
  b: { major: number; minor: number; patch: number; prerelease: string[] | null },
): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  // 三段相等时：正式版 > 预发布版；两个预发布按 identifier 序（semver 规则）。
  if (a.prerelease === null && b.prerelease === null) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  const shared = Math.min(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < shared; i++) {
    const order = comparePrereleaseIdentifier(a.prerelease[i] as string, b.prerelease[i] as string)
    if (order !== 0) return order
  }
  // 前缀相等的两个预发布：identifier 更多的一版更高（1.0.0-alpha < 1.0.0-alpha.1）。
  return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length < b.prerelease.length ? -1 : 1
}

/**
 * 渡口接管门（唯一消费点 = disposeHolderAtStartup 的 hello 之后、attach 之前）：缺失 /
 * 不可解析 / 低于地板 → false（拒绝接管 → onRejected + notifyRejected('holder-version-unsupported')
 * → 既有 killStaleHolder 链 → fresh 启动）。
 */
export function isHolderAdoptable(version: unknown): boolean {
  const parsed = parseVersion(version)
  const floor = parseVersion(MIN_ADOPTABLE_HOLDER_VERSION)
  if (!parsed || !floor) return false
  return compareParsed(parsed, floor) >= 0
}
