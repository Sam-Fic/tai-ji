import { describe, it, expect, vi } from 'vitest'
import { classifyLinkTarget } from '../../links/classify'
import { parseFileReferenceSuffix, resolveFileReference } from '../../links/resolve'
import { createFileReferenceService } from '../../links/file-reference-service'
import type {
  ExternalLink,
  FileRef,
  FileReferenceHost,
  LinkTarget,
  LinkResolutionBase,
  UnknownLink,
} from '../../links/types'

function requireFile(target: LinkTarget): FileRef {
  if (target.kind !== 'file') throw new Error(`expected file target, got ${target.kind}`)
  return target
}

function requireExternal(target: LinkTarget): ExternalLink {
  if (target.kind !== 'external') throw new Error(`expected external target, got ${target.kind}`)
  return target
}

function requireUnknown(target: LinkTarget): UnknownLink {
  if (target.kind !== 'unknown') throw new Error(`expected unknown target, got ${target.kind}`)
  return target
}

describe('classifyLinkTarget：协议白名单', () => {
  it('https 外链：协议 / host / 非浮层 / destination 原样', () => {
    const t = classifyLinkTarget('https://example.com/a')
    expect(requireExternal(t)).toMatchObject({
      kind: 'external',
      protocol: 'https:',
      host: 'example.com',
      overlayBrowser: false,
      destination: 'https://example.com/a',
    })
  })

  it('localhost / 127.0.0.1 命中浮层浏览器，LAN IP 不命中', () => {
    expect(requireExternal(classifyLinkTarget('http://localhost:3000/x')).overlayBrowser).toBe(true)
    expect(requireExternal(classifyLinkTarget('http://127.0.0.1:8091/')).overlayBrowser).toBe(true)
    expect(requireExternal(classifyLinkTarget('http://192.168.1.202:8091/')).overlayBrowser).toBe(false)
  })

  it('mailto 归 external 且无 host', () => {
    const t = requireExternal(classifyLinkTarget('mailto:a@example.com'))
    expect(t.protocol).toBe('mailto:')
    expect(t.host).toBeUndefined()
    expect(t.overlayBrowser).toBe(false)
  })

  it('javascript: / data: / vbscript: 拒绝为 unknown（带 scheme 与 reason）', () => {
    for (const dest of [
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox(1)',
    ]) {
      const t = requireUnknown(classifyLinkTarget(dest))
      expect(t.destination).toBe(dest)
      expect(t.scheme).toBe(dest.slice(0, dest.indexOf(':')))
      expect(t.reason).toBe(`scheme ${dest.slice(0, dest.indexOf(':'))}: is not allowed`)
    }
  })

  it('空 destination 归 unknown（带 reason）', () => {
    const t = requireUnknown(classifyLinkTarget(''))
    expect(t.reason).toBe('empty destination')
  })

  it('#anchor 归 AnchorLink（去掉前导 #）', () => {
    expect(classifyLinkTarget('#section-1')).toEqual({ kind: 'anchor', anchor: 'section-1' })
  })

  it('artifact 上下文归 ArtifactRef（不走协议/路径白名单）', () => {
    expect(classifyLinkTarget('/tmp/artifacts/a.html', { artifact: true })).toEqual({
      kind: 'artifact',
      path: '/tmp/artifacts/a.html',
    })
  })

  it('显式 destination 不被裸 URL 裁剪规则改写（全角括号保留）', () => {
    const dest = 'https://zh.wikipedia.org/wiki/中文（消歧义）'
    expect(requireExternal(classifyLinkTarget(dest)).destination).toBe(dest)
  })
})

describe('classifyLinkTarget：文件引用分类', () => {
  it('相对路径带行号区间', () => {
    const t = requireFile(classifyLinkTarget('src/a.ts#L24-L30'))
    expect(t).toMatchObject({
      kind: 'file',
      path: 'src/a.ts',
      rawPath: 'src/a.ts',
      pathKind: 'relative',
      range: { startLine: 24, endLine: 30 },
      origin: 'explicit',
    })
  })

  it('pathKind：absolute / home / windows-absolute', () => {
    expect(requireFile(classifyLinkTarget('/etc/hosts')).pathKind).toBe('absolute')
    expect(requireFile(classifyLinkTarget('~/notes/a.md')).pathKind).toBe('home')
    const win = requireFile(classifyLinkTarget('D:\\repo\\.github\\a.md'))
    expect(win.pathKind).toBe('windows-absolute')
    expect(win.path).toBe('D:/repo/.github/a.md')
  })

  it('origin 透传：bare / inline-code', () => {
    expect(requireFile(classifyLinkTarget('src/a.ts', { origin: 'bare' })).origin).toBe('bare')
    expect(requireFile(classifyLinkTarget('src/a.ts', { origin: 'inline-code' })).origin).toBe(
      'inline-code',
    )
  })

  it('%20 百分号解码进归一化路径', () => {
    expect(requireFile(classifyLinkTarget('src/my%20file.md')).path).toBe('src/my file.md')
  })
})

describe('parseFileReferenceSuffix', () => {
  it('行号 / 列号后缀矩阵', () => {
    const cases: ReadonlyArray<readonly [string, string, { startLine: number; endLine?: number; startColumn?: number }]> = [
      ['src/a.ts:24', 'src/a.ts', { startLine: 24 }],
      ['src/a.ts:24-30', 'src/a.ts', { startLine: 24, endLine: 30 }],
      ['src/a.ts#L24', 'src/a.ts', { startLine: 24 }],
      ['src/a.ts#L24-L30', 'src/a.ts', { startLine: 24, endLine: 30 }],
      ['src/a.ts:24:5', 'src/a.ts', { startLine: 24, startColumn: 5 }],
    ]
    for (const [raw, path, range] of cases) {
      const parsed = parseFileReferenceSuffix(raw)
      expect(parsed.path, raw).toBe(path)
      expect(parsed.range, raw).toEqual(range)
    }
  })

  it('无后缀：path 原样，range 缺省', () => {
    const parsed = parseFileReferenceSuffix('src/a.ts')
    expect(parsed.path).toBe('src/a.ts')
    expect(parsed.range).toBeUndefined()
  })

  it('Windows 反斜杠归一化为正斜杠，盘符冒号不当作行号后缀', () => {
    const parsed = parseFileReferenceSuffix('D:\\repo\\.github\\a.md')
    expect(parsed.path).toBe('D:/repo/.github/a.md')
    expect(parsed.rawPath).toBe('D:\\repo\\.github\\a.md')
    expect(parsed.range).toBeUndefined()
  })

  it('成对引号 / 尖括号包裹被剥除', () => {
    expect(parseFileReferenceSuffix('"src/my file.md"').path).toBe('src/my file.md')
    expect(parseFileReferenceSuffix("'src/a.ts'").path).toBe('src/a.ts')
    expect(parseFileReferenceSuffix('<D:\\My Files\\a.md>').path).toBe('D:/My Files/a.md')
  })

  it('%20 百分号编码解码', () => {
    expect(parseFileReferenceSuffix('src/my%20file.md').path).toBe('src/my file.md')
  })
})

describe('resolveFileReference：基准解析', () => {
  const base: LinkResolutionBase = { baseDir: '/repo/project' }

  it('相对路径按 baseDir 归一化，携带行号区间', () => {
    const ref = requireFile(classifyLinkTarget('src/a.ts#L24-L30'))
    expect(resolveFileReference(ref, base)).toMatchObject({
      path: 'src/a.ts',
      rawPath: 'src/a.ts',
      pathKind: 'relative',
      absolutePath: '/repo/project/src/a.ts',
      range: { startLine: 24, endLine: 30 },
    })
  })

  it('路径内 .. 归一化（留在 baseDir 内）', () => {
    const inside = requireFile(classifyLinkTarget('sub/../lib/x.ts'))
    expect(resolveFileReference(inside, base).absolutePath).toBe('/repo/project/lib/x.ts')

    const parent = requireFile(classifyLinkTarget('../lib/x.ts'))
    expect(resolveFileReference(parent, { baseDir: '/repo/project/sub' }).absolutePath).toBe(
      '/repo/project/lib/x.ts',
    )
  })

  it('无 baseDir 时相对路径不产绝对路径', () => {
    const ref = requireFile(classifyLinkTarget('src/a.ts'))
    expect(resolveFileReference(ref, {}).absolutePath).toBeUndefined()
  })

  it('绝对路径忽略 baseDir', () => {
    const ref = requireFile(classifyLinkTarget('/opt/x/a.ts'))
    expect(resolveFileReference(ref, base).absolutePath).toBe('/opt/x/a.ts')
  })

  it('Windows 绝对路径：归一化路径与 pathKind 保留', () => {
    const ref = requireFile(classifyLinkTarget('D:\\repo\\a.md'))
    const resolved = resolveFileReference(ref, base)
    expect(resolved.path).toBe('D:/repo/a.md')
    expect(resolved.pathKind).toBe('windows-absolute')
  })
})

interface HostSpy { // oe-exempt:20261221:test:验收测试内部 spy 装配类型，仅本文件消费
  host: FileReferenceHost
  exists: ReturnType<typeof vi.fn>
  candidatesOf: ReturnType<typeof vi.fn>
}

function makeHost(existing: readonly string[], candidates: Record<string, readonly string[]> = {}): HostSpy {
  const exists = vi.fn(async (p: string) => existing.includes(p))
  const candidatesOf = vi.fn(async (b: string) => candidates[b] ?? [])
  return { host: { exists, candidatesOf }, exists, candidatesOf }
}

describe('createFileReferenceService：异步存在性与缓存', () => {
  const base: LinkResolutionBase = { baseDir: '/repo' }

  it('peek 未解析返回 undefined；resolve 后命中缓存并回填', async () => {
    const { host, exists } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const ref = requireFile(classifyLinkTarget('src/a.ts#L24'))

    expect(service.peek(ref, base)).toBeUndefined()
    const state = await service.resolve(ref, base)
    expect(state).toMatchObject({
      status: 'exists',
      absolutePath: '/repo/src/a.ts',
      resolvedPath: 'src/a.ts',
      range: { startLine: 24 },
    })
    expect(exists).toHaveBeenCalledWith('/repo/src/a.ts')
    expect(service.peek(ref, base)).toMatchObject({ status: 'exists' })

    const again = await service.resolve(ref, base)
    expect(again.status).toBe('exists')
    expect(exists).toHaveBeenCalledTimes(1)
  })

  it('missing：宿主回答不存在', async () => {
    const { host, exists } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const state = await service.resolve(requireFile(classifyLinkTarget('src/missing.ts')), base)
    expect(state.status).toBe('missing')
    expect(state.absolutePath).toBe('/repo/src/missing.ts')
    expect(exists).toHaveBeenCalledWith('/repo/src/missing.ts')
  })

  it('相对路径无 baseDir → unavailable（带 reason）', async () => {
    const { host, exists } = makeHost([])
    const service = createFileReferenceService(host)
    const state = await service.resolve(requireFile(classifyLinkTarget('src/a.ts')), {})
    expect(state.status).toBe('unavailable')
    expect(state.reason).toBeTruthy()
    expect(exists).not.toHaveBeenCalled()
  })

  it('裸 basename：多候选 → ambiguous（candidates 全量），单候选 → exists，无候选 → missing', async () => {
    const { host, candidatesOf } = makeHost([], {
      'a.ts': ['/repo/src/a.ts', '/repo/other/a.ts'],
      'unique.ts': ['/repo/src/unique.ts'],
      'nope.ts': [],
    })
    const service = createFileReferenceService(host)

    const ambiguous = await service.resolve(requireFile(classifyLinkTarget('a.ts')), base)
    expect(ambiguous.status).toBe('ambiguous')
    expect(ambiguous.candidates).toEqual(expect.arrayContaining(['/repo/src/a.ts', '/repo/other/a.ts']))
    expect(ambiguous.candidates).toHaveLength(2)

    const unique = await service.resolve(requireFile(classifyLinkTarget('unique.ts')), base)
    expect(unique.status).toBe('exists')
    expect(unique.absolutePath).toBe('/repo/src/unique.ts')

    const none = await service.resolve(requireFile(classifyLinkTarget('nope.ts')), base)
    expect(none.status).toBe('missing')
    expect(candidatesOf).toHaveBeenCalledWith('a.ts')
  })

  it('invalidate 失效存在性缓存：peek 清空且下次 resolve 重新查询宿主', async () => {
    const { host, exists } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const ref = requireFile(classifyLinkTarget('src/a.ts'))

    await service.resolve(ref, base)
    expect(exists).toHaveBeenCalledTimes(1)

    service.invalidate()
    expect(service.peek(ref, base)).toBeUndefined()

    await service.resolve(ref, base)
    expect(exists).toHaveBeenCalledTimes(2)
  })

  it('resolveMany：按入参顺序返回批量结果', async () => {
    const { host } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const refs = [
      requireFile(classifyLinkTarget('src/a.ts')),
      requireFile(classifyLinkTarget('src/missing.ts')),
    ]
    const states = await service.resolveMany(refs, base)
    expect(states.map((s) => s.status)).toEqual(['exists', 'missing'])
  })
})
