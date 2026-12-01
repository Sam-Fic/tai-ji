import { describe, expect, it } from 'vitest'
import {
  COMPATIBLE_RESTART_CAPABILITIES,
  COMPAT_PLATFORMS,
  deriveCompatRestartCapabilities,
  deriveFsSemantics,
} from '../fs-semantics.js'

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
