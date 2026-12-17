/**
 * pi-files-hygiene-scan 单测（acceptance L1 / L2 / L3 的判定核心；provider-instances 设计
 * 开关表 R7 / R8 + 方案骨架第 1 条）。被测模块 = scripts/provider-instances/lib/pi-files-hygiene-scan.mjs。
 *
 * 三档判据：同步逻辑（夹具源文本进、违规清单出）。零 fs 写、零子进程——夹具全部是内存
 * 字符串；真实源码只读取，并以「注入违规行的副本」验证违规必红。不断言真实仓库干净：
 * 那是 L1-L3 case 自身的职责，在这里重复等于同一检查跑两遍。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/__tests__/pi-files-hygiene-scan.test.ts
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
// 相对路径从本文件（packages/runtime/src/services/__tests__/）回到仓库根 = 5 级。
// 类型由 scripts/provider-instances/lib/pi-files-hygiene-scan.d.mts 提供（脚本是无构建步骤的 ESM 工具，手写 d.mts 让单测在类型检查下 import）。
import {
  EXTENSION_FEED_PACKAGE_PREFIX,
  PATH_ROLE_REGISTRY,
  REPO_ROOT,
  countTextPathReferences,
  detectorDrift,
  isPathLiteral,
  isProductionSource,
  isTemplateFile,
  piFileWriteCanaryProblems,
  readSourceSet,
  runPiFilesCleanCli,
  runSingleWriterCli,
  scanPiFileWrites,
  scanSingleWriter,
  singleWriterCanaryProblems,
  type CliIo,
  type PathRoleRegistry,
  type PiFilesCheck,
  type SourceFileInput,
} from '../../../../../scripts/provider-instances/lib/pi-files-hygiene-scan.mjs'

// ---------- 夹具工具 ----------

const SVC = 'packages/runtime/src/services/svc.ts'
const f = (rel: string, text: string): SourceFileInput => ({ rel, text })
const lines = (...row: string[]) => row.join('\n')
const scan = (files: SourceFileInput[], check: PiFilesCheck = 'models') => scanPiFileWrites(files, check).violations
const rules = (files: SourceFileInput[], registry: PathRoleRegistry = REG) => scanSingleWriter(files, registry).violations.map(v => v.rule)

function makeIo(): CliIo & { all: () => string[] } {
  const out: string[] = []
  const err: string[] = []
  return { out: line => out.push(line), err: line => err.push(line), all: () => [...out, ...err] }
}

/** 在锚点行之后注入一行；锚点不存在 = 被测源码已变形，夹具失效，直接失败而不是静默通过。 */
function injectAfter(text: string, anchor: string, addition: string): string {
  if (!text.includes(anchor)) throw new Error(`注入锚点不存在：${anchor}`)
  return text.replace(anchor, `${anchor}\n${addition}`)
}

// ---------- 文件口径 ----------

describe('生产代码口径 isProductionSource', () => {
  it('测试文件、声明文件、测试目录下的文件都不扫', () => {
    for (const rel of [
      'packages/runtime/src/services/__tests__/x.test.ts',
      'packages/runtime/src/services/a.test.ts',
      'packages/runtime/src/services/a.spec.ts',
      'packages/runtime/src/services/x.d.ts',
      'packages/runtime/test/e2e/x.mjs',
      'packages/runtime/tests/x.ts',
    ]) {
      expect(isProductionSource(rel), rel).toBe(false)
    }
  })

  it('src 下的源码文件都扫；带占位语法的模板文件也收集，但按模板处理', () => {
    for (const rel of ['packages/runtime/src/services/x.ts', 'packages/runtime/src/services/y.mjs', 'extensions/universal/x/src/a.tsx']) {
      expect(isProductionSource(rel), rel).toBe(true)
    }
    expect(isTemplateFile('packages/x/workflows/src/a.pi.tpl.js')).toBe(true)
    expect(isTemplateFile('packages/x/workflows/src/a.ts')).toBe(false)
  })
})

// ---------- 金丝雀自检（内建样本：违规必检出、合法零误报、失效必上报）----------

describe('金丝雀自检：扫描器灵敏度', () => {
  it('L1 / L2：内建样本在当前检测器下全部成立', () => {
    expect(piFileWriteCanaryProblems('models')).toEqual([])
    expect(piFileWriteCanaryProblems('auth')).toEqual([])
  })

  it('L3：内建样本在当前检测器下全部成立', () => {
    expect(singleWriterCanaryProblems()).toEqual([])
  })
})

// ---------- L1：models.json 写入入口 × 实例处理单元 ----------

describe('L1 models.json 阴性扫描：实例处理单元内出现写入入口', () => {
  it('读实例清单的函数里 upsertProvider（成员调用）= 实例写分支，报调用点行号与证据', () => {
    const violations = scan([f(SVC, lines(
      'export async function sync(deps: Deps) {',
      '  for (const i of deps.store.listSync()) {',
      '    deps.configStore.upsertProvider(i.id, { apiKey: i.apiKey })',
      '  }',
      '}',
    ))])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ file: SVC, line: 3, column: 5, sink: 'upsertProvider', unit: 'sync@1', via: null })
    expect(violations[0].evidence).toContain('read:listSync')
  })

  it('实例类型的局部变量连同实例 apiKey 写入 models.json（标识符调用 writeModels / upsertProvider）', () => {
    const violations = scan([f(SVC, lines(
      "import type { ProviderInstance } from '@taiji/shared'",
      'export function materialize(input: { key: string }) {',
      '  const instance: ProviderInstance = build(input)',
      '  writeModels({ providers: { [instance.id]: {} } })',
      '  upsertProvider(instance.id, { apiKey: instance.apiKey })',
      '}',
    ))])
    expect(violations.map(v => v.sink)).toEqual(['writeModels', 'upsertProvider'])
    expect(violations[0]).toMatchObject({ unit: 'materialize@2', line: 4 })
    expect(violations[0].evidence).toEqual(expect.arrayContaining(['decl:instance-typed', 'ref:instance-typed']))
  })

  it('RPC handler 调用实例编排入口后走通用 setProvider = 实例写分支（编排调用 + instanceOf 字段都是证据）', () => {
    const violations = scan([f(SVC, lines(
      'class Handler {',
      '  private async handleCreate(msg: unknown) {',
      '    const payload = msg as { instanceOf?: string }',
      '    const result = await this.ctx.configService.createProviderInstance(payload)',
      "    await setProvider(this.ctx.configStore, undefined, undefined, undefined, payload.instanceOf!, { apiKey: 'k' })",
      '    return result',
      '  }',
      '}',
    ))])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ sink: 'setProvider', line: 5, unit: 'handleCreate@2' })
    expect(violations[0].evidence).toEqual(expect.arrayContaining(['orchestration:createProviderInstance', 'field:instanceOf']))
  })

  it('嵌在实例处理单元里的回调写入归外层单元', () => {
    const violations = scan([f(SVC, lines(
      'export function sync(reader: { listSync(): Array<{ id: string }> }) {',
      '  reader.listSync().forEach(i => {',
      '    upsertProvider(i.id, {})',
      '  })',
      '}',
    ))])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ line: 3, unit: 'sync@1' })
  })

  it('嵌套具名函数引用外层的实例类型变量再写入：嵌套单元自己报违规，调用它的外层单元经调用链同报', () => {
    const violations = scan([f(SVC, lines(
      "import type { ProviderInstance } from '@taiji/shared'",
      'export function outer(id: string) {',
      '  const inst: ProviderInstance = lookup(id)',
      '  function write(key: string) {',
      '    upsertProvider(inst.id, { apiKey: key })',
      '  }',
      '  write("k")',
      '}',
    ))])
    expect(violations).toHaveLength(2)
    const nested = violations.find(v => v.unit === 'write@4')
    expect(nested).toMatchObject({ line: 5, sink: 'upsertProvider', via: null })
    expect(nested?.evidence).toContain('ref:instance-typed')
    const caller = violations.find(v => v.unit === 'outer@2')
    expect(caller).toMatchObject({ line: 7, sink: 'write → upsertProvider', via: 'write' })
    expect(caller?.evidence).toContain('decl:instance-typed')
  })

  it('写入抽到本文件辅助函数：实例处理单元经调用链到达写入入口同样报违规（含二级链与 this.method）', () => {
    const viaFunction = scan([f(SVC, lines(
      'export function a(reader: { listSync(): unknown[] }) {',
      '  reader.listSync()',
      '  b()',
      '}',
      'function b() { c() }',
      'function c() { upsertProvider("x", {}) }',
    ))])
    expect(viaFunction).toHaveLength(1)
    expect(viaFunction[0]).toMatchObject({ line: 3, unit: 'a@1', sink: 'b → c → upsertProvider', via: 'b' })
    expect(viaFunction[0].evidence).toContain('read:listSync')

    const viaMethod = scan([f(SVC, lines(
      'class Svc {',
      '  create(id: string) {',
      '    this.store.getSync(id)',
      '    this.persist(id)',
      '  }',
      '  private persist(id: string) {',
      '    this.configStore.upsertProvider(id, {})',
      '  }',
      '}',
    ))])
    expect(viaMethod).toHaveLength(1)
    expect(viaMethod).toMatchObject([{ line: 4, unit: 'create@2', sink: 'persist → upsertProvider', via: 'persist' }])
  })

  it('方法名与被调的导入函数同名时不自引用误报', () => {
    const violations = scan([f(SVC, lines(
      'class ConfigService {',
      '  async createProviderInstance(input: unknown) {',
      '    return createProviderInstance(this.deps(), input)',
      '  }',
      '}',
      'async function createProviderInstance(deps: unknown, input: unknown) { return input }',
    ))])
    expect(violations).toEqual([])
  })

  it('删除链形态合法：只删键的入口（removeProvider / authStorage.remove）不是写入入口', () => {
    const text = lines(
      'export async function remove(deps: { store: { getSync(id: string): unknown }; authStorage: { remove(id: string): Promise<void> }; configStore: { removeProvider(id: string): void } }) {',
      '  const entry = deps.store.getSync("x")',
      '  await deps.authStorage.remove("x")',
      '  deps.configStore.removeProvider("x")',
      '}',
    )
    expect(scan([f(SVC, text)], 'models')).toEqual([])
    expect(scan([f(SVC, text)], 'auth')).toEqual([])
  })

  it('不处理实例的函数直接调用写入入口合法，且计入写入入口调用点统计', () => {
    const result = scanPiFileWrites([f(SVC, lines(
      'export function generic(configStore: { upsertProvider(id: string, cfg: unknown): void }) {',
      '  configStore.upsertProvider("custom", { baseUrl: "https://x" })',
      '}',
    ))], 'models')
    expect(result.violations).toEqual([])
    expect(result.stats.sinkHits).toMatchObject({ upsertProvider: 1 })
    expect(result.stats.instanceUnitCount).toBe(0)
  })

  it('注释与字符串里的提及不是代码', () => {
    const violations = scan([f(SVC, lines(
      '/** 说明：这里曾经 reader.listSync() 再 upsertProvider(...) */',
      'export function pure(configStore: { upsertProvider(id: string, cfg: unknown): void }) {',
      '  // listSync() / saveCredential( / instanceOf 只是注释',
      "  const note = 'upsertProvider( listSync( instanceOf'",
      '  configStore.upsertProvider("custom", {})',
      '  return note',
      '}',
    ))])
    expect(violations).toEqual([])
  })
})

// ---------- L2：auth.json 写入入口 × 实例处理单元 ----------

describe('L2 auth.json 阴性扫描：实例处理单元内出现凭据写入入口', () => {
  const CREATE = lines(
    'export async function create(deps: { store: { listSync(): unknown[] }; authStorage?: { set(id: string, c: unknown): Promise<void> } }) {',
    '  const ids = deps.store.listSync()',
    "  await deps.authStorage?.set('x', { type: 'api_key', key: 'k' })",
    '}',
  )

  it('实例创建函数里 authStorage.set（接收者限定）= 实例凭据落 auth.json', () => {
    const violations = scan([f(SVC, CREATE)], 'auth')
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ sink: 'authStorage.set', line: 3, unit: 'create@1' })
    expect(violations[0].evidence).toContain('read:listSync')
  })

  it('两项检查互不串报：同一源文本 models 检查零违规', () => {
    expect(scan([f(SVC, CREATE)], 'models')).toEqual([])
  })

  it('嵌套属性接收者（this.deps.authStorage.set）与 saveCredential / applyProviderCredentials 载体都算写入入口', () => {
    const violations = scan([f(SVC, lines(
      'class Svc {',
      '  async run(deps: { store: { listSync(): unknown[] }; credentialWriter: { saveCredential(id: string, c: unknown): Promise<void> } }) {',
      '    deps.store.listSync()',
      '    await this.deps.authStorage.set("x", {})',
      '    await deps.credentialWriter.saveCredential("x", {})',
      '    applyProviderCredentials({}, undefined, undefined, "x", {})',
      '  }',
      '}',
    ))], 'auth')
    expect(violations.map(v => v.sink)).toEqual(['authStorage.set', 'saveCredential', 'applyProviderCredentials'])
  })

  it('接收者门：别的对象的 set 不算 auth.json 写入入口', () => {
    const violations = scan([f(SVC, lines(
      'export function run(store: { listSync(): unknown[] }, cache: { set(id: string, v: unknown): void }) {',
      '  store.listSync()',
      '  cache.set("x", 1)',
      '}',
    ))], 'auth')
    expect(violations).toEqual([])
  })
})

// ---------- 解析问题（语法树不完整的文件不能当「没有调用点」）----------

describe('语法错误的文件按解析问题上报，不计入判定', () => {
  it('L1 / L2：原文含本检查符号的语法错误文件上报解析问题且不做单元判定；与本检查无关的语法错误文件不上报', () => {
    const relevant = f(SVC, 'export function broken( {\n  upsertProvider("x", {})\n')
    const unrelated = f(SVC, 'export const broken = [1,\n')
    for (const check of ['models', 'auth'] as const) {
      const result = scanPiFileWrites([relevant, unrelated], check)
      expect(result.parseProblems.map(p => p.file)).toEqual([SVC])
      expect(result.parseProblems[0]?.line).toBeGreaterThan(0)
      expect(result.parseProblems[0]?.message).toMatch(/expected/)
      expect(result.violations).toEqual([])
    }
  })

  it('L1 / L2 命令行：扫描对象有语法错误 = exit 2，不出通过结论', () => {
    const io = makeIo()
    const code = runPiFilesCleanCli(['--check', 'models'], { io, files: [f(SVC, 'export function broken( {\n  upsertProvider("x", {})\n')] })
    expect(code).toBe(2)
    expect(io.all().join('\n')).toContain('语法错误')
  })

  it('L3：非模板文件语法错误上报解析问题；模板文件只做文本级指称检查（引用必登记，不报解析问题）', () => {
    const broken = scanSingleWriter([f('pkg/broken.ts', 'export function broken( {\n  writeFileSync("x", "{}")\n')], {})
    expect(broken.parseProblems.map(p => p.file)).toEqual(['pkg/broken.ts'])
    const template = scanSingleWriter([f('pkg/workflow.tpl.js', "const p = '{{ dir }}/provider-instances.json'\n")], {})
    expect(template.parseProblems).toEqual([])
    expect(template.violations.map(v => v.rule)).toEqual(expect.arrayContaining(['unregistered-reference']))
    expect(countTextPathReferences('const a = getProviderInstancesPath(d) // provider-instances.json')).toBe(2)
  })

  it('L3 命令行：扫描对象有语法错误 = exit 2', () => {
    const io = makeIo()
    const code = runSingleWriterCli([], { io, files: [...base(), f('pkg/broken.ts', 'export function broken( {\n')], registry: REG })
    expect(code).toBe(2)
    expect(io.all().join('\n')).toContain('语法错误')
  })
})

// ---------- 检测器漂移 ----------

// 全部登记项各命中一次的夹具：检测器无漂移的最小形态
const FULL = f(SVC, lines(
  "import type { ProviderInstance } from '@taiji/shared'",
  'export function evidence(store: { listSync(): ProviderInstance[]; getSync(id: string): ProviderInstance | undefined }, entry: ProviderInstance) {',
  '  store.listSync()',
  '  store.getSync("x")',
  '  entry.instanceOf',
  '}',
  'export function handler() { createProviderInstance(); updateProviderInstance(); setProviderInstanceEnabled(); deleteProviderInstance() }',
  'export function writes(c: { upsertProvider(id: string, cfg: unknown): void }) {',
  '  writeModels({})',
  '  c.upsertProvider("a", {})',
  '  setProvider(c)',
  '  saveCredential("a", {})',
  '  applyProviderCredentials({}, undefined, undefined, "a", {})',
  '  authStorage.set("a", {})',
  '}',
))

describe('检测器漂移 detectorDrift', () => {
  it('登记的写入口 / 读通道 / 编排入口 / 证据形态全有命中时无漂移', () => {
    expect(scanPiFileWrites([FULL], 'models').violations).toEqual([])
    expect(detectorDrift(scanPiFileWrites([FULL], 'models'))).toEqual([])
    expect(detectorDrift(scanPiFileWrites([FULL], 'auth'))).toEqual([])
  })

  it('夹具里没有的登记项逐项报出（扫描器看不到要守的符号时不是通过）', () => {
    const drift = detectorDrift(scanPiFileWrites([f(SVC, 'export const a = 1\n')], 'auth'))
    expect(drift).toEqual(expect.arrayContaining([
      '写入入口 "saveCredential" 零调用点',
      '写入入口 "authStorage.set" 零调用点',
      '实例读通道 "listSync" 零调用点',
      '实例编排入口 "createProviderInstance" 零调用点',
      '实例读取证据 "field:instanceOf" 零命中',
    ]))
  })
})

// ---------- L3：单写方 + extensions 只读 ----------

const FEED = 'extensions/universal/provider-live-sync/src/bridge.ts'
const DEFINITION = lines(
  "export const PROVIDER_INSTANCES_FILENAME = 'provider-instances.json'",
  "export function getProviderInstancesPath(dataDir: string): string { return dataDir + '/' + PROVIDER_INSTANCES_FILENAME }",
)
const WRITER = lines(
  "import { writeFileSync, renameSync } from 'node:fs'",
  'export class ProviderInstancesStore {',
  '  constructor(private readonly filePath: string) {}',
  "  save(): void { writeFileSync(this.filePath + '.tmp', '{}'); renameSync(this.filePath + '.tmp', this.filePath) }",
  '}',
)
const COMPOSITION = lines(
  "import { getProviderInstancesPath } from './paths.js'",
  "export const store = new ProviderInstancesStore(getProviderInstancesPath('/data'))",
)
const READER = lines(
  "import { readFileSync } from 'node:fs'",
  "import { getProviderInstancesPath } from 'pkg/paths'",
  'export function inject(dataDir: string): number {',
  '  const filePath = getProviderInstancesPath(dataDir)',
  '  return read(filePath).length',
  '}',
  'function read(filePath: string): string {',
  "  return readFileSync(filePath, 'utf8')",
  '}',
)
const REG: PathRoleRegistry = {
  'pkg/paths.ts': { role: 'definition' },
  'pkg/store.ts': { role: 'writer' },
  'pkg/index.ts': { role: 'composition' },
  [FEED]: { role: 'reader' },
}
const base = (reader = READER): SourceFileInput[] => [
  f('pkg/paths.ts', DEFINITION),
  f('pkg/store.ts', WRITER),
  f('pkg/index.ts', COMPOSITION),
  f(FEED, reader),
]

describe('L3 存储单源：路径角色登记表', () => {
  it('四个角色各司其职时零违规', () => {
    const result = scanSingleWriter(base(), REG)
    expect(result.violations).toEqual([])
    expect(result.references.map(r => r.rel)).toEqual([FEED, 'pkg/index.ts', 'pkg/paths.ts'])
  })

  it('新引用者未登记即红——路径公式、文件名常量、路径形态字面量都算指称', () => {
    const byFunction = f('extensions/universal/todo/src/x.ts', lines(
      "import { getProviderInstancesPath } from 'pkg/paths'",
      'export const p = (d: string) => getProviderInstancesPath(d)',
    ))
    expect(rules([...base(), byFunction])).toEqual(['unregistered-reference'])

    const byConstant = f('pkg/alias.ts', "import { PROVIDER_INSTANCES_FILENAME } from 'pkg/paths'\nexport const NAME = PROVIDER_INSTANCES_FILENAME\n")
    expect(rules([...base(), byConstant])).toEqual(['unregistered-reference'])

    const byLiteral = f('pkg/other.ts', lines(
      "import { writeFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "export const w = (d: string) => writeFileSync(join(d, 'provider-instances.json'), '{}')",
    ))
    expect(rules([...base(), byLiteral])).toEqual(['unregistered-reference'])
  })

  it('文案与日志句子里的文件名不是路径指称', () => {
    expect(isPathLiteral('provider-instances.json')).toBe(true)
    expect(isPathLiteral('/data/provider-instances.json')).toBe(true)
    expect(isPathLiteral('provider-instances.json.tmp')).toBe(true)
    expect(isPathLiteral('凭据存入实例存储 provider-instances.json（明文）')).toBe(false)
    expect(isPathLiteral('provider-instances.json 损坏，按无实例处理')).toBe(false)
    const prose = f('packages/ui/src/locale/en-US/x.ts', "export const t = { hint: 'stored in provider-instances.json (plaintext)' }\n")
    expect(rules([...base(), prose])).toEqual([])
  })

  it('登记表指向的文件缺席 / 写方不是恰好一个 / 写方不写文件 / 写方未声明写方类', () => {
    expect(rules(base().slice(0, 1).concat(base().slice(2)))).toEqual(['registry-file-absent'])
    expect(rules(base(), { ...REG, 'pkg/second-writer.ts': { role: 'writer' } })).toEqual(['registry-file-absent', 'writer-count'])
    expect(rules(base().map(file => file.rel === 'pkg/store.ts' ? f(file.rel, 'export class ProviderInstancesStore { read(): void {} }') : file))).toEqual(['writer-inert'])
    expect(rules(base().map(file => file.rel === 'pkg/store.ts' ? f(file.rel, "import { writeFileSync } from 'node:fs'\nexport const save = (p: string) => writeFileSync(p, '{}')\n") : file))).toEqual(['writer-class-missing'])
  })

  it('路径公式模块不得有变更调用，且须声明登记的函数与常量', () => {
    const mutating = DEFINITION + "\nimport { writeFileSync } from 'node:fs'\nexport const warm = (p: string) => writeFileSync(p, '{}')\n"
    expect(rules(base().map(file => file.rel === 'pkg/paths.ts' ? f(file.rel, mutating) : file))).toEqual(['definition-mutates'])
    const incomplete = "export function getProviderInstancesPath(dataDir: string): string { return dataDir + '/provider-instances.json' }\n"
    expect(rules(base().map(file => file.rel === 'pkg/paths.ts' ? f(file.rel, incomplete) : file))).toEqual(['definition-incomplete'])
  })

  it('组合根：路径公式调用必须直接作为写方构造器实参', () => {
    const leaked = COMPOSITION + "const leaked = getProviderInstancesPath('/data')\n"
    expect(rules(base().map(file => file.rel === 'pkg/index.ts' ? f(file.rel, leaked) : file))).toEqual(['composition-path-escaped'])

    const secondConstructor = COMPOSITION + "const second = new OtherWriter(getProviderInstancesPath('/data'))\n"
    expect(rules(base().map(file => file.rel === 'pkg/index.ts' ? f(file.rel, secondConstructor) : file))).toEqual(['composition-path-escaped'])

    const passedAsValue = COMPOSITION + 'const compute = getProviderInstancesPath\n'
    expect(rules(base().map(file => file.rel === 'pkg/index.ts' ? f(file.rel, passedAsValue) : file))).toEqual(['composition-path-escaped'])
  })

  it('组合根不得引用文件名常量或路径字面量自行拼路径', () => {
    const byConstant = COMPOSITION + "import { PROVIDER_INSTANCES_FILENAME } from './paths.js'\nconst name = PROVIDER_INSTANCES_FILENAME\n"
    expect(rules(base().map(file => file.rel === 'pkg/index.ts' ? f(file.rel, byConstant) : file))).toEqual(['composition-rebuilds-path'])
    const byLiteral = COMPOSITION + "const p = '/data/provider-instances.json'\n"
    expect(rules(base().map(file => file.rel === 'pkg/index.ts' ? f(file.rel, byLiteral) : file))).toEqual(['composition-rebuilds-path'])
  })

  it('组合根改名导入路径公式后仍只许喂给写方构造器', () => {
    const aliased = lines(
      "import { getProviderInstancesPath as pinst } from './paths.js'",
      "export const store = new ProviderInstancesStore(pinst('/data'))",
    )
    expect(rules(base().map(file => file.rel === 'pkg/index.ts' ? f(file.rel, aliased) : file))).toEqual([])
    const aliasedLeak = aliased + "const leaked = pinst('/data')\n"
    expect(rules(base().map(file => file.rel === 'pkg/index.ts' ? f(file.rel, aliasedLeak) : file))).toEqual(['composition-path-escaped'])
  })
})

describe('L3 存储单源：extensions/ 读侧只读', () => {
  const readerWith = (addition: string) => base(READER + addition)

  it('读侧文件出现 fs 变更调用即红（含按 flag 判定的 open、目录级操作、子进程逃逸）', () => {
    expect(rules(readerWith("appendFileSync(filePath, '{}')\n"))).toEqual(expect.arrayContaining(['reader-mutates']))
    expect(rules(readerWith("openSync(filePath, 'w')\n"))).toEqual(['reader-mutates'])
    // mkdirSync 不是读原语：既是变更调用，路径也外流
    expect(rules(readerWith('mkdirSync(filePath)\n'))).toEqual(['reader-mutates', 'reader-path-escapes'])
    // 夹具源文本里的子进程调用写成标识符直调形态（起进程 = 什么都可能写）
    expect(rules(readerWith("exec('ls')\n"))).toEqual(['reader-mutates'])
    expect(rules(readerWith("execSync('echo hi')\n"))).toEqual(['reader-mutates'])
  })

  it('只读打开、正则 exec、读原语不算变更调用', () => {
    expect(rules(readerWith("openSync(filePath, 'r')\n"))).toEqual([])
    expect(rules(readerWith("const fd = open(filePath)\n"))).toEqual([])
    expect(rules(readerWith("const hit = /a/.exec(mode)\n"))).toEqual([])
    expect(rules(readerWith("if (existsSync(filePath)) { statSync(filePath) }\n"))).toEqual([])
  })

  it('路径交给导入的写工具、作为返回值、装进对象字面量、被模块导出 = 外流', () => {
    expect(rules(readerWith("atomicWrite(filePath, '{}')\n"))).toEqual(['reader-path-escapes'])
    expect(rules(readerWith('export const leak = (): string => filePath\n'))).toEqual(['reader-path-escapes'])
    expect(rules(readerWith('export const boxed = () => ({ path: filePath })\n'))).toEqual(['reader-path-escapes'])
    // 串内代码样本为扫描器夹具，非真实导出
    const exported = "import { getProviderInstancesPath } from 'pkg/paths'\nexport const INSTANCES_PATH = getProviderInstancesPath('/data')\n" // oe-exempt:20261203:test:符号在字符串字面量夹具内，非真实导出，审计零引用扫描误报
    expect(rules(base(READER + exported))).toEqual(['reader-path-escapes'])
  })

  it('路径进读原语（含拼接派生路径）、本文件函数（形参递归受限）、日志行 = 合法', () => {
    expect(rules(readerWith("const tmp = readFileSync(`${filePath}.tmp`, 'utf8')\n"))).toEqual([])
    expect(rules(readerWith('export const viaHelper = (): string => read(filePath).toUpperCase()\n'))).toEqual([])
    expect(rules(readerWith('logger.debug(`instances bridge loaded from ${filePath}`)\n'))).toEqual([])
    expect(rules(readerWith("const direct = readFileSync(getProviderInstancesPath('/data'), 'utf8')\n"))).toEqual([])
    // 路径作为字符串方法的对象（filePath.endsWith）不是把路径交出去
    expect(rules(readerWith("const ok = filePath.endsWith('.json') ? filePath.length : 0\n"))).toEqual([])
    // 本文件函数把路径转交给非读调用：形参同样受约束
    expect(rules(readerWith("function flush(p: string) { atomicWrite(p, '{}') }\nflush(filePath)\n"))).toEqual(['reader-path-escapes'])
  })

  it('路径公式改名导入后，别名调用结果同样受约束', () => {
    const aliased = lines(
      "import { readFileSync } from 'node:fs'",
      "import { getProviderInstancesPath as pinst } from 'pkg/paths'",
      'export function inject(dataDir: string): number {',
      '  const filePath = pinst(dataDir)',
      "  return readFileSync(filePath, 'utf8').length",
      '}',
    )
    expect(rules(base(aliased))).toEqual([])
    expect(rules(base(aliased + "atomicWrite(getProviderInstancesPath('/data'), '{}')\n"))).toEqual(['reader-path-escapes'])
  })

  it('读侧出现在白名单实例桥包之外 = 第二注入点', () => {
    const outside = 'extensions/universal/todo/src/bridge.ts'
    const files = base().map(file => file.rel === FEED ? f(outside, file.text) : file)
    const { [FEED]: _feed, ...rest } = REG
    expect(rules(files, { ...rest, [outside]: { role: 'reader' } })).toEqual(['reader-outside-feed-package'])
  })

  it('登记的读侧不再引用路径 = 登记表过期', () => {
    expect(rules(base('export const unrelated = 1\n'))).toEqual(['registry-entry-stale'])
  })
})

// ---------- 命令行入口（注入文件集与输出端，不起进程）----------

describe('命令行入口退出码与哨兵词', () => {
  const violating = f(SVC, lines(
    'export function sync(store: { listSync(): Array<{ id: string }> }) {',
    '  for (const i of store.listSync()) upsertProvider(i.id, {})',
    '}',
  ))

  it('L1 / L2：通过输出哨兵词 exit 0；有违规 exit 1 且不输出哨兵词', () => {
    const clean = FULL
    const okModels = makeIo()
    expect(runPiFilesCleanCli(['--check', 'models'], { io: okModels, files: [clean] })).toBe(0)
    expect(okModels.all().join('\n')).toContain('models-json-clean')
    const okAuth = makeIo()
    expect(runPiFilesCleanCli(['--check=auth'], { io: okAuth, files: [clean] })).toBe(0)
    expect(okAuth.all().join('\n')).toContain('auth-json-clean')

    const bad = makeIo()
    expect(runPiFilesCleanCli(['--check', 'models'], { io: bad, files: [violating] })).toBe(1)
    const output = bad.all().join('\n')
    expect(output).toContain('写入入口 upsertProvider() 在实例处理单元 sync@1 内')
    expect(output).not.toContain('models-json-clean')
  })

  it('参数错误、零文件、检测器漂移都是 exit 2（扫描器自身故障，不是通过）', () => {
    expect(runPiFilesCleanCli(['--check', 'bogus'], { io: makeIo() })).toBe(2)
    expect(runPiFilesCleanCli(['--check'], { io: makeIo() })).toBe(2)
    expect(runPiFilesCleanCli([], { io: makeIo() })).toBe(2)
    expect(runPiFilesCleanCli(['--check', 'models'], { io: makeIo(), files: [] })).toBe(2)
    const drift = makeIo()
    expect(runPiFilesCleanCli(['--check', 'models'], { io: drift, files: [f(SVC, 'export const a = 1\n')] })).toBe(2)
    expect(drift.all().join('\n')).toContain('扫描器漂移')
  })

  it('L3：通过输出 single-writer-ok exit 0；违规 exit 1 且不输出哨兵词；带参数 exit 2', () => {
    const ok = makeIo()
    expect(runSingleWriterCli([], { io: ok, files: base(), registry: REG })).toBe(0)
    expect(ok.all().join('\n')).toContain('single-writer-ok')
    const bad = makeIo()
    expect(runSingleWriterCli([], { io: bad, files: readerWithFiles("writeFileSync(filePath, '{}')\n"), registry: REG })).toBe(1)
    const output = bad.all().join('\n')
    expect(output).toContain('[reader-mutates]')
    expect(output).not.toContain('single-writer-ok')
    expect(runSingleWriterCli(['--x'], { io: makeIo() })).toBe(2)
  })
})

function readerWithFiles(addition: string): SourceFileInput[] {
  return base().map(file => file.rel === FEED ? f(file.rel, file.text + addition) : file)
}

// ---------- 登记表与真实源码（只读；注入违规行的副本必红）----------

const REGISTRY_FILES = () => readSourceSet(REPO_ROOT, Object.keys(PATH_ROLE_REGISTRY))
const SERVICE = 'packages/runtime/src/services/provider-instances-service.ts'
const HANDLER = 'packages/runtime/src/transport/provider-message-handler.ts'
const BRIDGE = 'extensions/universal/provider-live-sync/src/instances-bridge.ts'
const COMPOSITION_ROOT = 'packages/runtime/src/index.ts'

describe('登记表与真实源码', () => {
  it('写方恰好一个，登记文件在磁盘上真实存在', () => {
    const writers = Object.entries(PATH_ROLE_REGISTRY).filter(([, entry]) => entry.role === 'writer').map(([rel]) => rel)
    expect(writers).toEqual(['packages/runtime/src/services/provider-instances-store.ts'])
    for (const rel of Object.keys(PATH_ROLE_REGISTRY)) {
      expect(existsSync(join(REPO_ROOT, rel)), rel).toBe(true)
    }
  })

  it('白名单实例桥包前缀与 C-ext-32 注册白名单首项同串', () => {
    const hook = readFileSync(join(REPO_ROOT, '.githooks/check_register_allowlist.py'), 'utf-8')
    expect(hook).toContain(`"${EXTENSION_FEED_PACKAGE_PREFIX}"`)
  })

  it('实例创建编排里物化实例进 models.json（真实源码副本）必红', () => {
    // 创建编排的占用读在 store 锁内（addWithId），编排单元不直接调实例读通道——它的实例证据
    // 来自形参类型（ProviderInstancesServiceDeps，decl:instance-typed），写入口照样必红
    const files = readSourceSet(REPO_ROOT, [SERVICE])
    const mutated = files.map(file => f(file.rel, injectAfter(file.text, '  deps.configStore.ensureProviderInWhitelist(id)', '  deps.configStore.upsertProvider(id, { apiKey: input.apiKey })')))
    const violations = scanPiFileWrites(mutated, 'models').violations
    expect(violations.some(v => v.unit.startsWith('createProviderInstance@') && v.sink === 'upsertProvider' && v.evidence.includes('decl:instance-typed'))).toBe(true)
  })

  it('RPC handler 在实例编排后走通用 setProvider（真实源码副本）必红', () => {
    const files = readSourceSet(REPO_ROOT, [HANDLER])
    const anchor = "    const result = await this.ctx.configService.createProviderInstance(payload as unknown as Parameters<IConfigService['createProviderInstance']>[0])"
    const mutated = files.map(file => f(file.rel, injectAfter(file.text, anchor, "    this.ctx.configService.setProvider(payload.instanceOf, { apiKey: 'k' })")))
    const violations = scanPiFileWrites(mutated, 'models').violations
    expect(violations.some(v => v.unit.startsWith('handleCreateProviderInstance@') && v.sink === 'setProvider' && v.evidence.includes('orchestration:createProviderInstance'))).toBe(true)
  })

  it('extensions 读侧出现写调用（真实源码副本）必红', () => {
    const files = REGISTRY_FILES().map(file => file.rel === BRIDGE
      ? f(file.rel, injectAfter(file.text, 'function readInstancesFile(filePath: string): InstancesRead {', "  writeFileSync(filePath, '{}')"))
      : file)
    const violations = scanSingleWriter(files).violations
    expect(violations.map(v => v.rule)).toEqual(expect.arrayContaining(['reader-mutates', 'reader-path-escapes']))
  })

  it('组合根把路径公式调用放到构造器实参之外（真实源码副本）必红', () => {
    const files = REGISTRY_FILES().map(file => file.rel === COMPOSITION_ROOT
      ? f(file.rel, injectAfter(file.text, '  const providerInstancesStore = new ProviderInstancesStore(getProviderInstancesPath(getConfigDir()))', '  const leakedInstancesPath = getProviderInstancesPath(getConfigDir())'))
      : file)
    const violations = scanSingleWriter(files).violations
    expect(violations).toEqual(expect.arrayContaining([expect.objectContaining({ rule: 'composition-path-escaped', file: COMPOSITION_ROOT })]))
  })
})
