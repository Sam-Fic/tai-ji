import { clientMsgIdOf, type TailFileInitialization, type TailLine } from './tail-reader-file.js'
import { readTailFileEntryOrdinals } from './tail-reader-snapshot.js'

/** 文件行派生的只读索引：物理 ordinal 与 U1 clientUuid 映射。 */
export class TailReaderFileIndex {
  private readonly ordinalByEntryId = new Map<string, number>()
  private readonly clientUuidByEntryId = new Map<string, string>()
  private ordinalComplete = false
  private revision = 0

  reset(): void {
    this.ordinalByEntryId.clear()
    this.clientUuidByEntryId.clear()
    this.ordinalComplete = false
    this.revision = 0
  }

  initialize(state: Pick<TailFileInitialization, 'ordinalByEntryId' | 'ordinalMapComplete' | 'clientUuidByEntryId'>): void {
    this.ordinalByEntryId.clear()
    for (const [entryId, ordinal] of state.ordinalByEntryId) this.ordinalByEntryId.set(entryId, ordinal)
    this.ordinalComplete = state.ordinalMapComplete
    this.clientUuidByEntryId.clear()
    for (const [entryId, clientUuid] of state.clientUuidByEntryId) this.clientUuidByEntryId.set(entryId, clientUuid)
    this.revision += 1
  }

  note(line: TailLine): void {
    if (line.entryId !== '') this.ordinalByEntryId.set(line.entryId, line.ordinal)
    const mapping = clientMsgIdOf(line)
    if (mapping !== undefined) {
      this.clientUuidByEntryId.set(mapping.userEntryId, mapping.clientUuid)
      this.revision += 1
    }
  }

  markCompleteIfScanned(cursor: number, size: number): void {
    if (!this.ordinalComplete && cursor >= size) this.ordinalComplete = true
  }

  readOrdinals(filePath: string | undefined, alias: ReadonlyMap<string, string>): ReadonlyMap<string, number> {
    if (!this.ordinalComplete && filePath !== undefined) {
      readTailFileEntryOrdinals(filePath, alias, this.ordinalByEntryId)
      this.ordinalComplete = true
    }
    return this.ordinalByEntryId
  }

  clientUuids(): ReadonlyMap<string, string> {
    return this.clientUuidByEntryId
  }

  get clientUuidRevision(): number {
    return this.revision
  }
}
