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
 *
 * 比较实现复用 workspace 既有依赖 compare-versions（main 进程同源消费，不另写第二套
 * semver 解析/比较）。两处语义差异及处置：
 *   1. 准入必须用 `validateStrict` 而非 `validate`：`validate` 是宽松形态（v6.1.1 实测
 *      接受 '1.2' / '01.13.15' / 'v0.13.15'），自报畸形版本会被折算成 1.2.0 / 1.13.15
 *      从而误判过线；`validateStrict` 是 semver 严格语法（三段必填、三段与数字预发布
 *      identifier 禁前导零），不合法即 fail-closed 拒绝接管。
 *   2. `compare` 的 prerelease identifier 比较对纯数字行 parseInt、对 'x'/'X' 按通配符
 *      判等，与 semver 的 identifier 序有出入——本门只与正式版地板比较（地板恒为无预发布
 *      段的三段版本，机器检查见 holder-pure.test.ts「版本地板与发布步序对拍」）：任一侧
 *      无预发布段时 compareVersions 直接以正式版 > 预发布版裁定，不走 identifier 逐段比，
 *      该差异不可达。
 */
import { compare, validateStrict } from 'compare-versions'

export const MIN_ADOPTABLE_HOLDER_VERSION = '0.13.15'

/**
 * 渡口接管门（唯一消费点 = disposeHolderAtStartup 的 hello 之后、attach 之前）：缺失 /
 * 不可解析 / 低于地板 → false（拒绝接管 → onRejected + notifyRejected('holder-version-unsupported')
 * → 既有 killStaleHolder 链 → fresh 启动）。
 */
export function isHolderAdoptable(version: unknown): boolean {
  if (typeof version !== 'string') return false
  const trimmed = version.trim()
  if (!validateStrict(trimmed)) return false
  return compare(trimmed, MIN_ADOPTABLE_HOLDER_VERSION, '>=')
}
