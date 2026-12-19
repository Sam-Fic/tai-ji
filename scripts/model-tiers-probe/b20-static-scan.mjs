// B20：写方唯一与 pi 零改动的静态扫描（轻量）。
// ① 写方唯一（design 表六）：extensions 各包 src 与 packages/subagent-core/src 内
//    没有「档位文件名的写调用」——写函数名（writeFileSync / writeFile / atomicWrite /
//    renameSync / append* / createWriteStream / writeSync）与档位文件名标识
//   （model-tiers.json 字面量 / MODEL_TIERS_FILENAME 常量）同文件出现 = 0。
//    runtime 是唯一写方（运行时写路径枝交付），不在扫描范围。
// ② pi 零改动（裁决记录 7：不注册虚拟模型）：model-tiers 域内零 registerVirtualModel
//    调用。判定 = 文件含 registerVirtualModel 调用形态（\bregisterVirtualModel\s*\()，
//    且满足其一即违规：(a) 文件同时出现 model-tiers 域标识（model-tiers / MODEL_TIERS /
//    ModelTier / modelTier / resolveTierRef / expandTierRef）；(b) 文件在
//    provider-aggregation 包之外。provider-aggregation 自己的聚合路由注册是既有机制
//   （design F21 / fact-check AG1 依赖它），不属 model-tiers 域，不算违规。
// 预期 contains：RESULT fail=0 / WRITERS_OUTSIDE_RUNTIME=0 / VIRTUAL_MODEL_REGS=0
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Probe, repoRoot } from './harness.mjs'

const probe = new Probe()
const ROOT = repoRoot()
const SRC_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.jsx'])

/** 递归收集 dir 下全部源码文件（返回绝对路径数组；dir 不存在返回空）。 */
function collectSrcFiles(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) collectSrcFiles(p, out)
    else if (SRC_EXTS.has(e.name.slice(e.name.lastIndexOf('.')))) out.push(p)
  }
  return out
}

/** 扩展组（taiji / universal / shared）下每个包的 src 根；不存在自动跳过。 */
function extensionSrcRoots() {
  const roots = []
  for (const group of ['extensions/taiji', 'extensions/universal', 'extensions/shared']) {
    let pkgs
    try {
      pkgs = readdirSync(join(ROOT, group), { withFileTypes: true })
    } catch {
      continue
    }
    for (const p of pkgs) {
      if (!p.isDirectory()) continue
      const src = join(ROOT, group, p.name, 'src')
      try {
        statSync(src).isDirectory()
        roots.push(src)
      } catch {}
    }
  }
  return roots
}

/** 剥除块注释与行注释（扫描在剥后文本上进行——注释里的 API 名/文件名不是代码）。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
}

/** 剥除单双引号与模板字符串字面量（字符串里的 API 调用形态是文本断言不是调用）。 */
function stripStrings(text) {
  return text
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
}

const SRC_CACHE = new Map()
function loadStripped(f, stripStr) {
  const hit = SRC_CACHE.get(f)
  if (hit) return hit
  let raw = ''
  try {
    raw = readFileSync(f, 'utf-8')
  } catch {}
  const noComments = stripComments(raw)
  const text = stripStr ? stripStrings(noComments) : noComments
  SRC_CACHE.set(f, text)
  return text
}

// ① 写方唯一扫描 ------------------------------------------------------------
// 文件名标识不过字符串剥除（写调用 join(dir, 'model-tiers.json') 的文件名字面量
// 恰在字符串里，剥除会漏检）；写函数名经注释剥除防注释提及误报。
const FILENAME_RE = /model-tiers\.json|MODEL_TIERS_FILENAME/
const WRITE_RE =
  /\bwriteFileSync\s*\(|\bwriteFile\s*\(|\batomicWrite\s*\(|\brenameSync\s*\(|\bappendFileSync\s*\(|\bappendFile\s*\(|\bcreateWriteStream\s*\(|\bwriteSync\s*\(/

const writerRoots = [...extensionSrcRoots(), join(ROOT, 'packages/subagent-core/src')]
const writerFiles = writerRoots.flatMap((r) => collectSrcFiles(r))
const writerViolations = writerFiles.filter((f) => {
  const text = loadStripped(f, false)
  return FILENAME_RE.test(text) && WRITE_RE.test(text)
})
probe.assert(
  'WRITERS_OUTSIDE_RUNTIME',
  writerViolations.length === 0,
  `WRITERS_OUTSIDE_RUNTIME=${writerViolations.length} scannedFiles=${writerFiles.length}${writerViolations.length > 0 ? ` files=${JSON.stringify(writerViolations.map((f) => f.slice(ROOT.length + 1)))}` : ''}`,
)

// ② registerVirtualModel 调用扫描 --------------------------------------------
const CALL_RE = /\bregisterVirtualModel\s*\(/
const TIER_DOMAIN_RE = /model-tiers|MODEL_TIERS|modelTier|ModelTier|resolveTierRef|expandTierRef/

const virtualRoots = [
  ...extensionSrcRoots(),
  ...readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(ROOT, 'packages', e.name, 'src'))
    .filter((src) => {
      try {
        return statSync(src).isDirectory()
      } catch {
        return false
      }
    }),
]
const isProviderAggregation = (f) => f.includes(join('extensions', 'universal', 'provider-aggregation'))
const virtualFiles = virtualRoots.flatMap((r) => collectSrcFiles(r))
// 调用形态判定在注释 + 字符串剥除后进行：runtime 的 pi-semantics 探针测试以字符串
// 断言 pi dist 源文本（'registerVirtualModel(definition)' 等），未剥除会误判为调用。
const virtualViolations = virtualFiles.filter((f) => {
  const text = loadStripped(f, true)
  if (!CALL_RE.test(text)) return false
  return TIER_DOMAIN_RE.test(text) || !isProviderAggregation(f)
})
probe.assert(
  'VIRTUAL_MODEL_REGS',
  virtualViolations.length === 0,
  `VIRTUAL_MODEL_REGS=${virtualViolations.length} scannedFiles=${virtualFiles.length}${virtualViolations.length > 0 ? ` files=${JSON.stringify(virtualViolations.map((f) => f.slice(ROOT.length + 1)))}` : ''}`,
)

// ② 旁证：model-tiers 四个特性面（extension-protocol / subagent-core /
// subagent-workflow / session-manager）src 内零 registerVirtualModel 调用形态。
const FEATURE_SURFACE_RE = CALL_RE
const featureSurfaces = [
  join(ROOT, 'packages/extension-protocol/src'),
  join(ROOT, 'packages/subagent-core/src'),
  join(ROOT, 'extensions/universal/subagent-workflow/src'),
  join(ROOT, 'extensions/universal/session-manager/src'),
]
const featureFiles = featureSurfaces.flatMap((r) => collectSrcFiles(r))
const featureViolations = featureFiles.filter((f) => {
  const text = loadStripped(f, true)
  return FEATURE_SURFACE_RE.test(text)
})
probe.assert(
  'FEATURE_SURFACE_REGS',
  featureViolations.length === 0,
  `FEATURE_SURFACE_REGS=0 observed=${featureViolations.length}${featureViolations.length > 0 ? ` files=${JSON.stringify(featureViolations.map((f) => f.slice(ROOT.length + 1)))}` : ''}`,
)

// RESULT 尾行 + 退出码（与 harness 约定一致；acceptance contains:RESULT fail=0）
process.exitCode = probe.finish()
