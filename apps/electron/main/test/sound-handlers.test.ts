/**
 * sound-handlers 纯函数层单测（ADR-0207：收敛前该模块零测试，三平台清单/降级逻辑
 * 无任何回归防线——跨 OS 一致性改动最大敞口之一）。
 *
 * 覆盖三个无 IO 纯函数：平台收窄 / 精选清单校验（防借道安全边界）/ 未知平台列举。
 * 带 IO 的 list{X}Sounds（existsSync 过滤）由真机矩阵覆盖（各平台音源目录不同）。
 */
import { describe, it, expect } from 'vitest'
import { listForPlatform, toSoundPlatform, isKnownSound } from '../gateway/sound-handlers'

describe('sound-handlers 纯函数（三平台）', () => {
  it('toSoundPlatform：三平台收窄，未知平台（freebsd/aix）返回 null', () => {
    expect(toSoundPlatform('darwin')).toBe('darwin')
    expect(toSoundPlatform('win32')).toBe('win32')
    expect(toSoundPlatform('linux')).toBe('linux')
    expect(toSoundPlatform('freebsd')).toBeNull()
    expect(toSoundPlatform('')).toBeNull()
  })

  it('isKnownSound：本平台音名放行，跨平台音名拒绝（防借道边界）', () => {
    // mac 精选集成员放行
    expect(isKnownSound('Glass', 'darwin')).toBe(true)
    // win 精选集成员在 mac 拒绝——用户在 mac 存了 win 音名，换机/改配置不得借道播放
    expect(isKnownSound('Windows Notify System Generic', 'darwin')).toBe(false)
    expect(isKnownSound('Windows Notify System Generic', 'win32')).toBe(true)
    expect(isKnownSound('Glass', 'linux')).toBe(false)
    // 空名/路径形态一律拒绝
    expect(isKnownSound('', 'darwin')).toBe(false)
    expect(isKnownSound('../../etc/passwd', 'linux')).toBe(false)
  })

  it('listForPlatform：未知平台返回空清单（不触达各平台目录 IO）', () => {
    expect(listForPlatform('freebsd')).toEqual({ platform: 'freebsd', sounds: [] })
  })
})
