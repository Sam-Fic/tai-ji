/**
 * platform-kind —— 平台标识词表（多 OS 体验统一，ADR-0207）。
 *
 * 三值词表是全仓唯一平台枚举：renderer `detectPlatform()` 返回值、main `process.platform`
 * 的归一目标、ChromeCapabilities.platform 字段共用。禁止在各处自造第四套值
 * （'darwin'|'win32'|'linux' 是进程级词表，仅 main/sound-defaults 域内使用，
 * 边界处经 deriveChromeCapabilities 归一）。
 */

export type PlatformKind = 'mac' | 'win' | 'linux'
