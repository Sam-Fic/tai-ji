/**
 * [frontend-incremental T1] ADR 引用一致性静态扫描。
 *
 * 验收语义（acceptance.md T1，覆盖 G3/F21）：本次改动不得引入对未登记/已翻案决策的
 * 依赖——判定面 = 本次改动新增行（git diff BASE..HEAD 的 + 行）中的 ADR-#### 引用：
 * - 在册且非 SUPERSEDED → 合法；
 * - 引用 SUPERSEDED 条目：仅当同行带否决/历史语境词（否决/退役/已否/不再/取代/翻案/
 *   SUPERSEDED，如「ADR-0208 否决行为」）为历史性提及，不构成对已翻案决策的现行依赖；
 *   其余违规。
 *   口径说明：文件全量扫描会把存量行引用算进「本次改动」（如 shared/src/index.ts 的
 *   ADR-0207 提及系早期 commit 引入），BASE..HEAD 新增行才是本次改动的准确承载面。
 * - ADR-0069（内存活性治理「维持不治为默认」，翻案条款「翻案需新实测压力数据」的
 *   登记锚，G3 指向 decisions.md:298）条目在册；若本次改动新增行出现 ADR-0069 引用
 *   （翻案声明面），该条目必须已带修订注记（[AMENDED / [SUPERSEDED），防「私下翻案不登记」。
 *
 * 自身排除（P-07-1）：本文件自身从「新增行」判定面排除——本文件头说明行必然提及
 * 被检 ADR（T1 语义的说明书），BASE..HEAD 一旦包含本文件的新增/修改（扫描器自身的
 * 交付 diff），说明行引用就会被误计为「本次改动对决策的依赖声明」——自指污染。排除
 * 只作用于本文件，其他文件（含 probes/ 兄弟探针）的引用照常检出。
 *
 * 零 npm 依赖：只读 git 与文件系统。PASS = 输出 ADR_CHECK_OK 且 exit 0。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const BASE = '0ba0bf907'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const decisionsPath = join(repoRoot, 'docs/adr/decisions.md')
/** 自身文件（相对 repo root；addedLineRefs 判定面排除，理由见文件头「自身排除」）。 */
const SELF_FILE = 'scripts/probes/frontend-incremental-adr-check.mjs'

/** 否决/历史语境词：引用 SUPERSEDED 条目时同行为历史性提及（非现行依赖）的判定词 */
const HISTORICAL_CONTEXT = /否决|退役|已否|不再|取代|翻案|SUPERSEDED|已删除|随 ADR/

/**
 * 收集本次改动新增行（git diff BASE..HEAD 的 + 行）中的 ADR 引用。
 * @returns {Array<{ id: string, file: string, lineText: string }>}
 */
function addedLineRefs() {
  const out = execFileSync('git', ['diff', `${BASE}..HEAD`, '-U0', '--'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const refs = []
  let currentFile = ''
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ b/')) currentFile = line.slice(6)
    else if (line.startsWith('+') && !line.startsWith('+++') && currentFile !== SELF_FILE) {
      for (const match of line.matchAll(/ADR-\d{4}/g)) {
        refs.push({ id: match[0], file: currentFile, lineText: line.slice(1) })
      }
    }
  }
  return refs
}

/**
 * 解析 decisions.md 条目表。
 *
 * 条目形态（文件内实际形态已逐行核对）：`### ADR-XXXX 标题`（一个标题可复合多编号，如
 * `### ADR-0013 / ADR-0014（digest）`）。
 *
 * 翻案/修订注记行 `> [SUPERSEDED-by-ADR-XXXX] ...` / `> [AMENDED...] ...` 的**归属 =
 * 行距最近的 `### ` 标题**（前置注记与尾注冗余并存——同一批注记在相邻条目一前一后各挂
 * 一份，如 ADR-0210 的 SUPERSEDED 前置注记与尾注；最近标题规则对全部在案注记得出
 * 一致归属），同条目多份注记语义合并。已否谱系区另行使用列表行形态
 * `- **ADR-XXXX** 描述——已否原因`，同样解析为 superseded。
 *
 * AMENDED ≠ SUPERSEDED：[AMENDED] 是「修订后现行有效」（如 ADR-0205/0206 交互层机制
 * 被 ADR-0209 原样复用并标注 AMENDED），只有 [SUPERSEDED] 表示决策已翻案。
 * @returns {Map<string, { superseded: boolean, amended: boolean }>}
 */
function parseDecisions(text) {
  const lines = text.split('\n')
  /** @type {Array<{ line: number, ids: string[] }>} */
  const titles = []
  /** @type {Array<{ line: number, kind: 'superseded' | 'amended' }>} */
  const annotations = []
  /** @type {Array<{ line: number, ids: string[] }>} */
  const rejectedListRows = []
  lines.forEach((line, index) => {
    if (line.startsWith('### ')) {
      titles.push({ line: index, ids: [...line.matchAll(/ADR-\d{4}/g)].map((m) => m[0]) })
      return
    }
    if (/^>\s*\[SUPERSEDED/.test(line)) annotations.push({ line: index, kind: 'superseded' })
    else if (/^>\s*\[AMENDED/.test(line)) annotations.push({ line: index, kind: 'amended' })
    const listRow = line.match(/^\s*-\s+\*\*(ADR-\d{4})\*\*/)
    if (listRow !== null) rejectedListRows.push({ line: index, ids: [listRow[1]] })
  })
  const entries = new Map()
  const ensure = (id) => {
    let entry = entries.get(id)
    if (entry === undefined) {
      entry = { superseded: false, amended: false }
      entries.set(id, entry)
    }
    return entry
  }
  for (const title of titles) for (const id of title.ids) ensure(id)
  // 已否谱系列表行：明确翻案清单（列表行所在条目即已否）
  for (const row of rejectedListRows) {
    ensure(row.ids[0]).superseded = true
  }
  // 注记行归属 = 行距最近的标题行（标题行自身位置也算距离 0 基准的邻近行）
  for (const note of annotations) {
    let nearest = null
    let nearestDist = Number.POSITIVE_INFINITY
    for (const title of titles) {
      const dist = Math.abs(title.line - note.line)
      if (dist < nearestDist) {
        nearestDist = dist
        nearest = title
      }
    }
    if (nearest === null) continue
    for (const id of nearest.ids) {
      if (note.kind === 'superseded') ensure(id).superseded = true
      else ensure(id).amended = true
    }
  }
  return entries
}

/** 引用 id → 出现文件（同文件去重，保持首次出现顺序）。 */
function collectHoldersById(refs) {
  const holdersById = new Map()
  for (const ref of refs) {
    const holders = holdersById.get(ref.id) ?? []
    if (!holders.includes(ref.file)) holders.push(ref.file)
    holdersById.set(ref.id, holders)
  }
  return holdersById
}

/** 单条引用 id 的判定：不在册 / SUPERSEDED（历史性提及例外）/ 在册合法。 */
function checkHeldAdrRef(id, { decisions, refs, holdersById, violations }) {
  const entry = decisions.get(id)
  if (entry === undefined) {
    violations.push(`${id} 引用于新增行 ${holdersById.get(id)?.join(', ')} —— decisions.md 不在册`)
    return
  }
  if (entry.superseded) {
    const historical = refs.filter((ref) => ref.id === id && HISTORICAL_CONTEXT.test(ref.lineText))
    if (historical.length === refs.filter((ref) => ref.id === id).length) {
      console.log(`ADR_OK ${id}（历史性提及，非现行依赖）: ${holdersById.get(id)?.join(', ')}`)
      return
    }
    violations.push(`${id} 引用于新增行 ${holdersById.get(id)?.join(', ')} —— 条目已 SUPERSEDED 且存在非历史语境引用`)
    return
  }
  console.log(`ADR_OK ${id} (${holdersById.get(id)?.length} file(s))`)
}

/** ADR-0069 检查：翻案条款登记锚在册（G3 锚 decisions.md:298）；本次改动新增行若引用它
 *  （翻案声明面），条目必须已带修订注记——未引用时在册即可。 */
function checkAdr0069(decisions, refs, violations) {
  const entry0069 = decisions.get('ADR-0069')
  const refs0069 = refs.filter((ref) => ref.id === 'ADR-0069')
  if (entry0069 === undefined) {
    violations.push('ADR-0069 翻案条款登记锚缺失（decisions.md 无该条目，G3 要求在册）')
    return
  }
  if (refs0069.length > 0 && !entry0069.amended && !entry0069.superseded) {
    violations.push(
      `ADR-0069 被本次改动新增行引用（${[...new Set(refs0069.map((ref) => ref.file))].join(', ')}）但条目无 [AMENDED]/[SUPERSEDED] 修订注记 —— 翻案未登记`,
    )
    return
  }
  console.log(`ADR_OK ADR-0069 在册（翻案条款登记锚），本次改动新增行引用 ${refs0069.length === 0 ? '无（零翻案声明面）' : refs0069.length + ' 处'}`)
}

/** 有违规时逐条输出并 exit(1)。 */
function exitOnViolations(violations) {
  if (violations.length === 0) return
  console.error(`ADR_CHECK_FAIL ${violations.length} violation(s):`)
  for (const v of violations) console.error(`  - ${v}`)
  process.exit(1)
}

function main() {
  const decisionsText = readFileSync(decisionsPath, 'utf8')
  const decisions = parseDecisions(decisionsText)

  /** @type {Array<{ id: string, file: string, lineText: string }>} 本次改动新增行的 ADR 引用 */
  const refs = addedLineRefs()
  /** @type {Map<string, string[]>} 引用 id → 出现文件 */
  const holdersById = collectHoldersById(refs)

  /** @type {string[]} */
  const violations = []
  const ctx = { decisions, refs, holdersById, violations }
  for (const id of [...holdersById.keys()].sort()) checkHeldAdrRef(id, ctx)
  checkAdr0069(decisions, refs, violations)
  exitOnViolations(violations)
  console.log(`scanned ${refs.length} added-line ADR ref(s), ${holdersById.size} distinct id(s)`)
  console.log('ADR_CHECK_OK')
}

main()
