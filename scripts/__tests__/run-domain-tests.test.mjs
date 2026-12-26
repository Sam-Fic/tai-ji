import { describe, it, expect } from 'vitest'
import {
  isIntegrationGateOpen,
  partitionFsPoolByGate,
} from '../run-domain-tests.mjs'

describe('isIntegrationGateOpen：与 test-guard/integration-gate.ts 同值域', () => {
  it("仅 '1' / 'true' 视为开启", () => {
    expect(isIntegrationGateOpen({ TAIJI_TEST_INTEGRATION: '1' })).toBe(true)
    expect(isIntegrationGateOpen({ TAIJI_TEST_INTEGRATION: 'true' })).toBe(true)
    expect(isIntegrationGateOpen({ TAIJI_TEST_INTEGRATION: '0' })).toBe(false)
    expect(isIntegrationGateOpen({ TAIJI_TEST_INTEGRATION: '' })).toBe(false)
    expect(isIntegrationGateOpen({})).toBe(false)
  })
})

describe('partitionFsPoolByGate：默认档剔除 fs-pool 门控文件防 No test files found 假红', () => {
  const byPkg = new Map([
    ['apps/electron/main', ['test/html-cache.test.ts', 'test/sound-handlers.test.ts']],
    ['packages/ui', ['src/features/chat/__tests__/media-suite.test.ts']],
  ])
  const poolPaths = new Set([
    'apps/electron/main/test/html-cache.test.ts',
    'packages/core/test-only-pool.test.ts',
  ])

  it('门控关闭：剔除池内文件，混合包保留普通文件，未命中池的包原样保留', () => {
    const { filteredByPkg, skippedByPkg } = partitionFsPoolByGate(byPkg, poolPaths, false)
    expect(filteredByPkg.get('apps/electron/main')).toEqual(['test/sound-handlers.test.ts'])
    expect(filteredByPkg.get('packages/ui')).toEqual(['src/features/chat/__tests__/media-suite.test.ts'])
    expect(skippedByPkg.get('apps/electron/main')).toEqual(['test/html-cache.test.ts'])
    expect(skippedByPkg.has('packages/ui')).toBe(false)
  })

  it('门控关闭且某包文件全为 fs-pool 门控文件：该包整包移出执行集（跳过而非报 No test files found）', () => {
    const onlyPool = new Map([['apps/electron/main', ['test/html-cache.test.ts']]])
    const { filteredByPkg, skippedByPkg } = partitionFsPoolByGate(onlyPool, poolPaths, false)
    expect(filteredByPkg.size).toBe(0)
    expect(skippedByPkg.get('apps/electron/main')).toEqual(['test/html-cache.test.ts'])
  })

  it('门控开启：全部文件照常送入执行，零跳过', () => {
    const { filteredByPkg, skippedByPkg } = partitionFsPoolByGate(byPkg, poolPaths, true)
    expect(filteredByPkg).toEqual(byPkg)
    expect(skippedByPkg.size).toBe(0)
  })
})
