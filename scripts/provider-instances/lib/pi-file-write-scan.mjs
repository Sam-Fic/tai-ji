/**
 * L1 / L2 判定核心：runtime 生产代码里，有没有一个函数既处理实例数据、又调用 models.json /
 * auth.json 的写入入口——有就是实例写分支。守护的不变量 = provider-instances 设计开关表
 * R7 / R8：实例条目不落 pi 自有文件（models.json 恒只有官方一组，auth.json 无实例凭据条目）。
 * 扫描对象是源码的写路径形态，与运行时输入无关；性质是回归防线，不是运行时强制。
 * 命令行入口与三条扫描的总览见同目录 pi-files-hygiene-scan.mjs 头注释。
 *
 * 输入文件集合（仓库相对路径 + 源文本），输出违规清单与统计；纯计算、零 fs。
 */
import {
  loadTypeScript, parseSource, parseProblemsOf, calleeOf, receiverEndName, positionOf,
  identifierAtName, boundIdentifiers, isNamePosition,
} from './source-ast.mjs'

// ─── L1 / L2：pi 文件写入入口 × 实例处理单元 ─────────────────────────────────

/**
 * pi 自有文件的「物化写入入口」登记表。每条写入口都会在文件里新增或覆盖一个以 provider id
 * 为键的条目；只删键的入口（AuthStorage.remove / configStore.removeProvider）不在表内——
 * 删除链清理残留条目是设计规定的动作（api.md 删除链步骤 ②），不产生条目，不违反不变量。
 * 名字零调用点 = 写入口改名后未同步本表，命令行入口按扫描器漂移报错（不是通过）。
 */
export const PI_FILE_WRITE_ENTRIES = Object.freeze({
  models: Object.freeze({
    label: 'models.json',
    sentinel: 'models-json-clean',
    // writeModels = 全量覆写入口；upsertProvider = 按 id upsert（模块函数与 IConfigStore 成员同名）；setProvider = 设置页新建 / 更新 provider 的防线载体
    names: Object.freeze(['writeModels', 'upsertProvider', 'setProvider']),
    receiverGated: Object.freeze([]),
  }),
  auth: Object.freeze({
    label: 'auth.json',
    sentinel: 'auth-json-clean',
    // saveCredential = CredentialWriter 唯一写通道；applyProviderCredentials = setProvider 内的凭据落盘载体；setProvider = 同 models 行（catalog 凭据经它写 auth.json）
    names: Object.freeze(['saveCredential', 'applyProviderCredentials', 'setProvider']),
    // 方法名太通用（set），只认接收者名为 authStorage 的成员调用
    receiverGated: Object.freeze([{ name: 'set', receiver: 'authStorage' }]),
  }),
})

/** 实例清单读通道的方法名（ProviderInstancesStore 与各读侧注入点同名；runtime 生产代码内这两个名字只属实例读通道）。 */
const INSTANCE_READ_METHODS = new Set(['listSync', 'getSync'])

/** 实例 CRUD 编排入口名：调用它们的函数在处理实例，即使函数体内不直接出现实例数据。 */
const INSTANCE_ORCHESTRATION_CALLS = new Set([
  'createProviderInstance',
  'updateProviderInstance',
  'setProviderInstanceEnabled',
  'deleteProviderInstance',
])

/** 出现在类型标注里即表示该值是实例 / 实例存储 / 实例编排依赖的类型名（按标识符精确比对，近形名不算）。 */
const INSTANCE_TYPE_NAMES = new Set(['ProviderInstance', 'ProviderInstancesStore', 'ProviderInstancesServiceDeps'])

/** 实例专属字段名（ProviderInstance.instanceOf；其他类型没有同名字段）。 */
const INSTANCE_FIELD_NAME = 'instanceOf'

/**
 * 解析失败的文件用的文本级筛子：原文里出现任何本检查关心的符号（两项检查的写入入口、实例读通道、
 * 编排入口、实例类型名、实例字段）才上报解析问题——语法树不完整时这些符号无法定性；不含这些
 * 符号的文件与本检查无关，解析失败不构成「结论不可信」。
 */
const RELEVANT_TEXT_RE = new RegExp([
  ...Object.values(PI_FILE_WRITE_ENTRIES).flatMap(spec => [...spec.names, ...spec.receiverGated.map(gated => gated.name)]),
  ...INSTANCE_READ_METHODS, ...INSTANCE_ORCHESTRATION_CALLS, ...INSTANCE_TYPE_NAMES, INSTANCE_FIELD_NAME,
].join('|'))

function classifySink(ts, call, spec) {
  const callee = calleeOf(ts, call)
  if (callee === null) return null
  if (spec.names.includes(callee.name)) return callee.name
  for (const gated of spec.receiverGated) {
    if (callee.name === gated.name && callee.receiver !== null && receiverEndName(ts, callee.receiver) === gated.receiver) {
      return `${gated.receiver}.${gated.name}`
    }
  }
  return null
}

/** 分析单元的容器：具名函数、方法、访问器、构造器，以及赋给变量 / 类属性的箭头函数与函数表达式。 */
function isUnitContainer(ts, node) {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isConstructorDeclaration(node)) return true
  if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.initializer !== undefined
    && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
    return true
  }
  return false
}

/** 单元的分析范围：变量 / 属性声明取其初始化的函数（参数与函数体），其余取容器节点本身。 */
function unitRegion(ts, unit) {
  return ts.isVariableDeclaration(unit) || ts.isPropertyDeclaration(unit) ? unit.initializer : unit
}

function unitLabel(ts, sf, unit) {
  if (unit === null) return '(模块顶层)'
  const at = positionOf(ts, sf, unit).line
  const name = ts.isFunctionDeclaration(unit) ? identifierAtName(ts, unit.name) : ts.isConstructorDeclaration(unit) ? 'constructor' : identifierAtName(ts, unit.name)
  return name === null ? `<匿名函数>@${at}` : `${name}@${at}`
}

function typeNodeMentionsInstance(ts, typeNode) {
  let hit = false
  const visit = (node) => {
    if (hit) return
    if (ts.isIdentifier(node) && INSTANCE_TYPE_NAMES.has(node.text)) {
      hit = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(typeNode)
  return hit
}

/** 文件内全部「类型标注含实例类型名」的变量与参数名（名级登记：嵌套单元引用外层实例变量时同样算实例读取）。 */
function collectInstanceTypedNames(ts, sf) {
  const names = new Set()
  const visit = (node) => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.type !== undefined && typeNodeMentionsInstance(ts, node.type)) {
      for (const name of boundIdentifiers(ts, node.name)) names.add(name)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

function propertyNameText(ts, node) {
  if (ts.isPropertyAccessExpression(node) || ts.isPropertyAssignment(node)) return identifierAtName(ts, node.name)
  if (ts.isShorthandPropertyAssignment(node)) return node.name.text
  return null
}

/**
 * 收集一个节点上的「实例读取」证据。五种形态都是值级处理实例数据；类型别名声明、注释
 * 文本、联合类型里的 'instances' 字面量都不算：
 *   read:<方法>            实例清单读通道调用（X.listSync() / X.getSync(id)）
 *   orchestration:<入口>   实例 CRUD 编排入口调用
 *   decl:instance-typed    声明了实例类型的变量 / 参数
 *   ref:instance-typed     引用文件内某处声明为实例类型的变量
 *   field:instanceOf       读 / 写 instanceOf 字段
 */
function collectInstanceEvidence(ts, node, typedNames, out) {
  if (ts.isCallExpression(node)) return collectCallEvidence(ts, node, out)
  if (ts.isVariableDeclaration(node) || ts.isParameter(node)) return collectDeclEvidence(ts, node, out)
  if (ts.isPropertyAccessExpression(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    if (propertyNameText(ts, node) === INSTANCE_FIELD_NAME) out.add('field:instanceOf')
    return
  }
  if (ts.isIdentifier(node) && typedNames.has(node.text) && !isNamePosition(ts, node)) out.add('ref:instance-typed')
}

/** 调用证据：实例读取方法（成员调用）与编排入口调用名。 */
function collectCallEvidence(ts, node, out) {
  const callee = calleeOf(ts, node)
  if (callee === null) return
  if (callee.receiver !== null && INSTANCE_READ_METHODS.has(callee.name)) out.add(`read:${callee.name}`)
  if (INSTANCE_ORCHESTRATION_CALLS.has(callee.name)) out.add(`orchestration:${callee.name}`)
}

/** 声明证据：带类型注解的变量 / 参数，类型提到实例类型。 */
function collectDeclEvidence(ts, node, out) {
  if (node.type !== undefined && typeNodeMentionsInstance(ts, node.type)) out.add('decl:instance-typed')
}

/** 文件内全部单元：模块顶层（null）+ 每个单元容器（嵌套单元各自成单元）。 */
function collectUnits(ts, sf) {
  const units = [null]
  const visit = (node) => {
    if (isUnitContainer(ts, node)) units.push(node)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return units
}

/** 本文件函数调用名：标识符调用 `f()` 与 `this.m()` 成员调用（按名找本文件的同名函数 / 方法单元）。 */
function localCallName(ts, call) {
  const callee = calleeOf(ts, call)
  if (callee === null) return null
  if (callee.receiver === null) return callee.name
  return callee.receiver.kind === ts.SyntaxKind.ThisKeyword ? callee.name : null
}

/** 单元名：函数声明 / 方法 / 访问器 / 变量箭头函数取其名字，构造器为 constructor。 */
function unitNameOf(ts, unit) {
  if (unit === null) return null
  if (ts.isConstructorDeclaration(unit)) return 'constructor'
  return identifierAtName(ts, unit.name)
}

/**
 * 单元内的写入入口调用、本文件函数调用与实例读取证据。嵌套单元是独立单元，其内部不重复
 * 计入本单元。
 */
function analyzeUnit(ts, sf, unit, typedNames, spec) {
  const region = unit === null ? sf : unitRegion(ts, unit)
  const evidence = new Set()
  const sinks = []
  const localCalls = []
  const visit = (node) => {
    if (node !== region && isUnitContainer(ts, node)) return
    if (ts.isCallExpression(node)) {
      const sink = classifySink(ts, node, spec)
      if (sink !== null) sinks.push({ sink, ...positionOf(ts, sf, node) })
      const local = localCallName(ts, node)
      if (local !== null) localCalls.push({ name: local, ...positionOf(ts, sf, node) })
    }
    collectInstanceEvidence(ts, node, typedNames, evidence)
    ts.forEachChild(node, visit)
  }
  visit(region)
  return { evidence, sinks, localCalls }
}

/**
 * 同文件内经本文件函数 / 方法调用可达的写入路径。实例处理单元若调用本文件的某个函数、
 * 而那个函数（或它调用的本文件函数）里有写入入口调用，这条调用链就是实例写分支——
 * 把写入抽到一个不处理实例的本地辅助函数里，不改变「实例数据进了 pi 文件」这件事。
 * 返回 Map<单元分析, Map<调用序号, Set<路径描述>>>，路径形如 `persist → upsertProvider`。
 */
function propagateSinksThroughLocalCalls(ts, analyses) {
  const byName = new Map()
  for (const analysis of analyses) {
    const name = unitNameOf(ts, analysis.unit)
    if (name === null) continue
    if (!byName.has(name)) byName.set(name, [])
    byName.get(name).push(analysis)
  }
  const reach = new Map(analyses.map(analysis => [analysis, new Map()]))
  const pathsOf = (analysis) => {
    const direct = analysis.sinks.map(sink => sink.sink)
    const indirect = [...reach.get(analysis).values()].flatMap(paths => [...paths])
    return [...new Set([...direct, ...indirect])]
  }
  for (let grew = true; grew;) {
    grew = false
    for (const analysis of analyses) {
      const mine = reach.get(analysis)
      analysis.localCalls.forEach((call, index) => {
        for (const target of byName.get(call.name) ?? []) {
          if (target === analysis) continue
          if (!mine.has(index)) mine.set(index, new Set())
          const bucket = mine.get(index)
          for (const path of pathsOf(target)) {
            const chained = `${call.name} → ${path}`
            if (!bucket.has(chained)) {
              bucket.add(chained)
              grew = true
            }
          }
        }
      })
    }
  }
  return reach
}

/**
 * L1 / L2 判定：files 内每个分析单元，若同时存在实例读取证据与 pi 文件写入入口调用
 * （直接的，或经同文件函数调用可达的），即报违规（每处调用一条）。嵌在单元内的回调
 * （箭头函数 / 内联函数表达式）归外层单元——`reader.listSync().forEach(i => { upsertProvider(i.id, …) })`
 * 的写入与读取同单元。
 *
 * @param {Array<{rel: string, text: string}>} files
 * @param {'models'|'auth'} check
 */
export function scanPiFileWrites(files, check) {
  const spec = PI_FILE_WRITE_ENTRIES[check]
  if (spec === undefined) throw new Error(`未知检查项 "${check}"（可选：${Object.keys(PI_FILE_WRITE_ENTRIES).join(' | ')}）`)
  const ts = loadTypeScript()
  const violations = []
  const parseProblems = []
  const sinkHits = {}
  for (const name of spec.names) sinkHits[name] = 0
  for (const gated of spec.receiverGated) sinkHits[`${gated.receiver}.${gated.name}`] = 0
  const evidenceHits = {}
  let unitCount = 0
  let instanceUnitCount = 0
  for (const file of files) {
    const sf = parseSource(ts, file.rel, file.text)
    const problems = parseProblemsOf(ts, file.rel, sf)
    if (problems.length > 0) {
      if (RELEVANT_TEXT_RE.test(file.text)) parseProblems.push(...problems)
      continue
    }
    const typedNames = collectInstanceTypedNames(ts, sf)
    const analyses = collectUnits(ts, sf).map(unit => ({ unit, ...analyzeUnit(ts, sf, unit, typedNames, spec) }))
    const reach = propagateSinksThroughLocalCalls(ts, analyses)
    for (const analysis of analyses) {
      unitCount += 1
      for (const item of analysis.evidence) evidenceHits[item] = (evidenceHits[item] ?? 0) + 1
      for (const sink of analysis.sinks) sinkHits[sink.sink] += 1
      if (analysis.evidence.size === 0) continue
      instanceUnitCount += 1
      const label = unitLabel(ts, sf, analysis.unit)
      for (const sink of analysis.sinks) {
        violations.push({ file: file.rel, ...sink, unit: label, evidence: [...analysis.evidence].sort(), via: null })
      }
      analysis.localCalls.forEach((call, index) => {
        const paths = reach.get(analysis).get(index)
        if (paths === undefined) return
        for (const path of paths) {
          violations.push({ file: file.rel, line: call.line, column: call.column, sink: path, unit: label, evidence: [...analysis.evidence].sort(), via: call.name })
        }
      })
    }
  }
  return {
    check,
    label: spec.label,
    sentinel: spec.sentinel,
    violations,
    parseProblems,
    stats: { fileCount: files.length, unitCount, instanceUnitCount, sinkHits, evidenceHits },
  }
}

/** 零命中的登记项 = 扫描器漂移（写入口 / 实例读通道 / 编排入口改名后登记表未同步，检测器已看不到要守的东西）。全有命中返回空数组。 */
export function detectorDrift(result) {
  const drift = []
  for (const [name, hits] of Object.entries(result.stats.sinkHits)) {
    if (hits === 0) drift.push(`写入入口 "${name}" 零调用点`)
  }
  for (const name of INSTANCE_READ_METHODS) {
    if ((result.stats.evidenceHits[`read:${name}`] ?? 0) === 0) drift.push(`实例读通道 "${name}" 零调用点`)
  }
  for (const name of INSTANCE_ORCHESTRATION_CALLS) {
    if ((result.stats.evidenceHits[`orchestration:${name}`] ?? 0) === 0) drift.push(`实例编排入口 "${name}" 零调用点`)
  }
  for (const kind of ['decl:instance-typed', 'ref:instance-typed', 'field:instanceOf']) {
    if ((result.stats.evidenceHits[kind] ?? 0) === 0) drift.push(`实例读取证据 "${kind}" 零命中`)
  }
  return drift
}

// ─── 金丝雀自检 ─────────────────────────────────────────────────────────────

const canaryLines = (...rows) => rows.join('\n')

/** 内建违规样本：实例创建函数读了实例清单，随后把实例写进 models.json、把凭据写进 auth.json。 */
const CANARY_INSTANCE_WRITE = canaryLines(
  "import type { ProviderInstance } from '@taiji/shared'",
  'export async function createInstance(deps: { store: { listSync(): ProviderInstance[] }; configStore: { upsertProvider(id: string, cfg: unknown): void }; authStorage?: { set(id: string, credential: unknown): Promise<void> } }) {',
  '  const occupied = new Set(deps.store.listSync().map(instance => instance.id))',
  '  deps.configStore.upsertProvider("canary", { apiKey: "k" })',
  "  await deps.authStorage?.set('canary', {})",
  '}',
)

/** 内建失效样本：语法错误的文件必须按解析问题上报，不得当作没有调用点。 */
const CANARY_SYNTAX_ERROR = 'export function broken( {\n  upsertProvider("x", {})\n'

/** 内建合法样本：删除链只删键（removeProvider / authStorage.remove），不得被判成写入入口。 */
const CANARY_DELETE_CHAIN = canaryLines(
  'export async function removeInstance(deps: { store: { getSync(id: string): unknown }; authStorage?: { remove(id: string): Promise<void> }; configStore: { removeProvider(id: string): void } }) {',
  '  const entry = deps.store.getSync("canary")',
  '  await deps.authStorage?.remove("canary")',
  '  deps.configStore.removeProvider("canary")',
  '}',
)

/**
 * 金丝雀自检：用内建样本验证检测器灵敏度——违规样本必须被检出，合法样本必须零违规。
 * 任一不满足 = 扫描器自身失效（检测器逻辑漂移），调用方不得出通过结论。
 *
 * @param {'models'|'auth'} check
 * @returns {string[]} 问题清单；空数组 = 自检通过
 */
export function piFileWriteCanaryProblems(check) {
  const problems = []
  const expectedSink = check === 'models' ? 'upsertProvider' : 'authStorage.set'
  const hits = scanPiFileWrites([{ rel: 'canary/instance-write.ts', text: CANARY_INSTANCE_WRITE }], check).violations
  if (!hits.some(v => v.sink === expectedSink && v.unit.startsWith('createInstance@') && v.evidence.includes('read:listSync'))) {
    problems.push(`违规样本未被检出：实例处理单元调用 ${expectedSink}`)
  }
  const falsePositives = scanPiFileWrites([{ rel: 'canary/delete-chain.ts', text: CANARY_DELETE_CHAIN }], check).violations
  if (falsePositives.length > 0) {
    problems.push(`合法样本被误报：删除链只删键的形态被判成写入入口（${falsePositives.map(v => v.sink).join('、')}）`)
  }
  if (scanPiFileWrites([{ rel: 'canary/syntax-error.ts', text: CANARY_SYNTAX_ERROR }], check).parseProblems.length === 0) {
    problems.push('失效样本未被上报：语法错误且含本检查符号的文件没有产生解析问题')
  }
  if (scanPiFileWrites([{ rel: 'canary/syntax-error-unrelated.ts', text: 'export const broken = [1,\n' }], check).parseProblems.length > 0) {
    problems.push('合法样本被误报：语法错误但与本检查无关的文件被报成解析问题')
  }
  return problems
}
