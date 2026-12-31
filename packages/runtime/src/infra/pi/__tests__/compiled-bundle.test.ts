/** @real-impl src/infra/pi/compiled-bundle.ts */
/** compiled-bundle 单元测试（Pi-Bolt AOT bundled 装配判定 + spawn 参数转换）。
 *  mock 型逻辑测试：fixture 全部落 mkdtemp 自建临时树（fs-guard 白名单内），不触真实目录。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  buildCompiledExtensionsEnv,
  readCompiledBundleInfo,
  resolveBundledExtensionsRoot,
  transformCompiledSpawnOptions,
  type CompiledBundleInfo,
} from '../compiled-bundle.js'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pi-compiled-bundle-'))
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
})

/** 造一个「pi 可执行文件 + build-info.json」的同目录形态，返回 pi 伪路径。 */
function makePiDir(buildInfo: unknown): string {
  const dir = join(workDir, `pi-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'pi'), '', { flag: 'w' })
  if (buildInfo !== undefined) {
    writeFileSync(join(dir, 'build-info.json'), typeof buildInfo === 'string' ? buildInfo : JSON.stringify(buildInfo))
  }
  return join(dir, 'pi')
}

const BUNDLE_INFO: CompiledBundleInfo = { mode: 'bundle', plugins: ['pi-artifact', 'pi-goal'] }

describe('readCompiledBundleInfo', () => {
  it("piPath='pi' → undefined（PATH 解析不可信同目录）", () => {
    expect(readCompiledBundleInfo('pi')).toBeUndefined()
  })

  it('空路径 → undefined', () => {
    expect(readCompiledBundleInfo('')).toBeUndefined()
  })

  it('同目录无 build-info.json → undefined（不抛）', () => {
    const dir = join(workDir, 'no-info')
    mkdirSync(dir, { recursive: true })
    expect(readCompiledBundleInfo(join(dir, 'pi'))).toBeUndefined()
  })

  it('非法 JSON → undefined（不抛）', () => {
    expect(readCompiledBundleInfo(makePiDir('{ not json'))).toBeUndefined()
  })

  it('mode=base → undefined（engine-only base 不按 bundled 装配）', () => {
    expect(readCompiledBundleInfo(makePiDir({ mode: 'base', plugins: ['pi-goal'] }))).toBeUndefined()
  })

  it('plugins 空 / 非数组 / 含非 string → undefined', () => {
    expect(readCompiledBundleInfo(makePiDir({ mode: 'bundle', plugins: [] }))).toBeUndefined()
    expect(readCompiledBundleInfo(makePiDir({ mode: 'bundle', plugins: 'pi-goal' }))).toBeUndefined()
    expect(readCompiledBundleInfo(makePiDir({ mode: 'bundle', plugins: ['pi-goal', 3] }))).toBeUndefined()
  })

  it('可选版本字段非 string → undefined', () => {
    expect(readCompiledBundleInfo(makePiDir({ mode: 'bundle', plugins: ['pi-goal'], piVersion: 1 }))).toBeUndefined()
    expect(readCompiledBundleInfo(makePiDir({ mode: 'bundle', plugins: ['pi-goal'], piBoltVersion: {} }))).toBeUndefined()
  })

  it('JSON 顶层非对象（数组/标量）→ undefined', () => {
    expect(readCompiledBundleInfo(makePiDir('[1,2]'))).toBeUndefined()
    expect(readCompiledBundleInfo(makePiDir('"bundle"'))).toBeUndefined()
  })

  it('合法 bundle 产物 → 解析成功（含/缺可选字段两形态）', () => {
    const full = readCompiledBundleInfo(makePiDir({ mode: 'bundle', plugins: ['pi-artifact'], piVersion: '1.12.0', piBoltVersion: '0.3.0' }))
    expect(full).toEqual({ mode: 'bundle', plugins: ['pi-artifact'], piVersion: '1.12.0', piBoltVersion: '0.3.0' })
    const minimal = readCompiledBundleInfo(makePiDir({ mode: 'bundle', plugins: ['pi-artifact', 'pi-goal'] }))
    expect(minimal).toEqual({ mode: 'bundle', plugins: ['pi-artifact', 'pi-goal'] })
  })
})

describe('resolveBundledExtensionsRoot', () => {
  it('packaged=true → <root>/extensions/@zhushanwen（存在才返回）', () => {
    const root = join(workDir, 'resources-root')
    const scope = join(root, 'extensions', '@zhushanwen')
    expect(resolveBundledExtensionsRoot(root, true)).toBeUndefined()
    mkdirSync(scope, { recursive: true })
    expect(resolveBundledExtensionsRoot(root, true)).toBe(scope)
  })

  it('dev → <root>/resources/extensions/@zhushanwen（存在才返回）', () => {
    const root = join(workDir, 'apps-root')
    const scope = join(root, 'resources', 'extensions', '@zhushanwen')
    expect(resolveBundledExtensionsRoot(root, false)).toBeUndefined()
    mkdirSync(scope, { recursive: true })
    expect(resolveBundledExtensionsRoot(root, false)).toBe(scope)
  })
})

describe('buildCompiledExtensionsEnv', () => {
  it('键为 TAIJI_EXTENSIONS_ROOT、值为 scope 根', () => {
    expect(buildCompiledExtensionsEnv('/staged/@zhushanwen')).toEqual({ TAIJI_EXTENSIONS_ROOT: '/staged/@zhushanwen' })
  })
})

/** 造 staged scope 根 + 一个带 pi.skills 的包目录（skillsDirNames 为空则不建 skills 目录）。 */
function makeStagedPkg(root: string, pkgName: string, opts: { skills?: string[]; skillDirs?: string[]; pkgJson?: string }): string {
  const pkgDir = join(root, pkgName)
  mkdirSync(pkgDir, { recursive: true })
  if (opts.pkgJson !== undefined) {
    writeFileSync(join(pkgDir, 'package.json'), opts.pkgJson)
  } else {
    const pi: Record<string, unknown> = {}
    if (opts.skills !== undefined) pi.skills = opts.skills
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: `@zhushanwen/${pkgName}`, pi }))
  }
  for (const dir of opts.skillDirs ?? []) {
    mkdirSync(join(pkgDir, dir), { recursive: true })
  }
  return pkgDir
}

describe('transformCompiledSpawnOptions', () => {
  function fixture() {
    const root = join(workDir, 'staged', '@zhushanwen')
    return { root, pkgDir: makeStagedPkg(root, 'pi-artifact', { skills: ['./skills'], skillDirs: ['skills'] }) }
  }

  it('命中 plugins 的 staged 包路径 → builtin:<pkg>，并收集包 pi.skills', () => {
    const { root, pkgDir } = fixture()
    const result = transformCompiledSpawnOptions(
      { extensionPaths: [pkgDir] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.extensionPaths).toEqual(['builtin:pi-artifact'])
    expect(result.compiledExtensionCount).toBe(1)
    expect(result.skillPaths).toEqual([join(pkgDir, 'skills')])
  })

  it('pi.skills 项目录不存在 → 跳过该条（不抛、不产出路径）', () => {
    const root = join(workDir, 'staged', '@zhushanwen')
    const pkgDir = makeStagedPkg(root, 'pi-goal', { skills: ['./missing-skills'] })
    const result = transformCompiledSpawnOptions(
      { extensionPaths: [pkgDir] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.extensionPaths).toEqual(['builtin:pi-goal'])
    expect(result.skillPaths).toBeUndefined()
  })

  it('pi.skills 缺失 / 非数组 / 非法 JSON → 无追加不抛', () => {
    const root = join(workDir, 'staged', '@zhushanwen')
    const noSkills = makeStagedPkg(root, 'pi-artifact', {})
    expect(transformCompiledSpawnOptions({ extensionPaths: [noSkills] }, { bundleInfo: BUNDLE_INFO, extensionsRoot: root }).skillPaths).toBeUndefined()
    const badShape = makeStagedPkg(root, 'pi-goal', { pkgJson: JSON.stringify({ name: 'x', pi: { skills: 'skills' } }) })
    expect(transformCompiledSpawnOptions({ extensionPaths: [badShape] }, { bundleInfo: BUNDLE_INFO, extensionsRoot: root }).skillPaths).toBeUndefined()
    const badJson = makeStagedPkg(root, 'pi-artifact', { pkgJson: '{ broken' })
    expect(transformCompiledSpawnOptions({ extensionPaths: [badJson] }, { bundleInfo: BUNDLE_INFO, extensionsRoot: root }).skillPaths).toBeUndefined()
  })

  it('pi.skills 逃逸包目录的条目（../evil）→ 不收集', () => {
    const root = join(workDir, 'staged', '@zhushanwen')
    const pkgDir = makeStagedPkg(root, 'pi-artifact', { skills: ['../evil', './skills'], skillDirs: ['skills'] })
    const result = transformCompiledSpawnOptions(
      { extensionPaths: [pkgDir] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.skillPaths).toEqual([join(pkgDir, 'skills')])
    expect(result.skillPaths?.some((p) => p.includes('evil'))).toBe(false)
  })

  it('原 skillPaths 保持在前，包 skills 去重追加', () => {
    const { root, pkgDir } = fixture()
    const existingSkill = join(pkgDir, 'skills')
    const result = transformCompiledSpawnOptions(
      { skillPaths: [existingSkill, '/user/skills-a'], extensionPaths: [pkgDir] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.skillPaths).toEqual([existingSkill, '/user/skills-a'])
  })

  it('root 外路径 / 未命中 plugins / 带子路径 → 保持原路径', () => {
    const root = join(workDir, 'staged', '@zhushanwen')
    const outside = join(workDir, 'elsewhere', 'pi-artifact')
    const notCompiled = makeStagedPkg(root, 'pi-canvas', {})
    const nested = join(root, 'pi-artifact', 'skills')
    const result = transformCompiledSpawnOptions(
      { extensionPaths: [outside, notCompiled, nested] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.extensionPaths).toEqual([outside, notCompiled, nested])
    expect(result.compiledExtensionCount).toBe(0)
    expect(result.skillPaths).toBeUndefined()
  })

  it('同前缀伪装目录（<root>-evil/pi-artifact）不命中 root 内判定', () => {
    const root = join(workDir, 'staged', '@zhushanwen')
    const evilRoot = `${root}-evil`
    const evilPkg = makeStagedPkg(evilRoot, 'pi-artifact', { skills: ['./skills'], skillDirs: ['skills'] })
    const result = transformCompiledSpawnOptions(
      { extensionPaths: [evilPkg] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.extensionPaths).toEqual([evilPkg])
    expect(result.compiledExtensionCount).toBe(0)
  })

  it('noSkills=true → 不追加包 skills，原 skillPaths 原样保留', () => {
    const { root, pkgDir } = fixture()
    const result = transformCompiledSpawnOptions(
      { skillPaths: ['/user/skills-a'], extensionPaths: [pkgDir], noSkills: true },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.extensionPaths).toEqual(['builtin:pi-artifact'])
    expect(result.skillPaths).toEqual(['/user/skills-a'])
    expect(result.compiledExtensionCount).toBe(1)
  })

  it('extensionPaths undefined → 结果 undefined、count 0；skillPaths 原样透传', () => {
    const { root } = fixture()
    const result = transformCompiledSpawnOptions(
      { skillPaths: ['/user/skills-a'] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.extensionPaths).toBeUndefined()
    expect(result.compiledExtensionCount).toBe(0)
    expect(result.skillPaths).toEqual(['/user/skills-a'])
  })

  it('原 skillPaths undefined 且无包 skills → skillPaths undefined（无 --skill 语义）', () => {
    const root = join(workDir, 'staged', '@zhushanwen')
    const pkgDir = makeStagedPkg(root, 'pi-artifact', {})
    const result = transformCompiledSpawnOptions(
      { extensionPaths: [pkgDir] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.skillPaths).toBeUndefined()
  })

  it('不 mutate 入参', () => {
    const { root, pkgDir } = fixture()
    const options = { skillPaths: ['/user/skills-a'], extensionPaths: [pkgDir] }
    const snapshot = JSON.parse(JSON.stringify(options))
    transformCompiledSpawnOptions(options, { bundleInfo: BUNDLE_INFO, extensionsRoot: root })
    expect(options).toEqual(snapshot)
  })

  it('多包命中：skills 按命中顺序合并去重', () => {
    const root = join(workDir, 'staged', '@zhushanwen')
    const artifact = makeStagedPkg(root, 'pi-artifact', { skills: ['./skills'], skillDirs: ['skills'] })
    const goal = makeStagedPkg(root, 'pi-goal', { skills: ['./skills'], skillDirs: ['skills'] })
    const result = transformCompiledSpawnOptions(
      { extensionPaths: [artifact, goal] },
      { bundleInfo: BUNDLE_INFO, extensionsRoot: root },
    )
    expect(result.extensionPaths).toEqual(['builtin:pi-artifact', 'builtin:pi-goal'])
    expect(result.compiledExtensionCount).toBe(2)
    expect(result.skillPaths).toEqual([join(artifact, 'skills'), join(goal, 'skills')])
  })
})
