import { createHash } from 'node:crypto'
import type { IpcEndpoint } from './ipc-endpoint.js'

const DATA_DIR_HASH_CHARS = 8

function stableDataDirKey(dataDir: string): string {
  return createHash('sha256').update(dataDir).digest('hex').slice(0, DATA_DIR_HASH_CHARS)
}

export const namedPipeEndpoint = {
  leavesFileResidue: false,
  addressFor(dataDir: string, family: string, instanceKey?: string): string {
    return `\\\\.\\pipe\\taiji-${family}-${instanceKey ?? stableDataDirKey(dataDir)}`
  },
  async probe(): Promise<boolean> { return false },
  assertAddressLength(): void {},
} satisfies IpcEndpoint
