/**
 * npm-installer fetchPackageVersions 单测（插件安装前版本下拉数据源）。
 *
 * 覆盖目标：fetchPackageVersions 全分支——合法路径（semver 过滤 + 降序 + latest 取
 * dist-tags 而非最大版本）/ 无 latest（not_found）/ 全非法版本（not_found）。
 *
 * registry 注入沿用 npm-installer-tarball-stall.test.ts 模式：经 NpmHttpGetTransport 注入
 * 可控响应流（零真网络/零 TLS 服务器）；NPM_CONFIG_REGISTRY 只指向假 https 域名（SSRF
 * 校验只认 https + 非纯 IP host）。本文件只回 metadata JSON（无 tarball / 无解压）。
 *
 * 运行：cd packages/runtime && npx vitest run test/npm-installer-fetch-versions.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { PassThrough } from 'node:stream'
import {
  fetchPackageVersions,
  NpmInstallError,
  type NpmHttpGetRequest,
  type NpmHttpGetTransport,
} from '../src/infra/installers/npm-installer.js'

const TEST_REGISTRY = 'https://registry.test'
const METADATA_URL = `${TEST_REGISTRY}/fake-pkg`

/** registry metadata 应答（按用例切换；undefined = 404） */
let metadataBody: Record<string, unknown> | undefined

/** 可控 GET 传输：按 metadataBody 回 JSON / 404（响应流语义 = PassThrough 模拟 IncomingMessage）。 */
const transport: NpmHttpGetTransport = (url, onResponse) => {
  const req: NpmHttpGetRequest = {
    on: () => req,
    destroy: () => {},
  }
  if (url === METADATA_URL && metadataBody !== undefined) {
    const res = new PassThrough() as PassThrough & { statusCode: number; headers: Record<string, string> }
    res.statusCode = 200
    res.headers = { 'content-type': 'application/json' }
    res.end(JSON.stringify(metadataBody))
    queueMicrotask(() => onResponse(res as unknown as IncomingMessage))
    return req
  }
  const res = new PassThrough() as PassThrough & { statusCode: number; headers: Record<string, string> }
  res.statusCode = 404
  res.headers = {}
  res.end('not found')
  queueMicrotask(() => onResponse(res as unknown as IncomingMessage))
  return req
}

beforeEach(() => {
  vi.stubEnv('NPM_CONFIG_REGISTRY', TEST_REGISTRY)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('fetchPackageVersions', () => {
  it('合法路径：非法 semver 被过滤、合法版本降序、prerelease 保留、latest 取 dist-tags（非最大版本）', async () => {
    metadataBody = {
      'dist-tags': { latest: '1.0.0' },
      versions: {
        // 乱序 + 混入非法版本：2.0.0 > 1.0.0 > 1.0.0-beta.1 > 0.9.1（prerelease 低于同号 release）
        '0.9.1': { version: '0.9.1', dist: { tarball: 'x' } },
        'not-semver': { version: 'not-semver', dist: { tarball: 'x' } },
        '1.0.0-beta.1': { version: '1.0.0-beta.1', dist: { tarball: 'x' } },
        '2.0.0': { version: '2.0.0', dist: { tarball: 'x' } },
        '1.0.0': { version: '1.0.0', dist: { tarball: 'x' } },
      },
    }
    const result = await fetchPackageVersions('fake-pkg', undefined, transport)
    expect(result.versions).toEqual(['2.0.0', '1.0.0', '1.0.0-beta.1', '0.9.1'])
    // latest 是 dist-tags 契约值——2.0.0 存在但 latest 仍取 1.0.0（下拉默认值语义）
    expect(result.latest).toBe('1.0.0')
  })

  it('无 latest dist-tag：not_found', async () => {
    metadataBody = {
      'dist-tags': {},
      versions: { '1.0.0': { version: '1.0.0', dist: { tarball: 'x' } } },
    }
    const promise = fetchPackageVersions('fake-pkg', undefined, transport)
    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'not_found' })
    await expect(promise).rejects.toThrow(/No latest version found for fake-pkg/)
  })

  it('versions 全部非法 semver：not_found（过滤后空集不可当「有版本」返回）', async () => {
    metadataBody = {
      'dist-tags': { latest: '1.0.0' },
      versions: {
        'not-semver': { version: 'not-semver', dist: { tarball: 'x' } },
        'also-bad!': { version: 'also-bad!', dist: { tarball: 'x' } },
      },
    }
    const promise = fetchPackageVersions('fake-pkg', undefined, transport)
    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'not_found' })
    await expect(promise).rejects.toThrow(/No published versions found for fake-pkg/)
  })
})
