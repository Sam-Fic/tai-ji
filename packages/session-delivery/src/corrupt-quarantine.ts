/**
 * corruptLines 隔离（D4 v2 单源；[C02-1]/[C05-1]/[C05-2] 修复语义）。
 *
 * 语义：投递记录文件出现损坏行（坏 JSON / 掉电·ENOSPC 半行 / 已知行型形状不符）时
 * **隔离而非永久停摆**——损坏行原文归档到侧文件 `<file>.corrupt`（追加语义，取证与
 * 人工恢复入口），完好前缀照常重放；隔离是 fail-visible（归档动作与数量经 log 上报 +
 * loadAll().corruptLines 保持可见），不是静默吞。
 *
 * 落点（约束）：隔离逻辑在**读侧消费方**（本模块 = session-delivery 内核包单源，
 * 由 runtime registry 装配点 `withCorruptLineQuarantine` 应用），不在 disk-store 内
 * 实现；store 只通过 `recordFileInfo` 元数据暴露 (file, fs)。
 *
 * 形态裁决（append-only fs 面可完成，机器可判定）：
 * - 侧文件归档：损坏行原文逐行追加 `<file>.corrupt`，同文本去重（重启重复发现同一
 *   坏行不重复归档）；主文件不物理截断（注入 fs 仅 append/read/exists 四操作，无
 *   truncate/write 权限面）——折叠层（disk-store replayFile 形状门）对坏行跳过计数，
 *   重放消费方以「隔离已发生」分支放行完好部分（见 runtime registry replayDeliveries）。
 * - 尾部半行终结（1b 焊接防御）：掉电/ENOSPC 部分写留下的**无终止符尾行**会与下一次
 *   persist 的 append 焊成一条坏行（新承诺「进程内已落盘、重启后消失」）——发现尾行
 *   非空且无 `\n` 终止符时补写终止符，把半行定格为独立坏行（随后照常归档），后续
 *   append 恒落干净行。
 */
import { outboxLineShapeError, type DiskStoreFs } from './disk-store.js'
import type { DeliveryStore } from './types.js'

/** 隔离信息查询形态（被包装 store 的实现侧扩展，非 DeliveryStore 端口成员）。 */
export interface CorruptQuarantineInfo { // oe-exempt:20261210:framework:隔离信息查询契约形态（registry D4 分支结构化收窄消费面，单实现常态同 DiskStoreLoadAllResult）
  /** 本 store 实例生命周期内发现的损坏行数（含已在侧文件归档过的重复发现）。 */
  readonly quarantined: number
}

type QuarantineLog = (message: string, err?: unknown) => void

/**
 * 结构化收窄：store 是否携带隔离装配元数据（`recordFileInfo`）。内存替身 / 测试 stub
 * 不携带 → undefined = 隔离不可用（重放 D4 分支走保守上报降级路径）。
 */
export function corruptQuarantineTargetOf(store: DeliveryStore): { file: string; fs: DiskStoreFs } | undefined {
  const candidate = store as Partial<{ recordFileInfo?: { file?: unknown; fs?: unknown } }>
  const info = candidate.recordFileInfo
  if (typeof info?.file !== 'string' || info.file === '') return undefined
  if (typeof info.fs !== 'object' || info.fs === null) return undefined
  return { file: info.file, fs: info.fs as DiskStoreFs }
}

/**
 * 结构化收窄：被包装 store 的隔离信息查询（runtime registry 重放 D4 分支消费）。
 * undefined = 该 store 未被隔离包装（隔离不可用）。
 */
export function corruptQuarantineInfoOf(
  store: DeliveryStore,
): (() => CorruptQuarantineInfo) | undefined {
  const candidate = store as Partial<{ corruptQuarantineInfo: () => CorruptQuarantineInfo }>
  return typeof candidate.corruptQuarantineInfo === 'function'
    ? candidate.corruptQuarantineInfo.bind(store)
    : undefined
}

type QuarantineRowKind = 'record' | 'terminal' | 'ok' | 'other'

interface QuarantineValidRow { lineIndex: number; id: string; kind: QuarantineRowKind }

interface QuarantineCorruptLine {
  text: string
  salvageStart: number
  salvage?: unknown
  extraSalvages?: unknown[]
}

/** 行内 id 提取（顶层 id 优先，record 行嵌套 r.id 兼容——两种行形的身份键）。 */
function quarantinedRowIdOf(row: unknown): string | undefined {
  const r = row as { t?: unknown; id?: unknown; r?: { id?: unknown } }
  if (typeof r?.id === 'string' && r.id !== '') return r.id
  if (typeof r?.r?.id === 'string' && r.r.id !== '') return r.r.id
  return undefined
}

/** kind 行型分类：record / terminal（settled·ack·discard）/ ok / other（meta 等无判重语义行型）。 */
function quarantinedRowKindOf(row: unknown): QuarantineRowKind {
  const t = (row as { t?: unknown }).t
  if (t === 'record') return 'record'
  if (t === 'settled' || t === 'ack' || t === 'discard') return 'terminal'
  if (t === 'ok') return 'ok'
  return 'other'
}

/**
 * 尾部半行终结（[C05-1] 1b 焊接防御）：非空且无终止符的尾行补写 `\n`——补写前
 * persist 的 append 会与半行焊成一条坏行（新承诺重启后消失）。
 */
function terminateUnterminatedTail(fs: DiskStoreFs, file: string, raw: string, log: QuarantineLog): void {
  if (raw === '' || raw.endsWith('\n')) return
  const tail = raw.slice(raw.lastIndexOf('\n') + 1)
  if (tail.trim() === '') return
  fs.appendFileSync(file, '\n') // [C05-1] 尾部半行终结（删则下次 append 与半行焊接、新承诺重启后消失）
  log(`[delivery-records] unterminated tail fragment terminated (crash/ENOSPC partial-write form), file=${file}`)
}

/** 全文件合法行索引（分行型去重守卫 + 焊接行后序终局守卫的扫描面）。 */
function collectQuarantineValidRows(lines: readonly string[]): QuarantineValidRow[] {
  const validRows: QuarantineValidRow[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (outboxLineShapeError(parsed) !== undefined) continue
    const id = quarantinedRowIdOf(parsed)
    if (id === undefined) continue
    validRows.push({ lineIndex: i, id, kind: quarantinedRowKindOf(parsed) })
  }
  return validRows
}

/** 焊接行续接提取的出现点收集：行内全部 `{"t":"` 位置，自右向左严格递减（终止性：段数有限）。 */
function collectSalvageStarts(trimmed: string): number[] {
  const starts: number[] = []
  let searchFrom = trimmed.length
  for (;;) {
    const at = trimmed.lastIndexOf('{"t":"', searchFrom - 1)
    // at <= 0 终止：无更早出现点（行首 0 处的候选不可提取——若 slice(0) 完整合法则
    // 整行已 wellFormed，不会进入坏行分支；且 fromIndex<=0 时 lastIndexOf 钳到 0，
    // 不终止会死循环）。
    if (at <= 0) break
    starts.push(at)
    searchFrom = at
  }
  return starts
}

/** 单个出现点的段解析（段区间 = [at, 右邻出现点或行尾)：相邻出现点为界逐段独立解析）。 */
function parseSalvageCandidate(trimmed: string, at: number, end: number): unknown | undefined {
  let candidate: unknown
  try {
    candidate = JSON.parse(trimmed.slice(at, end))
  } catch {
    return undefined
  }
  if (outboxLineShapeError(candidate) !== undefined) return undefined
  if (quarantinedRowIdOf(candidate) === undefined) return undefined
  return candidate
}

/**
 * [DR-3] 守卫分行型：record 候选维持原两守卫（同 id 任意合法行在册 = 重启重复提取
 * 去重 / 防覆盖既有折叠态；本行之后同 id 终局/弃置行 = 序倒置翻转折叠态）；
 * terminal/ok 候选仅拒「同型同行已在册」与「同 id record 行在本行之后」——焊接在
 * 坏行尾部的终局/弃置行因同 id record 天然在册是常态前置（撤销/取消先写 record），
 * 判「重复」不提取会让撤销意图丢失（重启重放把已撤销承诺补投复活，C02-1 修复目的
 * 被守卫抵消）。settled 丢失由重放自愈/可丢不再单列（ok 丢失同理可丢索引）。
 */
function salvageRowAccepted(validRows: readonly QuarantineValidRow[], lineIndex: number, sid: string, candidateKind: QuarantineRowKind): boolean {
  const duplicateElsewhere =
    candidateKind === 'record'
      ? validRows.some((v) => v.id === sid)
      : validRows.some((v) => v.id === sid && v.kind === candidateKind) // [DR-3] terminal/ok 仅同型在册才拒（record 在册是常态前置不构成重复）
  const recordAfter = validRows.some((v) => v.lineIndex > lineIndex && v.id === sid && v.kind === 'record')
  const terminalAfter =
    candidateKind === 'record'
      ? validRows.some((v) => v.lineIndex > lineIndex && v.id === sid && v.kind === 'terminal')
      : false // terminal/ok 候选无翻转面：后置 terminal 不被前置折叠序倒置（folded 语义与序无关）
  return !duplicateElsewhere && !(recordAfter || terminalAfter)
}

/**
 * 单坏行的焊接续接提取（[C02-3b] 掉电/ENOSPC 部分写后恢复空间的新承诺与半行同物理行；
 * [DR-3] 终局/弃置行同权提取）：先收集行内全部 `{"t":"` 出现点，相邻两点为界逐段
 * 解析——GUI cancel/drain 的 ack 行缺换行 + discard 行焊接同一物理行 = 两行都要提取
 *（单点向行尾切片会把中间段连后随行一起解析而失败）；可提取段按行内原序回主文件
 * 参与折叠（append-only 修复）；坏行前缀片段照常归档。
 */
function salvageCandidatesOf(trimmed: string, lineIndex: number, validRows: readonly QuarantineValidRow[]): Array<{ at: number; row: unknown }> {
  const starts = collectSalvageStarts(trimmed)
  const salvages: Array<{ at: number; row: unknown }> = []
  for (let k = 0; k < starts.length; k++) {
    const at = starts[k] as number
    const end = k === 0 ? trimmed.length : (starts[k - 1] as number)
    const candidate = parseSalvageCandidate(trimmed, at, end)
    if (candidate === undefined) continue
    const sid = quarantinedRowIdOf(candidate) as string
    if (!salvageRowAccepted(validRows, lineIndex, sid, quarantinedRowKindOf(candidate))) continue
    salvages.push({ at, row: candidate })
  }
  return salvages
}

/**
 * 单坏行扫描（合法行返回 undefined 不归档不计损；坏行返回含焊接提取结果的归档条目）。
 * 回填按行内原序（at 升序）：折叠序与原物理序一致（settled → discard 等多行焊接时
 * 保持磁盘权威序），不按发现序倒装。
 */
function scanCorruptQuarantineLine(trimmed: string, lineIndex: number, validRows: readonly QuarantineValidRow[]): QuarantineCorruptLine | undefined {
  let wellFormed = false
  try {
    wellFormed = outboxLineShapeError(JSON.parse(trimmed)) === undefined
  } catch {
    wellFormed = false
  }
  if (wellFormed) return undefined // 合法行（含词表外未知行型）：不归档不计损
  const salvages = salvageCandidatesOf(trimmed, lineIndex, validRows)
  salvages.sort((a, b) => a.at - b.at)
  const salvage = salvages[0]?.row
  const salvageStart = salvages.length > 0 ? (salvages[0] as { at: number }).at : trimmed.length
  const extraSalvages = salvages.slice(1).map((s) => s.row)
  return {
    text: trimmed,
    salvageStart,
    ...(salvage !== undefined ? { salvage } : {}),
    ...(extraSalvages.length > 0 ? { extraSalvages } : {}),
  }
}

/** 损坏行扫描主体（合法行索引扫描 + 逐坏行焊接提取）。 */
function scanCorruptQuarantineLines(raw: string): QuarantineCorruptLine[] {
  const lines = raw.split('\n')
  const validRows = collectQuarantineValidRows(lines)
  const corrupt: QuarantineCorruptLine[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '') continue
    const entry = scanCorruptQuarantineLine(trimmed, i, validRows)
    if (entry !== undefined) corrupt.push(entry)
  }
  return corrupt
}

/** 已归档片段集合（同文本去重防重启重复归档；侧文件不存在 = 空集）。 */
function loadArchivedFragments(fs: DiskStoreFs, sideFile: string): Set<string> {
  const archived = new Set<string>()
  if (fs.existsSync(sideFile)) {
    for (const line of fs.readFileSync(sideFile, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed !== '') archived.add(trimmed)
    }
  }
  return archived
}

/**
 * 单坏行的覆盖判定（[DG-3] 只读评估的消费谓词）：行内全部可解析完控行候选逐一核对——
 * 候选已作为合法行在册（同 id 同型；此前隔离焊接已落盘）= 覆盖；任一候选不在册 =
 * 未覆盖（焊接守卫对它同样不救：守卫拒收的正是「已在册」与「序倒置」，前者覆盖、
 * 后者隔离通道也无能为力）。无任何可解析候选（完全残行）= 未覆盖（内容不可知，
 * 可能吞有 record 行）。与 archive 路径的提取面同一扫描器（scanCorruptQuarantineLines /
 * collectSalvageStarts），判定口径不漂移。
 */
function corruptLineCoveredOf(trimmed: string, validRows: readonly QuarantineValidRow[]): boolean {
  const starts = collectSalvageStarts(trimmed)
  let candidateSeen = false
  for (let k = 0; k < starts.length; k++) {
    const at = starts[k] as number
    const end = k === 0 ? trimmed.length : (starts[k - 1] as number)
    let candidate: unknown
    try {
      candidate = JSON.parse(trimmed.slice(at, end))
    } catch {
      continue
    }
    if (outboxLineShapeError(candidate) !== undefined) continue
    const sid = quarantinedRowIdOf(candidate)
    if (sid === undefined) continue
    candidateSeen = true
    const kind = quarantinedRowKindOf(candidate)
    const inRegistry = validRows.some((v) => v.id === sid && (kind === 'record' ? true : v.kind === kind))
    if (!inRegistry) return false
  }
  return candidateSeen
}

/**
 * 归档（移入侧文件，追加语义；同文本去重防重启重复归档）。提取成功的行为坏行前缀。
 * 返回焊接提取回主文件的行数。
 */
function archiveCorruptQuarantineLines(fs: DiskStoreFs, file: string, corrupt: readonly QuarantineCorruptLine[], log: QuarantineLog): number {
  const sideFile = `${file}.corrupt`
  const archived = loadArchivedFragments(fs, sideFile)
  let salvagedCount = 0
  for (const entry of corrupt) {
    // [DR-3] 多候选按行内原序回填（首候选走 salvage 通道，余者随 extraSalvages 同批）。
    const rowsToAppend = entry.salvage !== undefined
      ? [entry.salvage, ...(entry.extraSalvages ?? [])]
      : (entry.extraSalvages ?? [])
    for (const row of rowsToAppend) {
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`) // 焊接完控行回主文件（删行 = 焊接提取整体失效，撤销/终局意图随坏行归档丢失）
      salvagedCount += 1
      log(`[delivery-records] welded complete row salvaged from corrupt line and re-appended, file=${file}, id=${quarantinedRowIdOf(row) ?? '?'}`)
    }
    const fragment = entry.text.slice(0, entry.salvageStart).trim()
    if (fragment !== '' && !archived.has(fragment)) {
      fs.appendFileSync(sideFile, `${fragment}\n`)
      archived.add(fragment)
    }
  }
  return salvagedCount
}

/**
 * 隔离主体（同步、幂等、append-only）：返回本文件发现的损坏行数。读失败原样上抛
 * （调用方装配点捕获后按「隔离不可用」降级，不阻断 store 消费）。
 */
export function quarantineCorruptLines(fs: DiskStoreFs, file: string, log: QuarantineLog): number {
  if (!fs.existsSync(file)) return 0
  const raw = fs.readFileSync(file, 'utf8')
  terminateUnterminatedTail(fs, file, raw, log)
  const corrupt = scanCorruptQuarantineLines(raw)
  if (corrupt.length === 0) return 0
  const salvagedCount = archiveCorruptQuarantineLines(fs, file, corrupt, log)
  const sideFile = `${file}.corrupt`
  log(
    `[delivery-records] ${corrupt.length} corrupt line(s) quarantined to ${sideFile}` +
      (salvagedCount > 0 ? `, ${salvagedCount} welded row(s) salvaged` : '') +
      ' — intact part replayed (D4 v2)',
  )
  return corrupt.length
}

/** [DG-3] 只读损坏评估结果（countUnsettledOf / 扩展宿主计数读点消费）。 */
export interface CorruptAssessInfo {
  /** 损坏行总数（含已被提取覆盖的——隔离过的文件坏行主体不物理截断，恒在扫描面）。 */
  readonly corruptLines: number
  /** 未被提取覆盖的损坏行数（折叠视图可能永久漏计这些行内的承诺）。 */
  readonly uncoveredLines: number
}

/**
 * [DG-3] 损坏行只读评估（assess 与 archive 分离；计数读点专用）：不补终止符、不写
 * 侧文件、不焊接回主文件（零写副作用——close/归档回执路径不做隔离写），只回答
 * 「损坏行是否已被提取覆盖」：覆盖 = 行内全部完控行候选已作为合法行在册（此前隔离
 * 焊接落盘，折叠视图完整）；未覆盖 = 存在既不在册、隔离通道也救不回的候选（折叠视图
 * 可能永久漏计该承诺——计数不可知）。文件无损坏行返回 undefined。读失败原样上抛
 * （调用方按读失败同族口径归 undefined）。
 */
export function assessCorruptLines(
  fs: Pick<DiskStoreFs, 'existsSync' | 'readFileSync'>,
  file: string,
): CorruptAssessInfo | undefined {
  if (!fs.existsSync(file)) return undefined
  const raw = fs.readFileSync(file, 'utf8')
  const lines = raw.split('\n')
  const validRows = collectQuarantineValidRows(lines)
  let corruptLines = 0
  let uncoveredLines = 0
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '') continue
    if (scanCorruptQuarantineLine(trimmed, i, validRows) === undefined) continue
    corruptLines += 1
    if (!corruptLineCoveredOf(trimmed, validRows)) uncoveredLines += 1
  }
  if (corruptLines === 0) return undefined
  return { corruptLines, uncoveredLines }
}

/**
 * 读侧消费方包装（装配点 = runtime registry buildRuntime；store 方法消费前完成一次
 * 隔离）。无元数据的 store（内存替身）原样返回（零行为变化）；隔离执行失败（读失败
 * 等）不阻断装配——quarantined 保持 0，重放 D4 分支按「隔离不可用」保守处置。
 */
export function withCorruptLineQuarantine(
  store: DeliveryStore | undefined,
  log: QuarantineLog,
): (DeliveryStore & {
  corruptQuarantineInfo(): CorruptQuarantineInfo
  /** [DG-3] 隔离装配元数据透传（原 store 携带时）：计数读点只读评估入口。 */
  recordFileInfo?: { file: string; fs: DiskStoreFs }
}) | undefined {
  if (store === undefined) return undefined // 无持久层装配（v2 形态）原样透传
  const target = corruptQuarantineTargetOf(store)
  let done = false
  let quarantined = 0
  const ensure = (): void => {
    if (done || target === undefined) return
    done = true
    try {
      quarantined = quarantineCorruptLines(target.fs, target.file, log)
    } catch (err) {
      log('[delivery-records] corrupt-line quarantine failed; replay falls back to report-only gate', err)
    }
  }
  const segments = (
    store as Partial<{ attachSegments(id: string, segments: readonly unknown[]): void }>
  ).attachSegments
  const wrapped: DeliveryStore & { corruptQuarantineInfo(): CorruptQuarantineInfo } = {
    persist(record) {
      ensure()
      store.persist(record)
    },
    ack(id) {
      ensure()
      store.ack(id)
    },
    discard(id) {
      ensure()
      store.discard(id)
    },
    loadUndelivered() {
      ensure()
      return store.loadUndelivered()
    },
    loadTerminalIds() {
      ensure()
      return store.loadTerminalIds()
    },
    hasTerminal(id) {
      ensure()
      return store.hasTerminal(id)
    },
    loadAll() {
      ensure()
      return store.loadAll()
    },
    markOk(id) {
      ensure()
      store.markOk(id)
    },
    ...(typeof segments === 'function'
      ? {
          attachSegments(id: string, segmentsValue: readonly unknown[]): void {
            ensure()
            segments.call(store, id, segmentsValue)
          },
        }
      : {}),
    corruptQuarantineInfo(): CorruptQuarantineInfo {
      return { quarantined }
    },
    // [DG-3] recordFileInfo 透传：被包装 store 的隔离装配元数据（file/fs）对外可寻址——
    // 计数读点（countUnsettledOf / 扩展宿主 readUnsettled）经 corruptQuarantineTargetOf
    // 取 (file, fs) 跑只读评估，不再因包装丢元数据而把「损坏行漏计」判成确定数字。
    ...(target !== undefined ? { recordFileInfo: (store as Partial<{ recordFileInfo: { file: string; fs: DiskStoreFs } }>).recordFileInfo } : {}),
  }
  return wrapped
}
