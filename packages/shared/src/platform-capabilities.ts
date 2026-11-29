/**
 * platform-capabilities —— 跨平台窗口外壳能力契约（多 OS 体验统一，ADR-0200）。
 *
 * 单一事实源纪律：平台判定全仓只有一份实现（renderer `usePlatformChrome.detectPlatform`
 * 基于 navigator.userAgent；main 侧 `process.platform`），能力由平台经
 * `deriveChromeCapabilities` 派生——组件与 main 分支只消费能力位，不判断平台。
 * `platform` 字段仅服务诊断与分歧登记引用，**禁止用于条件分支**
 * （pre-commit 门禁扫描范围含它，见 docs/architecture/cross-platform-divergences.md）。
 *
 * 字段语义（2026-11-29 全自绘档 + 圆角轮廓 A 裁决后的现行值）：
 * - nativeTrafficLights：红黄绿是否由 OS 绘制。全自绘档后恒 false（三平台同一套自绘灯组）。
 * - inAppCornerRadius：应用内根圆角是否渲染（与系统窗口圆角的共线补偿）。圆角轮廓 A
 *   （Win11 系统圆角、mac/Win10/Linux 方角）后恒 false——mac 改 frame:false 失系统圆角，
 *   应用内圆角会在方角窗口里产生四角色差块，故三平台均不渲染根圆角（卡片自带圆角不受影响）。
 * - dragStripRequired：应用是否必须自绘拖拽区。全自绘档后恒 true（mac 亦自理，替代原系统拖拽）。
 * - greenButtonAction：绿钮点击语义。mac 原生 = 全屏（toggleFullScreen，独立 Space + 动画）；
 *   win/linux 标题栏钮 = 最大化（maximize）。真变异平台约定（os-convention），
 *   不能统一——mac 用户点绿钮期待全屏、win 用户期待最大化，语义不同。
 * - shortcutGlyphs / soundProfile：真变异字段（平台约定差异，登记为 os-convention）。
 *
 * 常量字段保留字面类型（false/true）而非 boolean：让「不再变异」成为机器可断言的事实，
 * 消费方写 `if (caps.nativeTrafficLights)` 会被类型系统直接判死。
 */
import type { PlatformKind } from './platform-kind'

/** 平台外壳能力描述。renderer 组件与 main 窗口分支的共同契约。 */
export interface ChromeCapabilities { // oe-exempt:20261129:framework:跨进程能力契约（renderer 消费 + main process.platform 权威源经 IPC 下发的第二产出方），ports 契约层合法单实现形态
  /** 平台标识：仅诊断/登记/断言用，禁止用于条件分支 */
  readonly platform: PlatformKind
  /** 红黄绿是否由 OS 绘制（全自绘档：恒 false） */
  readonly nativeTrafficLights: false
  /** 应用内根圆角是否渲染（圆角轮廓 A：恒 false） */
  readonly inAppCornerRadius: false
  /** 应用是否必须自绘拖拽区（全自绘档：恒 true） */
  readonly dragStripRequired: true
  /** 绿钮点击语义：mac = 全屏（原生绿钮 = toggleFullScreen）；win/linux = 最大化（标题栏钮约定） */
  readonly greenButtonAction: 'fullscreen' | 'maximize'
  /** 快捷键显示符号风格：mac = ⌘⇧⌥ 无分隔符；win/linux = Ctrl+Shift+Alt */
  readonly shortcutGlyphs: 'mac' | 'win'
  /** 系统提示音默认表 key（对齐 shared/sound-defaults 的 SoundPlatform） */
  readonly soundProfile: 'darwin' | 'win32' | 'linux'
}

/** 由平台派生外壳能力（纯函数，单测直接覆盖三平台）。 */
export function deriveChromeCapabilities(platform: PlatformKind): ChromeCapabilities {
  return {
    platform,
    nativeTrafficLights: false,
    inAppCornerRadius: false,
    dragStripRequired: true,
    greenButtonAction: platform === 'mac' ? 'fullscreen' : 'maximize',
    shortcutGlyphs: platform === 'mac' ? 'mac' : 'win',
    soundProfile: platform === 'mac' ? 'darwin' : platform === 'win' ? 'win32' : 'linux',
  }
}
