/**
 * 平台能力契约单测（ADR-0200 多 OS 体验统一）。
 *
 * deriveChromeCapabilities 是三平台统一几何/交互的唯一派生点：常量字段承载裁决后的
 * 事实（nativeTrafficLights/inAppCornerRadius 恒 false、dragStripRequired 恒 true——
 * 全自绘档 + 圆角轮廓 A），真变异字段（shortcutGlyphs/soundProfile）按平台分派。
 * 任一字段被后续改动「悄悄变异」都会在这里红。
 *
 * 并入来源（test-growth files 棘轮并簇）：fs-semantics（平台文件系统语义与兼容重启
 * 能力派生 + update 兼容清单裁决，10 例）。零 vi.mock 注册，无互斥冲突。
 */
import { describe, it, expect } from 'vitest'
import { deriveChromeCapabilities } from '../platform-capabilities'
import {
  COMPATIBLE_RESTART_CAPABILITIES,
  COMPAT_PLATFORMS,
  deriveCompatRestartCapabilities,
  deriveFsSemantics,
} from '../fs-semantics.js'
import { PI_VERSION } from '../pi-distribution.js'
import {
  releaseChangesPi,
  resolveLatestReleaseCompatDecision,
  resolvePiInterruptionLabel,
  type CompatManifest,
} from '../update.js'

describe('deriveChromeCapabilities（三平台）', () => {
  it('常量字段三平台一致：自绘灯组 / 无应用内根圆角 / 自绘拖拽区（全自绘档 + 轮廓 A 事实）', () => {
    for (const platform of ['mac', 'win', 'linux'] as const) {
      const caps = deriveChromeCapabilities(platform)
      expect(caps.platform).toBe(platform)
      expect(caps.nativeTrafficLights).toBe(false)
      expect(caps.inAppCornerRadius).toBe(false)
      expect(caps.dragStripRequired).toBe(true)
    }
  })

  it('shortcutGlyphs：仅 mac 用符号体（⌘⇧⌥），win/linux 用单词体（Ctrl+Shift+Alt）', () => {
    expect(deriveChromeCapabilities('mac').shortcutGlyphs).toBe('mac')
    expect(deriveChromeCapabilities('win').shortcutGlyphs).toBe('win')
    expect(deriveChromeCapabilities('linux').shortcutGlyphs).toBe('win')
  })

  it('soundProfile：映射进程级平台词表（对齐 shared/sound-defaults 的 SoundPlatform）', () => {
    expect(deriveChromeCapabilities('mac').soundProfile).toBe('darwin')
    expect(deriveChromeCapabilities('win').soundProfile).toBe('win32')
    expect(deriveChromeCapabilities('linux').soundProfile).toBe('linux')
  })

  it('fullscreenReveal：mac = native（系统菜单栏联动）/ win·linux = custom（自绘横条）', () => {
    expect(deriveChromeCapabilities('mac').fullscreenReveal).toBe('native')
    expect(deriveChromeCapabilities('win').fullscreenReveal).toBe('custom')
    expect(deriveChromeCapabilities('linux').fullscreenReveal).toBe('custom')
  })

  it('greenButtonAction：mac 绿钮 = 全屏（原生 toggleFullScreen 语义），win/linux = 最大化（标题栏钮约定）', () => {
    // 真变异平台约定：mac 用户点绿钮期待独立 Space 全屏，win/linux 期待最大化——
    // 语义不同不可统一（用户真机抓出「点绿钮只变大不全屏」后立此能力位）
    expect(deriveChromeCapabilities('mac').greenButtonAction).toBe('fullscreen')
    expect(deriveChromeCapabilities('win').greenButtonAction).toBe('maximize')
    expect(deriveChromeCapabilities('linux').greenButtonAction).toBe('maximize')
  })
})

// ── 平台文件系统语义与兼容重启能力派生（并入自 fs-semantics.test.ts）───────

describe('文件系统语义与兼容重启能力派生', () => {
  it('mac：换装后 inode 与惰性读可用，fd 可继承', () => {
    expect(deriveFsSemantics('darwin')).toEqual({
      bundleReplaceIsAtomic: true,
      runningBinarySurvivesRename: true,
      lazyReadResolvesNewContentAfterReplace: true,
      fileLockBlocksReplace: false,
      supportsFdInheritance: true,
      piOutsideBundle: true,
      updaterCarriesFerryFd: true,
    })
    expect(deriveCompatRestartCapabilities(deriveFsSemantics('darwin'))).toEqual({
      keepsPiAlive: true,
      blockingTerms: [],
    })
  })

  it('win32：pi 虽在 bundle 外，但宿主无 fd 继承 → 渡口不可用，能力位为否', () => {
    expect(deriveCompatRestartCapabilities(deriveFsSemantics('win32'))).toEqual({
      keepsPiAlive: false,
      blockingTerms: ['supportsFdInheritance', 'updaterCarriesFerryFd'],
    })
  })

  it('linux：pi 虽在数据目录，但升级脚本不携带渡口 fd → 能力位为否', () => {
    expect(deriveCompatRestartCapabilities(deriveFsSemantics('linux'))).toEqual({
      keepsPiAlive: false,
      blockingTerms: ['updaterCarriesFerryFd'],
    })
  })

  it('能力表逐项等于唯一公式：解耦后仍需渡口可用（fd 继承 + 脚本携带 fd）', () => {
    expect(COMPATIBLE_RESTART_CAPABILITIES).toEqual({ darwin: true, win32: false, linux: false })
    for (const platform of COMPAT_PLATFORMS) {
      expect(COMPATIBLE_RESTART_CAPABILITIES[platform]).toBe(
        deriveCompatRestartCapabilities(deriveFsSemantics(platform)).keepsPiAlive,
      )
    }
  })

  it('分发解耦前档案（piOutsideBundle=false）否定决项顺序与首要否决项', () => {
    const archive = (platform: (typeof COMPAT_PLATFORMS)[number]) =>
      deriveCompatRestartCapabilities({ ...deriveFsSemantics(platform), piOutsideBundle: false })
    expect(archive('darwin')).toEqual({ keepsPiAlive: true, blockingTerms: [] })
    // win32 首要否决项 = 文件锁（运行中 exe 被锁使安装器换装直接失败）
    expect(archive('win32')).toEqual({
      keepsPiAlive: false,
      blockingTerms: [
        'fileLockBlocksReplace',
        'runningBinarySurvivesRename',
        'lazyReadResolvesNewContentAfterReplace',
        'supportsFdInheritance',
      ],
    })
    // linux 首要否决项 = 运行中二进制换名（AppImage 挂载随主进程退出卸载）
    expect(archive('linux')).toEqual({
      keepsPiAlive: false,
      blockingTerms: ['runningBinarySurvivesRename', 'lazyReadResolvesNewContentAfterReplace'],
    })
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

  // 渡口以新旧 pi 二进制相同为前提：换了 pi 版本的升级即使契约兼容、执行层已绑定，也不能承诺不中断
  it('compatible + 已绑定，但本次升级换了 pi 版本 → 会中断', () => {
    expect(resolvePiInterruptionLabel('compatible', true, { piVersion: '9.9.9' })).toEqual({
      label: 'interrupted', key: 'piInterruptionInterrupted',
    })
  })

  it('清单未声明 pi 版本、或与运行中的版本相同 → 不受影响', () => {
    expect(resolvePiInterruptionLabel('compatible', true, { piVersion: PI_VERSION })).toEqual({
      label: 'kept-alive', key: 'piInterruptionKeptAlive',
    })
    expect(resolvePiInterruptionLabel('compatible', true, {})).toEqual({
      label: 'kept-alive', key: 'piInterruptionKeptAlive',
    })
  })

  it('releaseChangesPi：声明了不同于运行中的版本才算换 pi', () => {
    expect(releaseChangesPi(undefined)).toBe(false)
    expect(releaseChangesPi({})).toBe(false)
    expect(releaseChangesPi({ piVersion: PI_VERSION })).toBe(false)
    expect(releaseChangesPi({ piVersion: '9.9.9' })).toBe(true)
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
