/**
 * provider-instances 阴性静态扫描的命令行入口与导出面（acceptance L1 / L2 / L3 共用）。
 *
 * 守护的不变量（provider-instances 设计开关表 R7 / R8 / 方案骨架第 1 条）：
 *   - 实例条目不落 pi 自有文件：models.json 恒只有官方一组，auth.json 无实例凭据条目；
 *   - provider-instances.json 只有 runtime ProviderInstancesStore 一个写方，extensions/ 侧只读。
 * 扫描对象是源码的写路径形态，与运行时输入无关；性质是回归防线——把实例写进 pi 文件的
 * 代码一落盘即红，不是运行时强制。
 *
 * 三条扫描各答一问：
 *   - L1 / L2（scanPiFileWrites，实现在 pi-file-write-scan.mjs）：runtime 生产代码里，有没有
 *     一个函数既处理实例数据、又调用 models.json / auth.json 的写入入口？有 = 实例写分支。
 *   - L3（scanSingleWriter，实现在 single-writer-scan.mjs）：引用 provider-instances.json 路径的
 *     生产文件是否全部在角色登记表内、写方是否只有一个、组合根是否只把路径喂给写方构造器、
 *     extensions/ 侧引用者是否零写入调用且路径不出读侧模块。
 *
 * 判定用 TypeScript 语法级 AST（同 scripts/check-cross-process-literals.mjs 惯例，不建类型
 * 检查器程序）：注释里的提及不是代码，字符串与标识符按节点取，行级正则的注释误伤在这里
 * 结构性不存在。
 *
 * 命令行入口的文件集与输出端可注入——内存夹具即可驱动，不依赖工作区状态；缺省读仓库。
 * 每次运行先过金丝雀自检（内建违规样本必须被检出、合法样本必须零违规），再扫真实代码——阴性结论
 * 附带检测器灵敏度的证据。退出码：0 通过 / 1 发现违规 / 2 扫描器自身故障（参数错误、依赖缺失、
 * 金丝雀自检不通过、零文件、检测器漂移）。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSourceSet, listProductionSourceFiles, messageOf } from './source-ast.mjs'
import { PI_FILE_WRITE_ENTRIES, scanPiFileWrites, detectorDrift, piFileWriteCanaryProblems } from './pi-file-write-scan.mjs'
import { PATH_ROLE_REGISTRY, scanSingleWriter, singleWriterCanaryProblems } from './single-writer-scan.mjs'

export {
  isSourceFile, isTestFile, isProductionSource, isTemplateFile, listProductionSourceFiles, readSourceSet,
} from './source-ast.mjs'
export { PI_FILE_WRITE_ENTRIES, scanPiFileWrites, detectorDrift, piFileWriteCanaryProblems } from './pi-file-write-scan.mjs'
export {
  INSTANCES_PATH_SYMBOLS, isPathLiteral, PATH_ROLE_REGISTRY, WRITER_CLASS_NAME,
  EXTENSION_FEED_PACKAGE_PREFIX, scanSingleWriter, singleWriterCanaryProblems, countTextPathReferences,
} from './single-writer-scan.mjs'

// ─── 命令行入口 ─────────────────────────────────────────────────────────────

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))
/** 仓库根 = 本文件上跳三级（scripts/provider-instances/lib/）。 */
export const REPO_ROOT = path.resolve(LIB_DIR, '..', '..', '..')

/** L1 / L2 扫描范围：runtime 生产代码（pi 文件写入入口的全部调用方都在这里）。 */
export const PI_FILES_SCAN_REL = 'packages/runtime/src'

/** L3 扫描范围：一方产品源码所在的三个顶层目录（取其 src 段下的生产源码）。 */
export const SINGLE_WRITER_SCAN_ROOTS = Object.freeze(['packages', 'apps', 'extensions'])

/** L3 的文件集：三个顶层目录下路径含 src 段的生产源码。 */
export function listSingleWriterScanFiles() {
  const out = []
  for (const root of SINGLE_WRITER_SCAN_ROOTS) {
    const rels = listProductionSourceFiles(path.join(REPO_ROOT, root), REPO_ROOT)
    out.push(...rels.filter(rel => /(^|\/)src\//.test(rel)))
  }
  return out.sort()
}

function defaultIo() {
  return { out: line => console.log(line), err: line => console.error(line) }
}

/** 扫描对象有语法错误时出声：语法树不完整的文件，没解析出来的调用点等于没扫到；调用方按 2 退出。 */
function reportParseProblems(io, tag, parseProblems) {
  if (parseProblems.length === 0) return
  const files = [...new Set(parseProblems.map(p => p.file))]
  io.err(`[${tag}] 扫描对象存在语法错误（${files.length} 个文件），这些文件的结论不可信：`)
  for (const p of parseProblems) io.err(`  ！${p.file}:${p.line}  ${p.message}`)
  io.err('恢复动作：修复这些文件的语法错误后重跑（常见于合并冲突残留或未写完的代码）。')
}

/** 金丝雀自检不通过时的报错与退出码（扫描器自身失效 = 2，与违规的 1 区分开）。 */
function reportCanaryFailure(io, tag, problems, recovery) {
  io.err(`[${tag}] 扫描器失效：内建样本自检不通过，任何结论都不可信：`)
  for (const problem of problems) io.err(`  ！${problem}`)
  io.err(`恢复动作：${recovery}`)
  return 2
}

function parseCheckArg(args) {
  let value = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check' && i + 1 < args.length) value = args[i + 1]
    else if (args[i].startsWith('--check=')) value = args[i].slice('--check='.length)
  }
  return value !== null && value in PI_FILE_WRITE_ENTRIES ? value : null
}

/**
 * L1 / L2 命令行。deps 可注入文件集与输出端（夹具 / 工具复用）；缺省读仓库 runtime 生产代码。
 * 退出码：0 通过 / 1 发现实例写分支 / 2 扫描器自身故障（参数错误、依赖缺失、零文件、检测器漂移）。
 */
export function runPiFilesCleanCli(args, deps = {}) {
  const io = deps.io ?? defaultIo()
  const check = parseCheckArg(args)
  if (check === null) {
    io.err('[pi-files-clean] 用法：node scripts/provider-instances/static-pi-files-clean.mjs --check <models|auth>')
    return 2
  }
  const canary = piFileWriteCanaryProblems(check)
  if (canary.length > 0) {
    return reportCanaryFailure(io, 'pi-files-clean', canary, '检测器逻辑改动后，先让 scripts/provider-instances/lib/pi-file-write-scan.mjs 的金丝雀自检恢复通过，再重跑。')
  }
  const spec = PI_FILE_WRITE_ENTRIES[check]
  const files = deps.files ?? readSourceSet(REPO_ROOT, listProductionSourceFiles(path.join(REPO_ROOT, PI_FILES_SCAN_REL), REPO_ROOT))
  if (files.length === 0) {
    io.err(`[pi-files-clean] 扫描范围内没有生产代码文件（${PI_FILES_SCAN_REL}）——扫描器看不到代码，结论不可信`)
    return 2
  }
  let result
  try {
    result = scanPiFileWrites(files, check)
  } catch (err) {
    io.err(`[pi-files-clean] 扫描器故障：${messageOf(err)}`)
    return 2
  }
  reportParseProblems(io, 'pi-files-clean', result.parseProblems)
  if (result.violations.length > 0) {
    io.err(`[pi-files-clean] ${spec.label} 阴性扫描不通过：${result.violations.length} 处写入入口位于实例处理单元内`)
    for (const v of result.violations) {
      const what = v.via === null
        ? `写入入口 ${v.sink}() 在实例处理单元 ${v.unit} 内`
        : `实例处理单元 ${v.unit} 调用本文件函数 ${v.via}()，经它到达写入入口（${v.sink}）`
      io.err(`  ✗ ${v.file}:${v.line}:${v.column}  ${what}（实例读取证据：${v.evidence.join('、')}）`)
    }
    io.err('')
    io.err('恢复动作：实例定义与凭据只落 provider-instances.json（runtime ProviderInstancesStore 是唯一写方），')
    io.err('经实例编排入口（createProviderInstance 等）写入；确属非实例数据的写入，拆到不处理实例的独立函数后再调用写入入口。')
    return 1
  }
  if (result.parseProblems.length > 0) return 2
  const drift = detectorDrift(result)
  if (drift.length > 0) {
    io.err('[pi-files-clean] 扫描器漂移（未发现违规，但检测器看不到登记的符号，通过结论不可信）：')
    for (const d of drift) io.err(`  ！${d}`)
    io.err('恢复动作：写入口 / 实例读通道 / 实例编排入口改名后，同步 scripts/provider-instances/lib/pi-file-write-scan.mjs 的登记表。')
    return 2
  }
  const hits = Object.entries(result.stats.sinkHits).map(([name, n]) => `${name} ${n}`).join(' / ')
  const sinkTotal = Object.values(result.stats.sinkHits).reduce((a, b) => a + b, 0)
  io.out(`[pi-files-clean] ${spec.sentinel}：${result.stats.fileCount} 个生产文件，${spec.label} 写入入口调用点 ${sinkTotal} 处（${hits}），实例处理单元 ${result.stats.instanceUnitCount} 个，零单元调用写入入口`)
  return 0
}

/**
 * L3 命令行。deps 可注入文件集 / 登记表 / 输出端（夹具 / 工具复用）；缺省读仓库三个顶层目录的 src 段。
 * 退出码：0 通过 / 1 违规 / 2 扫描器自身故障。
 */
export function runSingleWriterCli(args, deps = {}) {
  const io = deps.io ?? defaultIo()
  if (args.length > 0) {
    io.err('[single-writer] 本检查不接受参数')
    return 2
  }
  const canary = singleWriterCanaryProblems()
  if (canary.length > 0) {
    return reportCanaryFailure(io, 'single-writer', canary, '检测器逻辑改动后，先让 scripts/provider-instances/lib/single-writer-scan.mjs 的金丝雀自检恢复通过，再重跑。')
  }
  const registry = deps.registry ?? PATH_ROLE_REGISTRY
  const files = deps.files ?? readSourceSet(REPO_ROOT, listSingleWriterScanFiles())
  if (files.length === 0) {
    io.err('[single-writer] 扫描范围内没有生产代码文件——扫描器看不到代码，结论不可信')
    return 2
  }
  let result
  try {
    result = scanSingleWriter(files, registry)
  } catch (err) {
    io.err(`[single-writer] 扫描器故障：${messageOf(err)}`)
    return 2
  }
  reportParseProblems(io, 'single-writer', result.parseProblems)
  if (result.violations.length > 0) {
    io.err(`[single-writer] 存储单源检查不通过：${result.violations.length} 处违规`)
    for (const v of result.violations) io.err(`  ✗ [${v.rule}] ${v.file}${v.line === undefined ? '' : `:${v.line}`}：${v.detail}`)
    io.err('')
    io.err('恢复动作：provider-instances.json 只由 runtime ProviderInstancesStore 写；新引用者先定性角色')
    io.err('（定义 / 写方 / 组合根 / 读侧）并登记进 scripts/provider-instances/lib/single-writer-scan.mjs 的 PATH_ROLE_REGISTRY；')
    io.err('extensions/ 侧只读——读侧文件不得出现 fs 变更调用或子进程调用，路径只进读原语 / 本文件函数 / 日志行，')
    io.err('且读侧须位于 provider-live-sync 包内。')
    return 1
  }
  if (result.parseProblems.length > 0) return 2
  const writerRel = Object.entries(registry).find(([, entry]) => entry.role === 'writer')?.[0] ?? '(无)'
  const referencing = result.references.map(r => registry[r.rel]?.role ?? '?').join('、')
  io.out(`[single-writer] single-writer-ok：${files.length} 个生产文件；provider-instances.json 路径引用者 ${result.references.length} 个（${referencing}）；唯一写方 ${writerRel}（路径经构造器注入）；extensions/ 侧零变更调用`)
  return 0
}
