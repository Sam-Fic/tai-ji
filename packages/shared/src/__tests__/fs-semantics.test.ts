import { describe, expect, it } from 'vitest'
import {
  COMPATIBLE_RESTART_CAPABILITIES,
  COMPAT_PLATFORMS,
  deriveCompatRestartCapabilities,
  deriveFsSemantics,
} from '../fs-semantics.js'
import {
  resolveLatestReleaseCompatDecision,
  resolvePiInterruptionLabel,
  type CompatManifest,
} from '../update.js'

describe('文件系统语义与兼容重启能力派生', () => {
  it('mac：换装后 inode 与惰性读可用，fd 可继承', () => {
    expect(deriveFsSemantics('darwin')).toEqual({
      bundleReplaceIsAtomic: true,
      runningBinarySurvivesRename: true,
      lazyReadResolvesNewContentAfterReplace: true,
      fileLockBlocksReplace: false,
      supportsFdInheritance: true,
    })
    expect(deriveCompatRestartCapabilities(deriveFsSemantics('darwin'))).toEqual({
      keepsPiAlive: true,
      blockingTerms: [],
    })
  })

  it('win32：文件锁是否决项，全部否决项按公式顺序列出', () => {
    expect(deriveCompatRestartCapabilities(deriveFsSemantics('win32'))).toEqual({
      keepsPiAlive: false,
      blockingTerms: [
        'runningBinarySurvivesRename',
        'lazyReadResolvesNewContentAfterReplace',
        'fileLockBlocksReplace',
        'supportsFdInheritance',
      ],
    })
  })

  it('linux：挂载语义否决 inode 存活与惰性读，POSIX fd 位保持 true', () => {
    expect(deriveCompatRestartCapabilities(deriveFsSemantics('linux'))).toEqual({
      keepsPiAlive: false,
      blockingTerms: ['runningBinarySurvivesRename', 'lazyReadResolvesNewContentAfterReplace'],
    })
  })

  it('能力表逐项等于唯一公式，保持既有三平台取值', () => {
    expect(COMPATIBLE_RESTART_CAPABILITIES).toEqual({ darwin: true, win32: false, linux: false })
    for (const platform of COMPAT_PLATFORMS) {
      expect(COMPATIBLE_RESTART_CAPABILITIES[platform]).toBe(
        deriveCompatRestartCapabilities(deriveFsSemantics(platform)).keepsPiAlive,
      )
    }
  })
})

function interruptionManifest(decision: 'compatible' | 'incompatible'): CompatManifest {
  return {
    schemaVersion: 1,
    canonicalVersion: 1,
    generatedBy: 'test',
    fromRange: 1,
    entries: [{
      fromVersion: '0.0.1',
      decision,
      reasons: [],
      fastPath: true,
      faces: [],
      reportHash: 'a'.repeat(64),
      chain: [],
    }],
  }
}

describe('resolvePiInterruptionLabel', () => {
  it('compatible + 已绑定执行层 → 不中断', () => {
    expect(resolvePiInterruptionLabel('compatible', true)).toEqual({
      label: 'kept-alive', key: 'piInterruptionKeptAlive',
    })
  })

  it('compatible + 能力不足或未绑定 → 会中断', () => {
    expect(resolvePiInterruptionLabel('compatible', false)).toEqual({
      label: 'interrupted', key: 'piInterruptionInterrupted',
    })
  })

  it.each(['incompatible', undefined, 'broken', null])('decision=%s → 完全退出', (decision) => {
    expect(resolvePiInterruptionLabel(decision as 'compatible' | undefined, true)).toEqual({
      label: 'full-exit', key: 'piInterruptionFullExit',
    })
  })
})

describe('resolveLatestReleaseCompatDecision', () => {
  it('按当前运行版本取条目并容忍前导 v', () => {
    expect(resolveLatestReleaseCompatDecision(interruptionManifest('compatible'), 'v0.0.1')).toBe('compatible')
    expect(resolveLatestReleaseCompatDecision(interruptionManifest('incompatible'), '0.0.1')).toBe('incompatible')
  })

  it('缺失、损坏、无当前版本条目均不默认兼容', () => {
    expect(resolveLatestReleaseCompatDecision(undefined, '0.0.1')).toBeUndefined()
    expect(resolveLatestReleaseCompatDecision({ entries: null } as unknown as CompatManifest, '0.0.1')).toBeUndefined()
    expect(resolveLatestReleaseCompatDecision(interruptionManifest('compatible'), '0.0.2')).toBeUndefined()
  })

  it('兼容已归一的 verdict 摘要', () => {
    expect(resolveLatestReleaseCompatDecision({ decision: 'compatible' }, '0.0.1')).toBe('compatible')
    expect(resolveLatestReleaseCompatDecision({ decision: 'broken' } as never, '0.0.1')).toBeUndefined()
  })
})
