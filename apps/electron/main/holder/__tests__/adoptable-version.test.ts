import { describe, expect, it } from 'vitest'
import { isHolderAdoptable, MIN_ADOPTABLE_HOLDER_VERSION } from '../adoptable-version.js'

describe('isHolderAdoptable', () => {
  it('地板值本身可接管', () => {
    expect(isHolderAdoptable(MIN_ADOPTABLE_HOLDER_VERSION)).toBe(true)
  })

  it('高于地板可接管（major/minor/patch 三轴各采一行）', () => {
    expect(isHolderAdoptable('999.0.0')).toBe(true)
    expect(isHolderAdoptable('0.99.0')).toBe(true)
    expect(isHolderAdoptable('0.13.16')).toBe(true)
  })

  it('低于地板不可接管', () => {
    expect(isHolderAdoptable('0.13.14')).toBe(false)
    expect(isHolderAdoptable('0.12.99')).toBe(false)
    expect(isHolderAdoptable('0.0.1')).toBe(false)
  })

  it('预发布段低于同三段正式版：同三段预发布不可接管、预发布升正式过线可接管', () => {
    const floor = MIN_ADOPTABLE_HOLDER_VERSION
    expect(isHolderAdoptable(`${floor}-alpha.1`)).toBe(false)
    expect(isHolderAdoptable(`${floor}-rc`)).toBe(false)
    // 0.13.14 正式 < 0.13.15：预发布态不可能越过同三段正式地板。
    expect(isHolderAdoptable('0.13.14')).toBe(false)
  })

  it('缺失与不可解析均不可接管（含 holder 缺 TAIJI_APP_VERSION 的 unknown 形态）', () => {
    expect(isHolderAdoptable(undefined)).toBe(false)
    expect(isHolderAdoptable('unknown')).toBe(false)
    expect(isHolderAdoptable('')).toBe(false)
    expect(isHolderAdoptable('garbage')).toBe(false)
    expect(isHolderAdoptable('1.2')).toBe(false)
    expect(isHolderAdoptable('1.2.3.4')).toBe(false)
    expect(isHolderAdoptable('01.13.15')).toBe(false)
    expect(isHolderAdoptable(123)).toBe(false)
    expect(isHolderAdoptable(null)).toBe(false)
    expect(isHolderAdoptable({})).toBe(false)
  })

  it('三段数值逐段比较（不做字符串序：9 < 10 数值成立）', () => {
    // 字符串序会把 '0.9.0' 排在 '0.13.15' 之后；数值序必须判低于地板。
    expect(isHolderAdoptable('0.9.0')).toBe(false)
    expect(isHolderAdoptable('10.0.0')).toBe(true)
  })

  it('首尾空白容差：trim 后可解析即按值判定', () => {
    expect(isHolderAdoptable(` ${MIN_ADOPTABLE_HOLDER_VERSION} `)).toBe(true)
  })

  it('semver 预发布相对序的可观察边界：同三段预发布恒低于地板、更高三段的预发布可过线', () => {
    expect(isHolderAdoptable(`${MIN_ADOPTABLE_HOLDER_VERSION}-alpha`)).toBe(false)
    expect(isHolderAdoptable(`${MIN_ADOPTABLE_HOLDER_VERSION}-alpha.1.build.7`)).toBe(false)
    expect(isHolderAdoptable('0.14.0-alpha')).toBe(true)
    expect(isHolderAdoptable('0.13.16-rc.1')).toBe(true)
  })
})
