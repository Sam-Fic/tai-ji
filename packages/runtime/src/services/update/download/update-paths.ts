import { join } from 'node:path'
import { getDataDir } from '@taiji/shared/paths'

export function resolveUpdateDir(dataDir?: string): string {
  return join(dataDir ?? getDataDir(), 'update')
}
