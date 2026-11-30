/**
 * 平台能力契约单测（ADR-0200 多 OS 体验统一）。
 *
 * deriveChromeCapabilities 是三平台统一几何/交互的唯一派生点：常量字段承载裁决后的
 * 事实（nativeTrafficLights/inAppCornerRadius 恒 false、dragStripRequired 恒 true——
 * 全自绘档 + 圆角轮廓 A），真变异字段（shortcutGlyphs/soundProfile）按平台分派。
 * 任一字段被后续改动「悄悄变异」都会在这里红。
 */
import { describe, it, expect } from 'vitest'
import { deriveChromeCapabilities } from '../platform-capabilities'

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
