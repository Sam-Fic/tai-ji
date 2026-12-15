/**
 * changeset-versionable.mjs —— changeset 声明包合法性判定（唯一判定源）。
 *
 * 「哪些包可被 .changeset/*.md frontmatter 声明」与 changesets 的 shouldSkipPackage
 * 语义对齐：private 包或 .changeset/config.json ignore 清单内的包不可声明。对 private
 * 包的声明永不生效——纯 private 声明被 `changeset version` 静默跳过（文件永久残留），
 * 与发布包混合声明则阻断 version（assemble-release-plan throw）。
 *
 * 消费方：.githooks/check_changeset_packages.mjs（pre-commit，staged 文件）与
 * scripts/changeset-check.mjs（Gate-1a.5 / dev-merge gates，磁盘全量）。禁止在消费方
 * 复制判定逻辑。包枚举消费方（check-version-changes.sh / apply-version.sh /
 * changeset-check 方向①）已全部收敛到 scripts/versionable-packages.mjs 单一出口，
 * 无平行实现需连带核对。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getPackagesSync } from '@manypkg/get-packages'

/** frontmatter 内一条声明：包名 + 版本档位。 */
export function parseChangesetFrontmatter(text) {
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') return []
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---')
  if (end === -1) return []
  const out = []
  for (const line of lines.slice(1, end)) {
    // 带引号（'@taiji/shared': minor）与无引号（pkg: patch）两种格式；bump 档位限定
    // patch|minor|major，防止把 frontmatter 里其他键（如未来新增的元数据键）当包名
    const m = line.match(/^\s*['"]?([A-Za-z0-9@][A-Za-z0-9@/._-]*)['"]?\s*:\s*(patch|minor|major)\s*$/)
    if (m) out.push({ name: m[1], bumpType: m[2] })
  }
  return out
}

/**
 * root 下的包全景 → 判定输入。包发现经 @manypkg/get-packages（changesets 同源机制），
 * 包存在性与 private 状态与工具自身看到的一致，workspace 定义变化自动跟随。
 * 同步 API（getPackagesSync）：调用方（pre-commit / Gate-1a.5）与既有 runCheck 测试
 * 均为同步链，保持零 await 侵入。
 */
export function loadPackageRegistry(root) {
  const { packages } = getPackagesSync(root)
  const byName = new Map()
  for (const pkg of packages) {
    byName.set(pkg.packageJson.name, { private: !!pkg.packageJson.private, dir: pkg.dir })
  }
  let ignore = []
  try {
    const config = JSON.parse(readFileSync(join(root, '.changeset', 'config.json'), 'utf-8'))
    ignore = Array.isArray(config.ignore) ? config.ignore : []
  } catch {
    // config 缺失/非法 = 无 ignore 清单，private 判定照常
  }
  return { byName, ignoreSet: new Set(ignore) }
}

/**
 * 声明包名清单 → 无效声明子集。三种无效形态：
 * ① 幽灵名（声明名 ∉ registry.byName）：指向全仓不存在的包——实际包名 typo、已删包
 *    或同名包从未存在。声明确实永不生效（version 阶段无处可写），但与 private 不同，
 *    它通常意味着声明者想写的真实包被漏发——必须拦在 pre-commit/Gate-1a.5 而不是
 *    等 check-version-changes.sh 的 WARN（那是 merge 阶段 4N 的提示性输出，拦不住）。
 * ② private 包声明：永不生效——纯 private 声明被 version 静默跳过（文件永久残留），
 *    与发布包混合声明则阻断 version（assemble-release-plan throw）。
 * ③ ignore 清单内包声明：changesets shouldSkipPackage 同语义跳过。
 */
export function findUnversionable(declaredNames, registry) {
  return declaredNames.filter((name) => {
    const pkg = registry.byName.get(name)
    return !pkg || pkg.private || registry.ignoreSet.has(name)
  })
}
