/**
 * 字体来源层单测（FileFontSource 导入命名/FontFace 契约 + SystemFontSource 家族聚合）。
 *
 * 两来源层是并列实现（文件导入 / 系统枚举），同文件承载（原 system-font-source.test.ts
 * 已并入，describe/it 原样搬运）。共用 hooks：beforeEach 装假 FontFace/document.fonts；
 * afterEach 的 restore() 即 vi.unstubAllGlobals()，同时收敛系统测试的 queryLocalFonts stub。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileFontSource, suggestFontFamily, type FileFontSourceDeps } from '../file-font-source'
import { SystemFontSource } from '../system-font-source'
import type { ReadFontBytesResult } from '@taiji/shared'
import { installFakeFontEnvironment } from './font-test-environment'

let environment: ReturnType<typeof installFakeFontEnvironment>

beforeEach(() => {
  environment = installFakeFontEnvironment()
})

afterEach(() => {
  environment.restore()
  vi.clearAllMocks()
})

function makeDeps(systemFamilies: string[]): FileFontSourceDeps {
  return {
    pickFile: vi.fn(async () => ({ canceled: false, path: '/fonts/Maple Mono.ttf' })),
    readFontBytes: vi.fn(async (): Promise<ReadFontBytesResult> => ({
      ok: true,
      bytes: new Uint8Array([0, 1, 0, 0]),
    })),
    listSystemFamilies: vi.fn(async () => systemFamilies),
    now: () => 12345,
  }
}

describe('FileFontSource 导入命名与 FontFace 调用契约', () => {
  it('与系统字体同名 → 导入项改名，系统原名字符串仍可独立选择', async () => {
    const source = new FileFontSource(makeDeps(['Maple Mono']))
    const entry = await source.importFont('/fonts/Maple Mono.ttf', 'Maple Mono')

    expect(entry).toEqual({ family: 'Maple Mono (导入)', path: '/fonts/Maple Mono.ttf', addedAt: 12345 })
    expect(entry.family).not.toBe('Maple Mono')
    expect([...environment.faces][0]?.family).toBe('Maple Mono (导入)')
    expect(environment.fontSet.add).toHaveBeenCalledTimes(1)
    await expect(source.list()).resolves.toEqual([{ family: 'Maple Mono (导入)', source: 'file' }])
  })

  it('系统字体大小写变体撞名 → 同样改名（CSS 匹配大小写不敏感，AX1 归一口径）', async () => {
    const source = new FileFontSource(makeDeps(['Maple Mono']))
    // 文件名预填形态：'maple mono.ttf' → 用户确认名 'maple mono'，与已装 'Maple Mono'
    // 字符串级不同但渲染层解析到同一匹配族——必须加后缀保证渲染级唯一。
    const entry = await source.importFont('/fonts/maple mono.ttf', 'maple mono')
    expect(entry.family).toBe('maple mono (导入)')
    // 已导入名的小写变体同样占名（文件来源内部不重名，suffix 链跳过被占用项）
    const second = await source.importFont('/fonts/b.ttf', 'MAPLE MONO')
    expect(second.family).toBe('MAPLE MONO (导入) 2')
  })

  it('系统清单非空且无撞名 → 保留用户确认的家族名', async () => {
    const source = new FileFontSource(makeDeps(['Menlo']))
    const entry = await source.importFont('/fonts/Maple Mono.ttf', '  Maple Mono  ')
    expect(entry.family).toBe('Maple Mono')
  })

  it('权限被拒导致系统清单为空 → 不依赖清单判重，仍一律加后缀', async () => {
    const source = new FileFontSource(makeDeps([]))
    const entry = await source.importFont('/fonts/Maple Mono.ttf', 'Maple Mono')
    expect(entry.family).toBe('Maple Mono (导入)')
    expect([...environment.faces][0]?.family).not.toBe('Maple Mono')
  })

  it('已导入家族也占名 → 递增后缀，避免文件来源内部重名', async () => {
    const source = new FileFontSource(makeDeps([]))
    const first = await source.importFont('/fonts/a.ttf', 'Custom')
    const second = await source.importFont('/fonts/b.ttf', 'Custom')
    expect(first.family).toBe('Custom (导入)')
    expect(second.family).toBe('Custom (导入) 2')
    expect(environment.fontSet.size).toBe(2)
  })

  it('IPC 校验拒绝 → 不注册 FontFace 并透出原因', async () => {
    const deps = makeDeps(['Menlo'])
    deps.readFontBytes = vi.fn(async (): Promise<ReadFontBytesResult> => ({ ok: false, reason: 'bad magic' }))
    const source = new FileFontSource(deps)
    await expect(source.importFont('/fonts/bad.ttf', 'Bad')).rejects.toThrow('bad magic')
    expect(environment.fontSet.add).not.toHaveBeenCalled()
  })

  it('pickFontFile 只提供路径与文件名预填，不解析字体二进制', async () => {
    const deps = makeDeps(['Menlo'])
    const source = new FileFontSource(deps)
    await expect(source.pickFontFile()).resolves.toEqual({
      path: '/fonts/Maple Mono.ttf',
      suggestedFamily: 'Maple Mono',
    })
    expect(deps.pickFile).toHaveBeenCalledWith({
      filters: [{ name: 'Fonts', extensions: ['ttf', 'otf', 'woff', 'woff2'] }],
    })
    expect(suggestFontFamily('/fonts/My.Font.woff2')).toBe('My.Font')
  })
})

// ═══ 来源：system-font-source.test.ts（系统字体枚举）═══
describe('SystemFontSource 家族聚合', () => {
  it('同家族多 face/style 去重，按家族名排序（小样本覆盖 1031→316 的同一算法）', async () => {
    const query = vi.fn(async () => [
      { family: 'Maple Mono', style: 'Regular' },
      { family: 'Menlo', style: 'Regular' },
      { family: 'Maple Mono', style: 'Bold' },
      { family: 'PingFang SC', style: 'Regular' },
      { family: 'Menlo', style: 'Italic' },
      { family: 'Maple Mono', style: 'Italic' },
      { family: 'Menlo', style: 'Bold' },
    ])
    vi.stubGlobal('queryLocalFonts', query)

    const entries = await new SystemFontSource().list()
    expect(entries).toEqual([
      { family: 'Maple Mono', source: 'system' },
      { family: 'Menlo', source: 'system' },
      { family: 'PingFang SC', source: 'system' },
    ])
  })

  it('无应用层缓存：连续 list 都调用 queryLocalFonts', async () => {
    const query = vi.fn(async () => [{ family: 'Menlo' }])
    vi.stubGlobal('queryLocalFonts', query)
    const source = new SystemFontSource()
    await source.list()
    await source.list()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['返回空数组', async () => []],
    ['抛权限错误', async () => { throw new Error('permission denied') }],
  ])('权限受限形态：%s → 空清单且不抛错', async (_name, implementation) => {
    vi.stubGlobal('queryLocalFonts', vi.fn(implementation))
    await expect(new SystemFontSource().list()).resolves.toEqual([])
  })
})
