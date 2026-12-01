import { readTailFileEntryOrdinals } from './tail-reader-snapshot.js'

/** entryId → 物理行号索引；首次扫描建立，cursor 页只读。 */
export class TailReaderOrdinalIndex {
  private readonly byEntryId = new Map<string, number>()
  private complete = false

  reset(): void {
    this.byEntryId.clear()
    this.complete = false
  }

  initialize(entries: ReadonlyMap<string, number>, complete: boolean): void {
    this.byEntryId.clear()
    for (const [entryId, ordinal] of entries) this.byEntryId.set(entryId, ordinal)
    this.complete = complete
  }

  note(entryId: string, ordinal: number): void {
    this.byEntryId.set(entryId, ordinal)
  }

  markCompleteIfScanned(cursor: number, size: number): void {
    if (!this.complete && cursor >= size) this.complete = true
  }

  ensure(filePath: string | undefined, alias: ReadonlyMap<string, string>): void {
    if (this.complete || filePath === undefined) return
    readTailFileEntryOrdinals(filePath, alias, this.byEntryId)
    this.complete = true
  }

  read(filePath: string | undefined, alias: ReadonlyMap<string, string>): ReadonlyMap<string, number> {
    this.ensure(filePath, alias)
    return this.byEntryId
  }
}
