/** @real-impl src/services/scanners/skill-scanner.ts, src/services/skill-dir-config.ts */
/**
 * services-misc 合并目标 part 3（gated / real 分片）。
 *
 * 合并来源：test/domains-bundle.test.ts 的 skill-dir-config 节（buildDirConfigs）
 * 与 skill-scanner 节（parseSkillMd argumentHint / description & triggers）。
 * 保留各节最外层 describe 名（skill-dir-config / skill-scanner，cw 验收标记 reporter 依赖）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  PRESET_AGENT_DIRS,
  PRESET_EXTENSION_DIRS,
  PRESET_SKILL_DIRS,
  buildDirConfigs,
} from '../skill-dir-config.js';
import { parseSkillMd } from '../scanners/skill-scanner.js';

// skill-dir 测试的家目录隔离通道：本 vitest 环境里 `process.env.HOME = x` 赋值**不回写
// native environ**（实测：赋值后 os.homedir() 仍返回真实家目录，node -e 同赋值则生效）——
// env-stub 方案结构性失效。改走可包装 homedir（vi.mock 文件级，其余 os 成员原样透传；
// current=undefined 时回落真实值，模块顶层求值与其他域测试零波及）。
const homedirOverride = vi.hoisted(() => ({ current: undefined as string | undefined }))
vi.mock('node:os', async (importActual) => {
  const actual = await importActual<typeof import('node:os')>()
  return {
    ...actual,
    homedir: () => homedirOverride.current ?? actual.homedir(),
  }
})

// ======================================================================
// ← test/skill-dir-config.test.ts
// ======================================================================

describe('npm-skill-bundle', () => {
describe('skill-dir-config', () => {
describe('skill-dir-config buildDirConfigs', () => {
  let tmpRealDir: string

  beforeEach(() => {
    tmpRealDir = mkdtempSync(join(tmpdir(), 'skill-dircfg-'))
  })

  afterEach(() => {
    rmSync(tmpRealDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('过滤不存在的绝对路径脏数据（/path/a 等 pi 占位符）', () => {
    const configs = buildDirConfigs(PRESET_SKILL_DIRS, { projectPaths: [], globalPaths: ['/path/a', '/path/b'] })
    const enabled = configs.filter(c => c.enabled)
    expect(enabled).toHaveLength(0)
    expect(configs.every(c => c.enabled === false)).toBe(true)
  })

  it('保留存在的绝对路径，过滤不存在的', () => {
    const configs = buildDirConfigs([], { projectPaths: [], globalPaths: [tmpRealDir, '/path/a'] })
    const enabledPaths = configs.filter(c => c.enabled).map(c => c.path)
    expect(enabledPaths).toContain(tmpRealDir)
    expect(enabledPaths).not.toContain('/path/a')
  })

  it('~ 路径展开后存在则保留为 enabled（确定性，不依赖测试机环境）', () => {
    // 家目录隔离走 homedirOverride（env-stub 在本 vitest 环境不回写 native environ，
    // 见文件头 mock 注释）；fakeHome 落 tmpdir = fs-guard 白名单内可写。
    const fakeHome = mkdtempSync(join(tmpdir(), 'skill-home-'))
    homedirOverride.current = fakeHome
    try {
      const tmpHomeSubdir = mkdtempSync(join(fakeHome, '.skill-test-'))
      const tildePath = '~/' + basename(tmpHomeSubdir)
      const configs = buildDirConfigs([], { projectPaths: [], globalPaths: [tildePath, '/path/a'] })
      const enabled = configs.filter(c => c.enabled)
      expect(enabled.map(c => c.path)).toContain(tildePath)
      expect(enabled.map(c => c.path)).not.toContain('/path/a')
    } finally {
      homedirOverride.current = undefined
      // fakeHome 递归删除已覆盖其下 fixture，无需单独清理 tmpHomeSubdir
      rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('相对路径不检查存在性（project scope，preset 候选语义，buildDirConfigs 不知 cwd）', () => {
    const configs = buildDirConfigs([], { projectPaths: ['.agents/skills', '.taiji/skills'], globalPaths: [] })
    const enabled = configs.filter(c => c.enabled)
    expect(enabled.map(c => c.path)).toEqual(['.agents/skills', '.taiji/skills'])
    // project scope 标注正确
    expect(enabled.every(c => c.scope === 'project')).toBe(true)
  })

  it('preset 全部未启用时，按 scope 分组追加（project preset 在前，global preset 在后）', () => {
    // PRESET_SKILL_DIRS = ['~/.agents/skills'(g), '.agents/skills'(p)]
    // （claude 已移出预设 2026-09；~/.pi/agent/skills 已移出预设 2026-10——taiji/pi 数据隔离）
    const configs = buildDirConfigs(PRESET_SKILL_DIRS, { projectPaths: [], globalPaths: [] })
    expect(configs).toHaveLength(PRESET_SKILL_DIRS.length)
    expect(configs.every(c => c.enabled === false)).toBe(true)
    // project preset（'.agents/skills'）在前，global preset（'~/.agents/skills'）在后
    expect(configs.map(c => c.path)).toEqual([
      '.agents/skills',
      '~/.agents/skills',
    ])
    expect(configs.find(c => c.path === '.agents/skills')!.scope).toBe('project')
    expect(configs.find(c => c.path === '~/.agents/skills')!.scope).toBe('global')
  })

  it('discovery 启用顺序保留（= 用户拖拽优先级，靠前覆盖靠后）', () => {
    const dirA = mkdtempSync(join(tmpdir(), 'skill-order-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'skill-order-b-'))
    try {
      const configs = buildDirConfigs([], { projectPaths: [], globalPaths: [dirB, dirA] })
      const enabled = configs.filter(c => c.enabled)
      // global 内顺序与传入一致（dirB 在前）
      expect(enabled.map(c => c.path)).toEqual([dirB, dirA])
    } finally {
      rmSync(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('v2 顺序：project.enabled → global.enabled → project.preset → global.preset', () => {
    const configs = buildDirConfigs(PRESET_SKILL_DIRS, {
      projectPaths: ['.proj-enabled'],
      globalPaths: [tmpRealDir],
    })
    const enabled = configs.filter(c => c.enabled)
    // project enabled 在最前
    expect(enabled[0]).toEqual({ path: '.proj-enabled', enabled: true, scope: 'project' })
    // global enabled 紧随
    expect(enabled[1]).toEqual({ path: tmpRealDir, enabled: true, scope: 'global' })
    // 之后是 project preset 未启用（'.agents/skills'），再 global preset 未启用
    const disabled = configs.filter(c => !c.enabled)
    expect(disabled.map(c => c.path)).toEqual(['.agents/skills', '~/.agents/skills'])
  })

  it('agent preset 结构对称（PRESET_AGENT_DIRS）', () => {
    const configs = buildDirConfigs(PRESET_AGENT_DIRS, { projectPaths: [], globalPaths: [] })
    expect(configs).toHaveLength(PRESET_AGENT_DIRS.length)
    expect(configs.every(c => c.enabled === false)).toBe(true)
  })

  it('preset 不含 claude 目录（2026-09 移除：预设成员无法真正删除 + 非默认扫描范围）', () => {
    expect(PRESET_SKILL_DIRS.some(p => p.includes('.claude'))).toBe(false)
    expect(PRESET_AGENT_DIRS.some(p => p.includes('.claude'))).toBe(false)
    expect(PRESET_EXTENSION_DIRS.some(p => p.includes('.claude'))).toBe(false)
  })

  it('preset 成员即使不存在也保留为 enabled（推荐候选语义，防回归）', () => {
    const configs = buildDirConfigs(PRESET_SKILL_DIRS, { projectPaths: [], globalPaths: ['~/.agents/skills'] })
    const agentsEntry = configs.find(c => c.path === '~/.agents/skills')
    expect(agentsEntry).toBeTruthy()
    expect(agentsEntry!.enabled).toBe(true)
    expect(agentsEntry!.scope).toBe('global')
    const otherPresets = configs.filter(c => c.path !== '~/.agents/skills' && !c.enabled)
    expect(otherPresets).toHaveLength(PRESET_SKILL_DIRS.length - 1)
  })

  it('已启用的非 preset 绝对路径（如历史遗留 claude 绝对路径）不再是预设成员，移除后不再重现', () => {
    // 用户报告的回归场景：preset 含 claude 时，用户删除该行后 buildDirConfigs 会把未启用候选补回
    // （永远删不掉）。移出预设后，遗留的已启用 claude 条目仍可见可删，且删除后不再补回。
    // 路径必须真实存在（非 preset 启用条目走 existsSync 脏数据过滤），且自建自删——
    // 禁止依赖真实 ~/.claude（CI Linux runner 无此目录，条目被过滤后 find 返回 undefined，
    // 2026-09-18 CI 实发）。
    const claudeAbs = join(tmpRealDir, '.claude', 'skills')
    mkdirSync(claudeAbs, { recursive: true })
    const configs = buildDirConfigs(PRESET_SKILL_DIRS, { projectPaths: [], globalPaths: [claudeAbs] })
    // 存量启用条目仍展示（用户可见、可手动删）
    expect(configs.find(c => c.path === claudeAbs)!.enabled).toBe(true)
    // 但不再是 preset 候选：无未启用的 claude 行被补回
    expect(configs.filter(c => c.path.includes('.claude'))).toHaveLength(1)
  })
})
});
});

// ======================================================================
// ← test/skill-scanner.test.ts
// ======================================================================

describe('npm-skill-bundle', () => {
describe('skill-scanner', () => {
describe('parseSkillMd argumentHint extraction', () => {
  it('extracts argument-hint from frontmatter', () => {
  const content = [
    '---',
    'name: test-skill',
    'argument-hint: "[filename]"',
    '---',
    'This is a test skill.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.argumentHint).toBe('[filename]')
  })

  it('returns undefined argumentHint when field is absent', () => {
  const content = [
    '---',
    'name: test-skill',
    '---',
    'This is a test skill.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.argumentHint).toBeUndefined()
  })

  it('returns undefined when argument-hint has empty value (regex requires 1+ chars)', () => {
  const content = [
    '---',
    'argument-hint:',
    '---',
    'This is a test skill.',
  ].join('\n')

  const result = parseSkillMd(content)
  // The regex (.+?) requires at least one char, so bare key produces undefined
  expect(result.argumentHint).toBeUndefined()
  })

  it('extracts argument-hint from middle of frontmatter', () => {
  const content = [
    '---',
    'name: my-skill',
    'description: "A skill that does things"',
    'argument-hint: "<file-path>"',
    'triggers:',
    '  - "do things"',
    '---',
    'Body text.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.argumentHint).toBe('<file-path>')
  })

  it('returns undefined argumentHint for content without frontmatter', () => {
  const content = 'Just a plain markdown file with no frontmatter at all.'

  const result = parseSkillMd(content)
  expect(result.argumentHint).toBeUndefined()
  })

  it('extracts argument-hint with quoted value', () => {
  const content = [
    '---',
    'argument-hint: "[query string]"',
    '---',
    'Skill body.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.argumentHint).toBe('[query string]')
  })

  it('extracts argument-hint at first line of frontmatter', () => {
  const content = [
    '---',
    'argument-hint: "<target>"',
    'name: top-hint-skill',
    '---',
    'Body.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.argumentHint).toBe('<target>')
  })
})
describe('parseSkillMd description and triggers', () => {
  it('extracts body description from first non-heading non-empty line after frontmatter', () => {
  const content = [
    '---',
    'name: demo',
    '---',
    '',
    '# Skill Title',
    '',
    'This is the actual description.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.description).toBe('This is the actual description.')
  })

  it('extracts triggers from frontmatter description with quoted trigger words', () => {
  // Use Unicode left/right double quotes which the trigger regex matches
  const content =
    '---\n' +
    'description: Use when user says \u201Canalyze code\u201D or \u201Crun analysis\u201D\n' +
    '---\n' +
    'Body.'

  const result = parseSkillMd(content)
  expect(result.triggers).toContain('analyze code')
  expect(result.triggers).toContain('run analysis')
  })

  it('returns empty triggers when no quoted phrases in description', () => {
  const content = [
    '---',
    'description: A simple skill without trigger patterns.',
    '---',
    'Body.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.triggers).toEqual([])
  })

  it('prefers frontmatter description for triggers; body description value still wins for description field', () => {
  // description 字段永远取正文（frontmatter 的 fmDesc 只影响 triggers 来源）
  const content = [
    '---',
    'name: demo',
    'description: Use \u201Calpha mode\u201D for speed',
    '---',
    '"beta mode" body line.',
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.description).toBe('"beta mode" body line.')
  // triggers 只从 frontmatter description 提取，正文的引号词不进
  expect(result.triggers).toEqual(['alpha mode'])
  })

  it('truncates body description to 200 characters', () => {
  const longLine = 'x'.repeat(300)
  const content = [
    '---',
    'name: long',
    '---',
    longLine,
  ].join('\n')

  const result = parseSkillMd(content)
  expect(result.description).toHaveLength(200)
  expect(result.description).toBe('x'.repeat(200))
  })
})
});
});
