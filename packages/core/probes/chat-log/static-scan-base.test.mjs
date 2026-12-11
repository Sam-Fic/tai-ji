import { describe, expect, it } from 'vitest'
import { collectTaskScanFiles } from './static-scan-base.mjs'

describe('static-scan task baseline', () => {
  it('root baseCommit 之后的零增量不会被 main 差异污染', () => {
    const mainDiff = ['packages/runtime/src/services/session/btw-service.ts']
    const baseDiff = []
    expect(mainDiff).toHaveLength(1)

    const result = collectTaskScanFiles({
      rootRecordText: JSON.stringify({ baseCommit: 'task-base-sha' }),
      fallback: 'main',
      diffFromBase: (base) => {
        expect(base).toBe('task-base-sha')
        return baseDiff
      },
    })

    expect(result).toEqual({ files: [], base: 'task-base-sha', source: 'root-record' })
  })

  it('root 记录损坏时回退 main', () => {
    const result = collectTaskScanFiles({
      rootRecordText: '{broken',
      fallback: 'main',
      diffFromBase: () => [],
    })
    expect(result).toEqual({ files: [], base: 'main', source: 'fallback' })
  })

  it('root 记录缺失时回退 main', () => {
    const result = collectTaskScanFiles({
      fallback: 'main',
      diffFromBase: (base) => {
        expect(base).toBe('main')
        return ['packages/runtime/src/services/session/tail-reader.ts']
      },
    })
    expect(result.source).toBe('fallback')
    expect(result.files).toEqual(['packages/runtime/src/services/session/tail-reader.ts'])
  })
})
