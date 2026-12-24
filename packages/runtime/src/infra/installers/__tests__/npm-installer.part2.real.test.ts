/** @real-impl src/infra/installers/npm-installer.ts, src/utils/path-utils.ts */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isUnderOrEqual } from '../../../utils/path-utils.js'
import { NpmInstallError, installPackage, isPrivateIp, uninstallPackage } from '../npm-installer.js'

describe('npm-skill-bundle', () => {
describe('npm-installer-name-validation', () => {
describe('RT-8#3: isUnderOrEqual 检查语义（node_modules 边界判定）', () => {
  const nodeModulesDir = '/proj/node_modules'

  it.each([
    ['../', '相对上跳'],
    ['../../x', '多级上跳'],
    ['a/../../b', '中段上跳'],
  ])('join(nodeModulesDir, %s) 逃出边界 → isUnderOrEqual false（%s）', (name) => {
    expect(isUnderOrEqual(nodeModulesDir, join(nodeModulesDir, name))).toBe(false)
  })

  it('绝对路径 child（边界外）→ isUnderOrEqual false', () => {
    expect(isUnderOrEqual(nodeModulesDir, '/etc/passwd')).toBe(false)
  })

  it.each([
    ['lodash', '普通包'],
    ['@scope/pkg', 'scoped 包'],
  ])('join(nodeModulesDir, %s) 在边界内 → isUnderOrEqual true（%s）', (name) => {
    expect(isUnderOrEqual(nodeModulesDir, join(nodeModulesDir, name))).toBe(true)
  })
})
describe('RT-8#3: 调用点接线（uninstall/install 在 rmSync 前拒绝越界名）', () => {
  let root: string
  let nodeModulesDir: string
  let outsideDir: string
  let outsideFile: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'npm-name-guard-'))
    nodeModulesDir = join(root, 'node_modules')
    mkdirSync(nodeModulesDir)
    // node_modules 之外的诱饵：非法名若穿透检查会被 rmSync 递归删除
    outsideDir = join(root, 'outside')
    mkdirSync(outsideDir)
    outsideFile = join(outsideDir, 'precious.txt')
    writeFileSync(outsideFile, 'must-survive', 'utf-8')
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('uninstallPackage 遇 ../ 越界名：抛错 + node_modules 外目录原样保留', async () => {
    await expect(uninstallPackage('../../outside', nodeModulesDir)).rejects.toThrow(NpmInstallError)
    expect(existsSync(outsideFile)).toBe(true)
    expect(existsSync(outsideDir)).toBe(true)
  })

  it.each([
    ['a/../../outside', '中段上跳'],
    ['@scope/../outside', 'scoped 尾段上跳'],
  ])('uninstallPackage 遇 %s（%s）：抛错 + 外部目录保留', async (name) => {
    await expect(uninstallPackage(name, nodeModulesDir)).rejects.toThrow(/Invalid package name|escapes node_modules/)
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('installPackage 遇越界名：在发起任何网络请求前即抛（validateNpmName 前置于 fetchMetadata）', async () => {
    await expect(installPackage('../../outside', nodeModulesDir)).rejects.toThrow(/Invalid package name/)
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('uninstallPackage 合法名：不抛（目录不存在时安静返回）', async () => {
    await expect(uninstallPackage('lodash', nodeModulesDir)).resolves.toBeUndefined()
  })

  it('uninstallPackage 合法 scoped 名且目录存在：只删包目录，node_modules 本体保留', async () => {
    const pkgDir = join(nodeModulesDir, '@scope', 'pkg')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'index.js'), 'x', 'utf-8')

    await expect(uninstallPackage('@scope/pkg', nodeModulesDir)).resolves.toBeUndefined()
    expect(existsSync(pkgDir)).toBe(false)
    expect(existsSync(nodeModulesDir)).toBe(true)
  })
})
})

describe('npm-installer-ssrf', () => {
describe('isPrivateIp — 13 条内网/特殊用途段全部拦截', () => {
  it.each([
    ['0.0.0.0', '0.0.0.0/8'],
    ['10.1.2.3', '10.0.0.0/8'],
    ['127.0.0.1', '127.0.0.0/8 loopback'],
    ['169.254.1.1', '169.254.0.0/16 link-local'],
    ['172.16.0.1', '172.16.0.0/12 起始'],
    ['172.31.255.255', '172.16.0.0/12 结束'],
    ['192.0.2.1', '192.0.2.0/24 TEST-NET-1'],
    ['192.168.1.1', '192.168.0.0/16'],
    ['198.51.100.1', '198.51.100.0/24 TEST-NET-2'],
    ['203.0.113.1', '203.0.113.0/24 TEST-NET-3'],
    ['224.0.0.1', '224.0.0.0/4 multicast'],
    ['239.255.255.255', '239.0.0.0/8 multicast'],
    ['240.0.0.1', '240.0.0.0/4 reserved'],
    ['255.255.255.255', '255.0.0.0/8 broadcast'],
  ])('blocks %s (%s)', (ip) => {
    expect(isPrivateIp(ip)).toBe(true)
  })

  it.each([
    ['8.8.8.8'],
    ['1.1.1.1'],
    ['172.32.0.1'],
    ['172.15.0.1'],
    ['192.169.1.1'],
    ['11.0.0.1'],
  ])('allows public IP %s', (ip) => {
    expect(isPrivateIp(ip)).toBe(false)
  })
})
})
})
