/**
 * git 路径相对化纯函数（mobile-v3 P0 枝 3，design G8 / R-03 / R-②-2）。
 *
 * 调 git.diff / file.read 前把绝对 input.path 相对 session cwd——git.diff 守门是词法
 * 判定无 realpath 归一（runtime path-utils），macOS tmpdir symlink 形态（/var/… vs
 * /private/var/…）的绝对路径会误拒 path_not_allowed；相对化后命中词法前缀即直通。
 * 桌面同源 = useDetailPane gitPathOf（resolvePreviewPath(cwd, path).relative）同语义。
 *
 * 零依赖纯函数（不 import renderer lib/path-utils——mobile 壳不经 renderer）。
 */

/** 判断路径是否为绝对路径（Unix / ~ / Windows 盘符；与桌面 isAbsolutePath 同口径） */
function isAbsoluteLike(path: string): boolean {
  return path.startsWith('/') || path.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(path)
}

/**
 * cwd 内绝对路径 → 相对；已是相对或 cwd 外原样返回。
 *
 * 不产 `..` 穿越：前缀不命中（cwd 外 / symlink 形态词法错位）时保持原样交由下游
 * 守门 reject → file.read 兜底（canonicalize 归一可命中物理形态），不自行拼相对跳级。
 */
export function relativeToCwd(cwd: string, path: string): string {
  if (path === '' || cwd === '') return path
  if (!isAbsoluteLike(path)) return path
  const normalizedCwd = cwd.replace(/\\/g, '/')
  const normalizedPath = path.replace(/\\/g, '/')
  const prefix = normalizedCwd.endsWith('/') ? normalizedCwd : `${normalizedCwd}/`
  return normalizedPath.startsWith(prefix) ? normalizedPath.slice(prefix.length) : path
}

/**
 * 变更集白名单匹配（design G10 分流处）：入参路径与条目路径两侧相对化后精确比对。
 * 入参相对（变更集卡文件行 / 卡头 / .md-filepath）恒等于条目形态；入参绝对（Markdown
 * ④路相对 href 经 resolveHrefPath 的绝对形态）相对化后比对。不命中返回 false——
 * 调用方不开 Sheet（spec §10.10「无变更集的文件链接保持普通文本，不造空 Sheet」）。
 */
/**
 * 路径集合形态的白名单匹配（同 isChangesetPath，入参为已平铺的变更集路径集合）。
 * 集合口径必须与 changeset-markdown-env 的链接化白名单一致（同源 = 全部消息
 * fileChanges 平铺）——env 链接化了的路径点击时必须命中，否则渲染成链接却点不开
 * = 假入口（spec §10.10 反面条款）。
 */
export function isChangesetPathIn(cwd: string, filePath: string, paths: readonly string[]): boolean {
  const target = relativeToCwd(cwd, filePath)
  return paths.includes(target)
}
