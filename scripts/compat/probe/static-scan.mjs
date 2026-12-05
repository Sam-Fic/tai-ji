import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 扫描边界（C-proc-31 的机器执行面，两段射程）：
// ① 判定器生产源码（scripts/compat 根下 *.mjs）。探针资产（probe/ 与 fixtures/）
//    本身要驱动真实进程、等事件、消费 pi 事件名，把它们纳入扫描会让「判定器零 pi
//    词汇、零墙钟」这条保护恒红而失效——判定器不含 pi 事件名与墙钟判死，探针也不
//    该被当作判定器源码判定。
// ② holder 执行层生产源码（「holder 不解析 pi 协议 / 无墙钟判死」此前只靠评审，
//    执行面射程未覆盖 holder 即形同虚设，本段补齐）：apps/electron/main/holder/**
//    生产 .ts（排除 __tests__——测试合法持有定时器与事件名，与①探针资产同哲学）+
//    packages/runtime holder-socket.ts / holder-process.ts。rpc-client.ts 同在
//    C-proc-31 scope，但它是 pi 协议合法消费方，词汇扫描对它恒红，不入本段，其侧
//    约束靠 review 维度承接。holder 源码允许「登记型时间戳」（写入 record / pid 文件
//    的元数据，不参与判死/自动恢复），逐行锚定豁免见 HOLDER_DATE_NOW_ALLOW，锚漂移
//    即红强制重审。
const root = fileURLToPath(new URL('../../../', import.meta.url))
const scannerRoot = join(root, 'scripts/compat')
const holderDirRelative = 'apps/electron/main/holder'
const holderRuntimeFilesRelative = [
  'packages/runtime/src/infra/pi/holder-socket.ts',
  'packages/runtime/src/infra/pi/holder-process.ts',
]
const protocol = await readFile(join(root, 'packages/runtime/src/infra/pi/pi-protocol.ts'), 'utf8')
const section = protocol.match(/export const PI_EVENT_NAMES = \[([\s\S]*?)\] as const/)?.[1] ?? ''
const names = [...section.matchAll(/'([^']+)'/g)].map((match) => match[1])

const WALLCLOCK_CALL = /\b(?:setTimeout|setInterval|Date\.now)\s*\(/

async function productionSources(directory) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => join(directory, entry.name))
    .sort()
}

async function holderProductionSources(directory, prefix) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue
      files.push(...await holderProductionSources(join(directory, entry.name), relative))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(relative)
    }
  }
  return files.sort()
}

// holder 生产源码 Date.now() 豁免登记：仅限登记型时间戳。新增豁免前先回答「这个
// 时间戳是否参与判死/自动恢复」，参与即不许。line 是行内容锚子串（不锚行号，防行
// 移静默放行）；代码漂移致锚失配 = 登记失效转红，须人工重审后再续登。
const HOLDER_DATE_NOW_ALLOW = [
  {
    file: 'apps/electron/main/holder/instance.ts',
    line: 'readonly spawnedAt = Date.now()',
    reason: '实例 record 登记字段（随 _spawn_boundary 与状态快照落盘），无时钟比较',
  },
  {
    file: 'apps/electron/main/holder/pid-file.ts',
    line: 'updatedAt: Date.now()',
    reason: 'pid 文件元数据只写不回读；生死判定走身份门与 stdin EOF',
  },
]

const problems = []
let vocabulary = true
let wallclock = true
for (const path of await productionSources(scannerRoot)) {
  const source = await readFile(path, 'utf8')
  if (names.some((name) => source.includes(`'${name}'`) || source.includes(`"${name}"`))) vocabulary = false
  if (WALLCLOCK_CALL.test(source)) wallclock = false
}
if (!vocabulary) problems.push('pi vocabulary leaked into compat scripts')
if (!wallclock) problems.push('wallclock decision leaked into compat scripts')

const allowances = new Map(HOLDER_DATE_NOW_ALLOW.map((allowance) => [allowance.file, allowance]))
const matchedAllowances = new Set()
const holderFiles = [
  ...await holderProductionSources(join(root, holderDirRelative), holderDirRelative),
  ...holderRuntimeFilesRelative,
]
for (const relative of holderFiles) {
  const source = await readFile(join(root, relative), 'utf8')
  for (const name of names) {
    if (source.includes(`'${name}'`) || source.includes(`"${name}"`)) {
      problems.push(`${relative}: pi event name '${name}' leaked into holder sources`)
    }
  }
  const lines = source.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!WALLCLOCK_CALL.test(line)) continue
    if (!line.includes('Date.now')) {
      problems.push(`${relative}:${index + 1}: setTimeout/setInterval leaked into holder sources`)
      continue
    }
    const allowance = allowances.get(relative)
    if (allowance && !matchedAllowances.has(relative) && line.includes(allowance.line)) {
      matchedAllowances.add(relative)
      continue
    }
    problems.push(`${relative}:${index + 1}: Date.now() in holder sources without allowance (register in HOLDER_DATE_NOW_ALLOW or remove)`)
  }
}
for (const allowance of HOLDER_DATE_NOW_ALLOW) {
  if (matchedAllowances.has(allowance.file)) continue
  problems.push(`${allowance.file}: stale Date.now() allowance — anchor '${allowance.line}' matches no line (${allowance.reason})`)
}

if (problems.length > 0) {
  throw new Error(`static guard failed:\n${problems.map((problem) => `- ${problem}`).join('\n')}`)
}
console.log('no-pi-vocabulary')
console.log('no-wallclock-timeout')
