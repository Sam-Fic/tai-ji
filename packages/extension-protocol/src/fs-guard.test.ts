// fs-guard 单源契约（[C05-3]/[DR-2]/[DR2-6] 常规文件判别 + 形态名词）。
//
// mock 策略：lstatSync 替身（is* 谓词 stub）——fs-guard 是纯判别逻辑（lstat 结果 →
// 布尔/名词），用 mock 锁全分支（含 FIFO/socket/block/character 设备五态名词），零真
// FS；「打开前防线」的真进程挂起语义由消费方运行链承载（runtime disk-store 装配点
// 集成池真跑），本文件只锁判别面本身。
import { describe, expect, it, vi, beforeEach } from 'vitest'

const lstatStub = vi.hoisted(() => ({ fn: vi.fn() }))

vi.mock('node:fs', () => ({
  lstatSync: (...args: unknown[]) => lstatStub.fn(...args),
}))

import { isRegularFileSync, specialFileKindOf } from './fs-guard.js'

type Predicates = Partial<Record<'file' | 'fifo' | 'socket' | 'block' | 'char' | 'dir', boolean>>

function statWith(predicates: Predicates): import('node:fs').Stats {
  return {
    isFile: () => predicates.file ?? false,
    isFIFO: () => predicates.fifo ?? false,
    isSocket: () => predicates.socket ?? false,
    isBlockDevice: () => predicates.block ?? false,
    isCharacterDevice: () => predicates.char ?? false,
    isDirectory: () => predicates.dir ?? false,
  } as import('node:fs').Stats
}

describe('isRegularFileSync（打开前防线）', () => {
  beforeEach(() => {
    lstatStub.fn.mockReset()
  })

  it('常规文件 → true', () => {
    lstatStub.fn.mockReturnValue(statWith({ file: true }))
    expect(isRegularFileSync('/tmp/records.jsonl')).toBe(true)
  })

  it('目录 / FIFO / socket / 块设备 / 字符设备 → false（非常规一律不打开）', () => {
    for (const p of [{ dir: true }, { fifo: true }, { socket: true }, { block: true }, { char: true }] as Predicates[]) {
      lstatStub.fn.mockReturnValue(statWith(p))
      expect(isRegularFileSync('/tmp/x')).toBe(false)
    }
  })

  it('lstat 抛错（不存在/权限）→ false——不存在由调用方经 existsSync 分流合法空态', () => {
    lstatStub.fn.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    expect(isRegularFileSync('/tmp/missing')).toBe(false)
  })
})

describe('specialFileKindOf（非常规形态可读名词，全消费方同一词表）', () => {
  beforeEach(() => {
    lstatStub.fn.mockReset()
  })

  it.each([
    [{ dir: true }, 'directory'],
    [{ fifo: true }, 'FIFO'],
    [{ socket: true }, 'socket'],
    [{ block: true }, 'block device'],
    [{ char: true }, 'character device'],
    [{}, 'non-regular file'],
  ] as [Predicates, string][])('形态 %j → %s', (predicates, expected) => {
    lstatStub.fn.mockReturnValue(statWith(predicates))
    expect(specialFileKindOf('/tmp/x')).toBe(expected)
  })

  it('lstat 抛错 → non-regular file（防御兜底名词）', () => {
    lstatStub.fn.mockImplementation(() => {
      throw new Error('ENOENT')
    })
    expect(specialFileKindOf('/tmp/missing')).toBe('non-regular file')
  })
})
