/**
 * pi-distribution 单测：pi 平台分发矩阵、平台包与二进制命名、registry 元数据锚解析。
 *
 * extractPiDist 由 CI 锚解析与运行时装机两处调用方共用，它们只凭返回值裁决后续动作
 * （有锚 → CI 写入 manifest、运行时下载并校验；无锚 → CI 重试 / 运行时显式失败）。
 * 本文件守住：两种合法形态都取得到锚；其余残缺输入一律返回 undefined，不抛异常、
 * 不替调用方猜版本。
 */
import { describe, expect, it } from 'vitest'
import {
  PI_PLATFORM_MATRIX,
  extractPiDist,
  piBinaryName,
  piPackageName,
  type PiAssetAnchor,
} from '../pi-distribution'

const VERSION = '1.8.0'
const ANCHOR: PiAssetAnchor = {
  integrity: 'sha512-A',
  tarball: 'https://registry.npmjs.org/@zhushanwen/pi-binary-darwin-arm64/-/pi-binary-darwin-arm64-1.8.0.tgz',
}

/** 残缺输入清单：registry 元数据任一层级缺字段或类型不符。 */
const MALFORMED: ReadonlyArray<readonly [label: string, metadata: unknown]> = [
  ['metadata 为 null', null],
  ['metadata 为字符串', 'not-an-object'],
  ['既无 dist 也无 versions', {}],
  ['目标版本条目缺 dist', { versions: { [VERSION]: { name: 'x' } } }],
  ['目标版本的 dist 为字符串', { versions: { [VERSION]: { dist: 'sha512-A' } } }],
  ['顶层 dist 为 null', { dist: null }],
  ['dist 缺 integrity', { dist: { tarball: ANCHOR.tarball } }],
  ['dist 缺 tarball', { dist: { integrity: ANCHOR.integrity } }],
  ['dist.integrity 非字符串', { dist: { integrity: 42, tarball: ANCHOR.tarball } }],
  ['dist.tarball 非字符串', { dist: { integrity: ANCHOR.integrity, tarball: null } }],
]

describe('extractPiDist（registry 元数据锚解析）', () => {
  it('版本文档形态（npmjs 版本端点：顶层 dist、无 versions 键）→ 取到锚', () => {
    const metadata = { name: '@zhushanwen/pi-binary-darwin-arm64', version: VERSION, dist: { ...ANCHOR, shasum: 'f' } }
    // 锚原样写入 pi-assets manifest：只保留 integrity 与 tarball，shasum 等旁字段不带入
    expect(extractPiDist(metadata, VERSION)).toEqual(ANCHOR)
  })

  it('整包元数据形态（镜像滞留的 packument：versions[version].dist）→ 取到锚', () => {
    const metadata = { name: '@zhushanwen/pi-binary-darwin-arm64', versions: { [VERSION]: { version: VERSION, dist: ANCHOR } } }
    expect(extractPiDist(metadata, VERSION)).toEqual(ANCHOR)
  })

  it('版本键精确匹配：缺目标版本返回 undefined，不取相邻版本、不取 dist-tags.latest', () => {
    const metadata = {
      'dist-tags': { latest: '1.9.0' },
      versions: { '1.9.0': { dist: ANCHOR }, [`${VERSION}-rc.1`]: { dist: ANCHOR } },
    }
    expect(extractPiDist(metadata, VERSION)).toBeUndefined()
  })

  it.each(MALFORMED)('残缺输入返回 undefined、不抛：%s', (_label, metadata) => {
    expect(extractPiDist(metadata, VERSION)).toBeUndefined()
  })
})

describe('piBinaryName / piPackageName（平台包名与二进制名公式）', () => {
  it('二进制名：win32 带 .exe 后缀，darwin / linux 不带', () => {
    expect(piBinaryName('win32', 'arm64')).toBe('pi-windows-arm64.exe')
    expect(piBinaryName('darwin', 'arm64')).toBe('pi-darwin-arm64')
    expect(piBinaryName('linux', 'x64')).toBe('pi-linux-x64')
  })

  it('平台包名：@zhushanwen/pi-binary-<platform>-<arch>', () => {
    expect(piPackageName('darwin', 'arm64')).toBe('@zhushanwen/pi-binary-darwin-arm64')
    expect(piPackageName('win32', 'x64')).toBe('@zhushanwen/pi-binary-win32-x64')
  })
})

describe('PI_PLATFORM_MATRIX（pi 平台分发的唯一矩阵）', () => {
  it('覆盖 darwin / win32 / linux × arm64 / x64 六个组合，无重复', () => {
    const keys = PI_PLATFORM_MATRIX.map(([platform, arch]) => `${platform}-${arch}`).sort()
    expect(keys).toEqual(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'])
  })
})
