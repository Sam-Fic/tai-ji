/**
 * 系统提示音 —— renderer 侧 convenience 封装。
 *
 * 真正的 SSOT（DEFAULT_SUCCESS_PLATFORM / DEFAULT_ERROR_PLATFORM / getDefaultSound /
 * SoundPlatform / SoundKind）在 `@taiji/shared` 的 sound-defaults.ts，
 * main 与 renderer 共享同一份字面量，消除双写。
 *
 * 平台标识经 ChromeCapabilities.soundProfile 派生（ADR-0207 收敛前本文件持有
 * 独立的 navigator.platform 探测，是全仓第 3 套平台判定）。
 * 未知平台（web/mock 无 UA 判定面）返回 'other'，main 侧 isKnownSound 会回落到
 * 平台默认（W3）/ 静默 no-op。
 */
import {
  getDefaultSound as sharedGetDefaultSound,
  type SoundKind,
  type SoundPlatform,
} from '@taiji/shared'
import { getChromeCaps, __resetChromeCapsMemoForTest } from '@/composables/effects/usePlatformChrome'

// 重导出 SSOT，renderer 消费方直接从此 import（避免散落到 @taiji/shared）
export { DEFAULT_SUCCESS_PLATFORM, DEFAULT_ERROR_PLATFORM } from '@taiji/shared'
export type { SoundPlatform, SoundKind } from '@taiji/shared'

/**
 * renderer 侧平台标识：比 SoundPlatform 多一个 'other'（无 UA 判定面时）。
 * main 侧 process.platform 永远是已知值，不需要 'other'。
 */
type DetectedPlatform = SoundPlatform | 'other'

/**
 * 当前平台提示音档位（经能力层派生；模块级 memo 由 getChromeCaps 持有）。
 * Q1-3：原 navigator.platform 探测 + 本地 memo 双份状态，收敛后单一事实源。
 */
export function detectPlatform(): DetectedPlatform {
  return getChromeCaps().soundProfile
}

/** 测试专用：清空平台探测 memo（navigator 桩变更后重探测，测试隔离用）。
 *  能力 memo 收敛后持有在 usePlatformChrome（ADR-0207），此处转调其重置出口。 */
export function __resetPlatformMemoForTest(): void {
  __resetChromeCapsMemoForTest()
}

/**
 * 返回指定平台 + 类型（成功/失败）的默认声音 id（renderer 侧包装）。
 *
 * 与 shared.getDefaultSound 的差异：接受 'other'（未知平台），此时返回空串。
 * 调用方：renderer 的 resolveName（success/error 默认音解析）、SystemPage 试听「系统默认」项。
 */
export function getDefaultSound(platform: DetectedPlatform, kind: SoundKind): string {
  if (platform === 'other') return ''
  return sharedGetDefaultSound(platform, kind)
}
