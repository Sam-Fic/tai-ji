import { describe, expect, it } from 'vitest'
import {
  EXTENSION_FEATURES_FILE_NAME,
  ExtensionFeaturesFileError,
  parseExtensionFeaturesFile,
} from '../extension-features.js'

describe('extension-features: EXTENSION_FEATURES_FILE_NAME', () => {
  it('快照文件名固定为 extension-features.json（runtime 写侧与扩展读侧共用）', () => {
    expect(EXTENSION_FEATURES_FILE_NAME).toBe('extension-features.json')
  })
})

describe('extension-features: ExtensionFeaturesFileError', () => {
  it('fail-visible 错误：name 显式落 ExtensionFeaturesFileError', () => {
    const err = new ExtensionFeaturesFileError('snapshot unreadable')
    expect(err.name).toBe('ExtensionFeaturesFileError')
    expect(err.message).toBe('snapshot unreadable')
    expect(err instanceof Error).toBe(true)
  })
})

describe('extension-features: parseExtensionFeaturesFile', () => {
  it('合法快照：多包 × 多子开关逐条投影', () => {
    const snapshot = {
      '@zhushanwen/pi-goal': { plan: true, todo: false, scheduler: true },
      '@zhushanwen/pi-base-tools': { bashEnhance: false },
    }
    expect(parseExtensionFeaturesFile(snapshot)).toEqual(snapshot)
  })

  it('空对象是合法快照（零包声明）', () => {
    expect(parseExtensionFeaturesFile({})).toEqual({})
  })

  it('顶层非对象 → null（数组/原始值/null 都不算对象形状）', () => {
    expect(parseExtensionFeaturesFile([])).toBe(null)
    expect(parseExtensionFeaturesFile('snapshot')).toBe(null)
    expect(parseExtensionFeaturesFile(42)).toBe(null)
    expect(parseExtensionFeaturesFile(null)).toBe(null)
  })

  it('包条目非对象 → null', () => {
    expect(parseExtensionFeaturesFile({ '@zhushanwen/pi-goal': true })).toBe(null)
    expect(parseExtensionFeaturesFile({ '@zhushanwen/pi-goal': ['plan'] })).toBe(null)
    expect(parseExtensionFeaturesFile({ '@zhushanwen/pi-goal': null })).toBe(null)
  })

  it('子开关值非布尔 → null（不猜：字符串/数字/undefined 都拒绝）', () => {
    expect(parseExtensionFeaturesFile({ pkg: { plan: 'yes' } })).toBe(null)
    expect(parseExtensionFeaturesFile({ pkg: { plan: 1 } })).toBe(null)
    expect(parseExtensionFeaturesFile({ pkg: { plan: undefined } })).toBe(null)
  })

  it('空包名（键为空串）→ null', () => {
    expect(parseExtensionFeaturesFile({ '': { plan: true } })).toBe(null)
  })
})
