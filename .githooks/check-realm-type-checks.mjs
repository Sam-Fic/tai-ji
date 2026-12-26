#!/usr/bin/env node
/**
 * check-realm-type-checks.mjs — 跨 realm 敏感类型的 `instanceof` 判型检查（vmThreads 池防再发）。
 *
 * 拦什么：`packages/renderer/src` 与 `packages/ui/src`（源码 + 测试）对跨 realm 敏感类型写
 *   `x instanceof <Type>`。敏感类型 = 操作数常由宿主侧构造的类型族：ArrayBuffer / SharedArrayBuffer /
 *   DataView / ArrayBufferView / TypedArray 族 / File / Blob / FileReader / FormData / ImageData /
 *   ImageBitmap / OffscreenCanvas / MessagePort / MessageChannel / ReadableStream / WritableStream /
 *   TransformStream。
 *
 * 为什么：renderer 默认档 vitest 池 = `vmThreads`（packages/renderer/vitest.config.ts），每个测试
 *   文件在全新 VM 上下文求值——内建类 `ArrayBuffer` 等按文件各有一份；happy-dom 的 FileReader
 *   等宿主侧代码构造的产物落宿主 realm，对 VM 内建类 `instanceof` 恒 false。试点红集 5 用例出自
 *   `useImageAttachment.ts` 的 `buf instanceof ArrayBuffer`（修法 = `Object.prototype.toString.call(buf)
 *   === '[object ArrayBuffer]'`，toStringTag 不依赖构造所属 realm）。forks / threads 池单 realm 永不
 *   触发，所以这类写法只能在 vm 池下暴露——本检查把「写的时候」变成红灯。规则全文 =
 *   docs/testing/test-duration-optimization.md「vm 池（vmThreads）与 realm 规则」节。
 *
 * 不在敏感词表（有意）：`Error` / `Promise` / `Object` / `Array` / `Map` / `Date` 等——它们跨 realm
 *   同样身份不同，但在 DOM 包里实例几乎全由 VM 内产品代码构造：两包 130 处 `instanceof Error` 在
 *   vmThreads 试点全量轮无一跨 realm 操作数命中（157 行 `instanceof <内建类>` 只命中 ArrayBuffer
 *   一处）；列入只会制造噪声。出现真实跨 realm 命中再加。DOM 类（HTMLElement / Node / Event）
 *   不列入：它们是 happy-dom 挂在 Window 上的属性，实例与构造同属宿主 happy-dom，vm 下判定一致。
 *
 * 范围：仓库相对路径以 SCAN_PREFIXES 开头、后缀命中 SOURCE_FILE_RE 的文件（含 .vue 的 script 块）。
 *   行内 / 块注释与字符串字面量剥除后匹配（注释里的示例、`toThrow('... instanceof ...')` 不误报）。
 *
 * 用法：
 *   node .githooks/check-realm-type-checks.mjs <file...>   # pre-commit：只查传入文件（仍按前缀自筛）
 *   node .githooks/check-realm-type-checks.mjs             # 无参：全量扫描（git ls-files 两包 src）
 *
 * 豁免：ALLOWLIST（下方登记表，唯一登记处，路径 → 理由，逐条附理由，禁止整类放宽）。登记前提 =
 *   两端操作数确属同一 realm（例如只对 VM 内自构对象判定）；拿不准就不登记，改 toStringTag 判型。
 */
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { isAbsolute, join, relative, sep } from 'node:path'

const SCAN_PREFIXES = ['packages/renderer/src/', 'packages/ui/src/']
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|vue)$/

/** 跨 realm 敏感类型词表（判定按 `instanceof` 右侧标识符的最后一段比对，`globalThis.ArrayBuffer` 同样命中）。 */
const REALM_SENSITIVE_TYPES = new Set([
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'ArrayBufferView',
  'Uint8Array',
  'Uint8ClampedArray',
  'Uint16Array',
  'Uint32Array',
  'BigUint64Array',
  'Int8Array',
  'Int16Array',
  'Int32Array',
  'BigInt64Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'File',
  'Blob',
  'FileReader',
  'FormData',
  'ImageData',
  'ImageBitmap',
  'OffscreenCanvas',
  'MessagePort',
  'MessageChannel',
  'ReadableStream',
  'WritableStream',
  'TransformStream',
])

/** 文件级豁免登记表（唯一登记处）：仓库相对路径 → 理由。 */
const ALLOWLIST = new Map([
  // '<仓库相对路径>': '<理由：两端操作数为何同 realm / 为何无法改 toStringTag>',
])

const INSTANCEOF_RE = /\binstanceof\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g

const STRING_LITERAL_RE = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g

/** 行注释：跳过到行尾（不吃掉换行）。 */
function skipLineCommentEnd(src, i) {
  let j = i
  while (j < src.length && src[j] !== '\n') j++
  return j
}

/** 块注释：内部换行保留到输出（保行号），返回闭合标记之后的下标。 */
function skipBlockCommentEnd(src, i, acc) {
  let j = i + 2
  while (j < src.length && !(src[j] === '*' && src[j + 1] === '/')) {
    if (src[j] === '\n') acc.out += '\n'
    j++
  }
  return j + 2
}

/** 复制一个代码字符到输出（注释段整体跳过）；返回下一个待处理下标。 */
function copyCodeChar(src, i, state, acc) {
  const c = src[i]
  if (state.quote !== null) {
    acc.out += c
    if (c === '\\') {
      acc.out += src[i + 1] ?? ''
      return i + 2
    }
    if (c === state.quote) state.quote = null
    return i + 1
  }
  if (c === "'" || c === '"' || c === '`') {
    state.quote = c
    acc.out += c
    return i + 1
  }
  const next = src[i + 1]
  if (c === '/' && next === '/') return skipLineCommentEnd(src, i)
  if (c === '/' && next === '*') return skipBlockCommentEnd(src, i, acc)
  acc.out += c
  return i + 1
}

/** 剥除注释（保留换行以维持行号）；字符串字面量（' " `）内的内容原样保留但不参与注释判定。 */
function stripComments(src) {
  const acc = { out: '' }
  const state = { quote: null }
  let i = 0
  while (i < src.length) {
    i = copyCodeChar(src, i, state, acc)
  }
  // 字符串字面量替换为等长空白（保行号、防字面量内容误报）
  return acc.out.replace(STRING_LITERAL_RE, (s) => s.replace(/[^\n]/g, ' '))
}

function toRepoRel(file) {
  const norm = file.split(sep).join('/')
  if (isAbsolute(file)) return relative(process.cwd(), file).split(sep).join('/')
  return norm
}

function inScope(rel) {
  return SCAN_PREFIXES.some((p) => rel.startsWith(p)) && SOURCE_FILE_RE.test(rel)
}

function scanFile(rel, abs) {
  if (ALLOWLIST.has(rel)) return { skipped: true, hits: [] }
  let src
  try {
    src = readFileSync(abs, 'utf8')
  } catch {
    return { skipped: true, hits: [] } // 已删除 / 不可读（staged 清单与磁盘竞态）
  }
  const code = stripComments(src)
  const hits = []
  let m
  INSTANCEOF_RE.lastIndex = 0
  while ((m = INSTANCEOF_RE.exec(code)) !== null) {
    const parts = m[1].split('.')
    const type = parts[parts.length - 1]
    if (!REALM_SENSITIVE_TYPES.has(type)) continue
    const line = code.slice(0, m.index).split('\n').length
    const raw = src.split('\n')[line - 1]?.trim() ?? ''
    hits.push({ line, type, text: raw.slice(0, 120) })
  }
  return { skipped: false, hits }
}

function collectAllFiles() {
  const out = execSync(`git ls-files ${SCAN_PREFIXES.map((p) => `"${p}"`).join(' ')}`, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return out.split('\n').filter(Boolean)
}

const args = process.argv.slice(2).filter(Boolean)
const candidates = (args.length > 0 ? args : collectAllFiles()).map(toRepoRel).filter(inScope)

const failures = []
let scanned = 0
let skipped = 0
for (const rel of candidates) {
  const abs = isAbsolute(rel) ? rel : join(process.cwd(), rel)
  const r = scanFile(rel, abs)
  if (r.skipped) {
    if (ALLOWLIST.has(rel)) skipped++
    continue
  }
  scanned++
  for (const h of r.hits) failures.push({ file: rel, ...h })
}

if (failures.length > 0) {
  console.error(`[check-realm-type-checks] 命中 ${failures.length} 处跨 realm 敏感类型的 instanceof 判型：`)
  for (const f of failures) console.error(`  ${f.file}:${f.line}  instanceof ${f.type}  ${f.text}`)
  console.error('[FIX] vmThreads 池每个测试文件一个新 realm：宿主侧（happy-dom FileReader / fetch / structuredClone 等）构造的产物')
  console.error('[FIX]   对 VM 内建类 instanceof 恒 false，forks / threads 下永不暴露。改法 = Object.prototype.toString.call(x) === \'[object ArrayBuffer]\'（toStringTag 不依赖 realm）')
  console.error('[FIX]   两端确属同一 realm 的合法位置 → 在本脚本 ALLOWLIST 登记路径与理由（禁止整类放宽）')
  console.error('[FIX] 规则见 docs/testing/test-duration-optimization.md「vm 池（vmThreads）与 realm 规则」节')
  process.exit(1)
}
console.log(`[check-realm-type-checks] 通过（扫描 ${scanned} 个文件${skipped > 0 ? `，豁免跳过 ${skipped} 个` : ''}）`)
