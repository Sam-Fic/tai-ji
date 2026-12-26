/** @real-impl src/infra/installers/npm-installer.ts */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NpmInstallError, installDependencies, validateNpmName } from '../npm-installer.js'

let projectDir: string

describe('npm-skill-bundle', () => {
describe('npm-installer-deps-failed', () => {
beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'taiji-deps-failed-'))
})
afterEach(() => {
  try {
    rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  } catch { /* ignore */ }
})
describe('RT-8#4: installDependencies 失败聚合', () => {
  it('无 package.json → 空清单（合法 no-op，防回归：不得进 failed[]）', async () => {
    const result = await installDependencies(projectDir)
    expect(result.failed).toEqual([])
  })

  it('空 dependencies → 空清单', async () => {
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ name: 'x', dependencies: {} }), 'utf-8')
    const result = await installDependencies(projectDir)
    expect(result.failed).toEqual([])
  })

  it('package.json 解析失败 → failed 含 name="package.json" 与原因（此前静默 return）', async () => {
    writeFileSync(join(projectDir, 'package.json'), '{ not valid json !!', 'utf-8')
    const result = await installDependencies(projectDir)
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0]!.name).toBe('package.json')
    expect(result.failed[0]!.error.length).toBeGreaterThan(0)
  })

  it('单个依赖安装失败 → 进 failed[] 且其余依赖继续尝试（此前仅 warn 后吞掉）', async () => {
    // 两个非法包名：均在 fetchMetadata 顶部被 validateNpmName 拒绝（零网络），
    // 逐条进 failed[] 证明 for 循环未被首个失败短路
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({
      dependencies: {
        '../evil': '^1.0.0',
        'has space': '^1.0.0',
      },
    }), 'utf-8')

    const result = await installDependencies(projectDir)
    expect(result.failed.map(f => f.name)).toEqual(['../evil', 'has space'])
    expect(result.failed.every(f => f.error.includes('Invalid package name'))).toBe(true)
  })
})
});

describe('npm-installer-name-validation', () => {
describe('RT-8#3: validateNpmName 白名单（非法名必抛，消息含恢复动作）', () => {
  it.each([
    ['../', '相对上跳'],
    ['../../x', '多级上跳'],
    ['/etc/passwd', '绝对路径'],
    ['a/../../b', '符号链接形态名（中段上跳）'],
    ['@scope/../pkg', '含 .. 的 scoped 名'],
    ['@scope/..', 'scoped 尾段为 ..（join 后 = nodeModulesDir 本身）'],
    ['..', '纯上跳段'],
    ['.', '当前段'],
    ['@scope/pkg/extra', 'scoped 多段斜杠'],
    ['@/pkg', '空 scope'],
    ['@scope/', '空包段'],
    ['@scope', '缺 / 的 scoped 前缀'],
    ['.hidden-pkg', '前导点'],
    ['_private', '前导下划线'],
    ['Upper-Case', '大写字母'],
    ['has space', '空格'],
    ['has~tilde', '非白名单字符 ~'],
    ['leading ', '尾随空格'],
  ])('拒绝 %s（%s）', (name) => {
    expect(() => validateNpmName(name)).toThrow(NpmInstallError)
    expect(() => validateNpmName(name)).toThrow(/Invalid package name/)
    expect(() => validateNpmName(name)).toThrow(/tampering|blocked/)
  })

  it('空名与超长名（>214）拒绝', () => {
    expect(() => validateNpmName('')).toThrow(/Invalid package name/)
    expect(() => validateNpmName('a'.repeat(215))).toThrow(/214/)
  })

  it.each([
    ['lodash', '普通包'],
    ['@scope/pkg', 'scoped 包'],
    ['@zhushanwen/pi-todo', '真实 scoped 包'],
    ['left-pad', '连字符'],
    ['a.b.c', '点分段'],
    ['a_b', '下划线中缀'],
    ['tiny', '短名'],
  ])('放行合法名 %s（%s）', (name) => {
    expect(() => validateNpmName(name)).not.toThrow()
  })
})
})
})
