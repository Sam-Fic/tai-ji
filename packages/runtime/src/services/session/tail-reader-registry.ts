import { TailReader } from './tail-reader.js'
import type { TailReaderDeps } from './tail-reader-types.js'

export class TailReaderRegistry {
  private readonly readers = new Map<string, TailReader>()

  constructor(private readonly deps: TailReaderDeps) {}

  ensure(sessionId: string): TailReader {
    let reader = this.readers.get(sessionId)
    if (reader === undefined) {
      reader = new TailReader(sessionId, this.deps)
      this.readers.set(sessionId, reader)
    }
    return reader
  }

  get(sessionId: string): TailReader | undefined {
    return this.readers.get(sessionId)
  }

  has(sessionId: string): boolean {
    return this.readers.has(sessionId)
  }

  bumpPathVersion(sessionId: string): void {
    this.ensure(sessionId).bumpPathVersion()
  }

  dispose(sessionId: string): void {
    this.readers.delete(sessionId)
  }
}
