import { type TailFileInitialization, type TailLine } from './tail-reader-file.js'
import { readTailFileEntryOrdinals } from './tail-reader-snapshot.js'

/** 文件行派生的只读索引：物理 ordinal 与 parentId 链。 */
export class TailReaderFileIndex {
  private readonly ordinalByEntryId = new Map<string, number>()
  private readonly parentByEntryId = new Map<string, string>()
  private ordinalComplete = false

  reset(): void {
    this.ordinalByEntryId.clear()
    this.parentByEntryId.clear()
    this.ordinalComplete = false
  }

  initialize(state: Pick<TailFileInitialization, 'ordinalByEntryId' | 'parentByEntryId' | 'ordinalMapComplete'>): void {
    this.ordinalByEntryId.clear()
    for (const [entryId, ordinal] of state.ordinalByEntryId) this.ordinalByEntryId.set(entryId, ordinal)
    this.parentByEntryId.clear()
    for (const [entryId, parent] of state.parentByEntryId) this.parentByEntryId.set(entryId, parent)
    this.ordinalComplete = state.ordinalMapComplete
  }

  note(line: TailLine): void {
    if (line.entryId !== '') {
      this.ordinalByEntryId.set(line.entryId, line.ordinal)
      if (typeof line.parentId === 'string') this.parentByEntryId.set(line.entryId, line.parentId)
    }
  }

  markCompleteIfScanned(cursor: number, size: number): void {
    if (!this.ordinalComplete && cursor >= size) this.ordinalComplete = true
  }

  readOrdinals(filePath: string | undefined, alias: ReadonlyMap<string, string>): ReadonlyMap<string, number> {
    if (!this.ordinalComplete && filePath !== undefined) {
      // [prune RV-9] 读失败时不完整序号表不得标 complete——标了就把「读失败折叠成空表」
      // 固化（后续调用不再重试，按表标注的 ordinal 静默缺行）；保持不完整，下一调用重试。
      const complete = readTailFileEntryOrdinals(filePath, alias, this.ordinalByEntryId)
      if (complete) this.ordinalComplete = true
    }
    return this.ordinalByEntryId
  }

  /** [prune A3-2] 文件链的 parentId（entryId 的上一跳）；未知 entryId = undefined。 */
  parentOf(entryId: string): string | undefined {
    return this.parentByEntryId.get(entryId)
  }
}
