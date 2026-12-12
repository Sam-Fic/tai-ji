import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** tree-plant root 记录的 baseCommit 才是本任务增量基线；缺失时才回退 main。 */
export function selectTaskScanBase(input) {
  if (input.rootRecordText !== undefined) {
    try {
      const record = JSON.parse(input.rootRecordText)
      if (typeof record.baseCommit === 'string' && record.baseCommit !== '') {
        return { base: record.baseCommit, source: 'root-record' }
      }
    } catch {
      // 损坏的 root 记录回退 main，避免扫描段被静默跳过。
    }
  }
  return { base: input.fallback ?? 'main', source: 'fallback' }
}

export function collectTaskScanFiles(input) {
  const selected = selectTaskScanBase(input)
  return { ...selected, files: input.diffFromBase(selected.base) }
}

export function taskScanFiles(repoRoot) {
  const rootRecord = path.join(repoRoot, '.run', 'tree-plant', 'chat-log-filelog', 'root.json')
  return collectTaskScanFiles({
    ...(existsSync(rootRecord) ? { rootRecordText: readFileSync(rootRecord, 'utf8') } : {}),
    diffFromBase: (base) => execFileSync('git', ['diff', '--name-only', base], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).split('\n').filter(Boolean),
  })
}
