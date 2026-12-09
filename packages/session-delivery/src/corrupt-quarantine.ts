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

/**
 * 隔离主体（同步、幂等、append-only）：返回本文件发现的损坏行数。读失败原样上抛
 * （调用方装配点捕获后按「隔离不可用」降级，不阻断 store 消费）。
 */
export function quarantineCorruptLines(fs: DiskStoreFs, file: string, log: QuarantineLog): number {
  if (!fs.existsSync(file)) return 0
  const raw = fs.readFileSync(file, 'utf8')
  // 尾部半行终结（[C05-1] 1b 焊接防御）：非空且无终止符的尾行补写 `\n`——补写前
  // persist 的 append 会与半行焊成一条坏行（新承诺重启后消失）。
  if (raw !== '' && !raw.endsWith('\n')) {
    const tail = raw.slice(raw.lastIndexOf('\n') + 1)
    if (tail.trim() !== '') {
      fs.appendFileSync(file, '\n') // [C05-1] 尾部半行终结（删则下次 append 与半行焊接、新承诺重启后消失）
      log(`[delivery-records] unterminated tail fragment terminated (crash/ENOSPC partial-write form), file=${file}`)
    }
  }
  const idOf = (row: unknown): string | undefined => {
    const r = row as { t?: unknown; id?: unknown; r?: { id?: unknown } }
    if (typeof r?.id === 'string' && r.id !== '') return r.id
    if (typeof r?.r?.id === 'string' && r.r.id !== '') return r.r.id
    return undefined
  }
  const lines = raw.split('\n')
  // 全文件合法行索引（同 id 去重守卫 + 焊接行后序终局守卫的扫描面）。
  const validRows: Array<{ lineIndex: number; id: string; terminalOrDiscard: boolean }> = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (outboxLineShapeError(parsed) !== undefined) continue
    const id = idOf(parsed)
    if (id === undefined) continue
    const t = (parsed as { t?: unknown }).t
    validRows.push({
      lineIndex: i,
      id,
      terminalOrDiscard: t === 'settled' || t === 'ack' || t === 'discard',
    })
  }
  const corrupt: Array<{ text: string; salvageStart: number; salvage?: unknown }> = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed === '') continue
    let wellFormed = false
    try {
      wellFormed = outboxLineShapeError(JSON.parse(trimmed)) === undefined
    } catch {
      wellFormed = false
    }
    if (wellFormed) continue // 合法行（含词表外未知行型）：不归档不计损
    // 焊接行续接提取（[C02-3b] 掉电/ENOSPC 部分写后恢复空间的新承诺与半行同物理行）：
    // 自右向左找 `{"t":"` 出现点，后缀能完整解析且形状合法 = 焊在坏行尾部的完控行，
    // 追加回主文件参与折叠（append-only 修复）；坏行前缀片段照常归档。
    let salvage: unknown | undefined
    let salvageAt = trimmed.length
    let searchFrom = trimmed.length
    for (;;) {
      const at = trimmed.lastIndexOf('{"t":"', searchFrom - 1)
      // at <= 0 终止：无更早出现点（行首 0 处的候选不可提取——若 slice(0) 完整合法则
      // 整行已 wellFormed，不会进入坏行分支；且 fromIndex<=0 时 lastIndexOf 钳到 0，
      // 不终止会死循环）。
      if (at <= 0) break
      searchFrom = at
      let candidate: unknown
      try {
        candidate = JSON.parse(trimmed.slice(at))
      } catch {
        continue
      }
      if (outboxLineShapeError(candidate) !== undefined) continue
      const sid = idOf(candidate)
      // 守卫：同 id 合法行已在文件其他位置（重启重复提取去重 / 防覆盖既有折叠态）或
      // 本行之后存在同 id 终局/弃置行（append 会翻转折叠序致已撤销承诺复活）→ 不提取。
      const duplicateElsewhere = validRows.some((v) => v.id === sid)
      const terminalAfter = validRows.some((v) => v.lineIndex > i && v.id === sid && v.terminalOrDiscard)
      if (sid !== undefined && !duplicateElsewhere && !terminalAfter) {
        salvage = candidate
        salvageAt = at
      }
      break
    }
    corrupt.push({ text: trimmed, salvageStart: salvageAt, ...(salvage !== undefined ? { salvage } : {}) })
  }
  if (corrupt.length === 0) return 0
  // 归档（移入侧文件，追加语义；同文本去重防重启重复归档）。提取成功的行为坏行前缀。
  const sideFile = `${file}.corrupt`
  const archived = new Set<string>()
  if (fs.existsSync(sideFile)) {
    for (const line of fs.readFileSync(sideFile, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed !== '') archived.add(trimmed)
    }
  }
  let salvagedCount = 0
  for (const entry of corrupt) {
    if (entry.salvage !== undefined) {
      fs.appendFileSync(file, `${JSON.stringify(entry.salvage)}\n`)
      salvagedCount += 1
      log(`[delivery-records] welded complete row salvaged from corrupt line and re-appended, file=${file}, id=${idOf(entry.salvage) ?? '?'}`)
    }
    const fragment = entry.text.slice(0, entry.salvageStart).trim()
    if (fragment !== '' && !archived.has(fragment)) {
      fs.appendFileSync(sideFile, `${fragment}\n`)
      archived.add(fragment)
    }
  }
  log(
    `[delivery-records] ${corrupt.length} corrupt line(s) quarantined to ${sideFile}` +
      (salvagedCount > 0 ? `, ${salvagedCount} welded row(s) salvaged` : '') +
      ' — intact part replayed (D4 v2)',
  )
  return corrupt.length
}

/**
 * 读侧消费方包装（装配点 = runtime registry buildRuntime；store 方法消费前完成一次
 * 隔离）。无元数据的 store（内存替身）原样返回（零行为变化）；隔离执行失败（读失败
 * 等）不阻断装配——quarantined 保持 0，重放 D4 分支按「隔离不可用」保守处置。
 */
export function withCorruptLineQuarantine(
  store: DeliveryStore | undefined,
  log: QuarantineLog,
): (DeliveryStore & { corruptQuarantineInfo(): CorruptQuarantineInfo }) | undefined {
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
  }
  return wrapped
}
