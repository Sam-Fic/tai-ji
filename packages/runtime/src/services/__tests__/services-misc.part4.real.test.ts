/** @real-impl src/infra/pi/discovery-store.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts */
import { readDiscovery, setDiscoveryPath } from '../../infra/pi/discovery-store.js';
import { getSkillPaths, migrateSettingsSkillsToDiscovery, setSkillPaths } from '../../infra/pi/pi-provider-store.js';
import { readSettings, setSettingsPath } from '../../infra/pi/pi-settings-store.js';
import { mkdirSync, mkdtemp, readFileSync, rm, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const mkdtempP_m2 = promisify(mkdtemp)


const rmP_m2 = promisify(rm)


let tmpDir_m2: string


let piAgentDir: string


/** 在 tmpDir_m2 下创建一个 skill 容器（含若干带 SKILL.md 的子目录）。 */
function createSkillContainer(parentDir: string, skillNames: string[]): string {
  mkdirSync(parentDir, { recursive: true })
  for (const name of skillNames) {
    const skillDir = join(parentDir, name)
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), `---\ndescription: ${name}\n---\n# ${name}`, 'utf-8')
  }
  return parentDir
}

describe('npm-skill-bundle', () => {
describe('migrate-skills-discovery', () => {
beforeEach(async () => {
  tmpDir_m2 = await mkdtempP_m2(join(tmpdir(), 'migrate-skill-test-'))
  piAgentDir = join(tmpDir_m2, 'agent')
  mkdirSync(piAgentDir, { recursive: true })
  setSettingsPath(join(piAgentDir, 'settings.json'))
  setDiscoveryPath(join(piAgentDir, 'discovery.json'))
})
afterEach(async () => {
  await rmP_m2(tmpDir_m2, { recursive: true, force: true })
})
describe('migrateSettingsSkillsToDiscovery', () => {
  it('旧单 skill 路径 → 归并为容器目录（44 条 → 2 容器）', () => {
    // 模拟真实环境：2 个容器，共 44 条单 skill 路径
    const piContainer = createSkillContainer(join(tmpDir_m2, '.pi', 'agent', 'skills'), ['anysearch', 'code-review', 'zcommit'])
    const agentsContainer = createSkillContainer(join(tmpDir_m2, '.agents', 'skills'), ['handoff', 'rethink'])

    // 旧 settings.json.skills 存的是「单 skill 目录」粒度（粒度错误）
    const legacySingleSkillPaths = [
      join(piContainer, 'anysearch'),
      join(piContainer, 'code-review'),
      join(piContainer, 'zcommit'),
      join(agentsContainer, 'handoff'),
      join(agentsContainer, 'rethink'),
    ]
    writeFileSync(join(piAgentDir, 'settings.json'), JSON.stringify({ skills: legacySingleSkillPaths }), 'utf-8')

    migrateSettingsSkillsToDiscovery()

    // 迁移后 discovery 应是 2 个容器目录（去重父目录），不是 5 条单 skill 路径
    const dirs = getSkillPaths()
    expect(dirs).toHaveLength(2)
    expect(dirs).toContain(piContainer)
    expect(dirs).toContain(agentsContainer)
    // settings.json.skills 应同步映射为容器粒度
    expect(readSettings().skills).toEqual(dirs)
  })

  it('discovery 已有有效容器 → no-op（幂等）', () => {
    const container = createSkillContainer(join(tmpDir_m2, '.pi', 'agent', 'skills'), ['anysearch'])
    setSkillPaths([{ path: container, enabled: true, scope: 'global' }]) // discovery 已有有效容器
    const dirsBefore = getSkillPaths()

    // 即使 settings.json 有旧数据，也不应覆盖 discovery
    writeFileSync(join(piAgentDir, 'settings.json'), JSON.stringify({ skills: [join(container, 'other')] }), 'utf-8')
    migrateSettingsSkillsToDiscovery()

    expect(getSkillPaths()).toEqual(dirsBefore)
  })

  it('discovery 只有脏数据（非容器）→ 仍执行迁移覆盖', () => {
    // discovery 存了脏数据（/path/a 不存在，非容器）
    setDiscoveryPath(join(piAgentDir, 'discovery.json'))
    const container = createSkillContainer(join(tmpDir_m2, '.agents', 'skills'), ['handoff'])
    writeFileSync(join(piAgentDir, 'settings.json'), JSON.stringify({ skills: [join(container, 'handoff')] }), 'utf-8')

    // 先注入脏数据
    const dirtyDiscovery = { version: 1, skillDirs: ['/path/a', '/path/b'], agentDirs: [] }
    writeFileSync(join(piAgentDir, 'discovery.json'), JSON.stringify(dirtyDiscovery), 'utf-8')

    migrateSettingsSkillsToDiscovery()

    // 脏数据被有效容器覆盖
    expect(getSkillPaths()).toEqual([container])
  })

  it('settings.json.skills 为空 → no-op', () => {
    writeFileSync(join(piAgentDir, 'settings.json'), JSON.stringify({ skills: [] }), 'utf-8')
    migrateSettingsSkillsToDiscovery()
    // no-op 语义不变：迁移不写 discovery.json；文件缺失时读端回落 DEFAULT_DISCOVERY_CONFIG
    // （feat: discovery scan dirs default-enabled），skill preset 默认勾选 → 非空。
    expect(getSkillPaths()).toEqual(['.agents/skills', '~/.agents/skills'])
  })

  it('旧路径父目录不是容器（无 SKILL.md 子目录）→ 过滤掉', () => {
    // 父目录存在但不含任何 SKILL.md 子目录 → 不是有效容器，应过滤
    const notContainer = join(tmpDir_m2, 'not-a-container')
    mkdirSync(notContainer, { recursive: true })
    writeFileSync(join(notContainer, 'random.txt'), 'hello', 'utf-8')
    writeFileSync(join(piAgentDir, 'settings.json'), JSON.stringify({ skills: [join(notContainer, 'random')] }), 'utf-8')

    migrateSettingsSkillsToDiscovery()

    // 非容器被正确过滤（未写入 discovery）；迁移无有效产物提前 return 不写盘，
    // 读端回落 DEFAULT_DISCOVERY_CONFIG 默认勾选（feat: default-enabled）→ 非空。
    expect(getSkillPaths()).toEqual(['.agents/skills', '~/.agents/skills'])
  })

  it('迁移后 discovery 为 v2 结构（容器进 globalPaths）', () => {
    const container = createSkillContainer(join(tmpDir_m2, '.pi', 'agent', 'skills'), ['s1'])
    writeFileSync(join(piAgentDir, 'settings.json'), JSON.stringify({ skills: [join(container, 's1')] }), 'utf-8')

    migrateSettingsSkillsToDiscovery()

    const d = readDiscovery()
    expect(d.version).toBe(2)
    // 迁移写入 writeDiscovery({ ...readDiscovery(), skill: scoped }) 只覆盖 skill 段；
    // agent/extension 段保留读端回落值（文件缺失 → DEFAULT_DISCOVERY_CONFIG 默认勾选，
    // feat: default-enabled）——守护「迁移不丢其他 kind 段」。
    expect(d.skill.globalPaths).toEqual([container])
    expect(d.skill.projectPaths).toEqual([])
    expect(d.agent.projectPaths).toEqual(['.agents/agents'])
    expect(d.agent.globalPaths).toEqual(['~/.pi/agent/agents', '~/.agents/agents'])
    expect(d.extension.projectPaths).toEqual(['.pi/extensions', '.taiji/extensions'])
    expect(d.extension.globalPaths).toEqual(['~/.pi/agent/extensions'])
  })
})
})
})

// ── T2.6: service 源码不含 setTimeout/setInterval ─────────────────
// 这是 grep 检查测试，运行时读源码验证

const SERVICE_SOURCE = readFileSync(
  new URL('../workspace/workspace-service.ts', import.meta.url),
  'utf-8',
)

describe('workspace-network-bundle', () => {
describe('workspace-service', () => {
describe('WorkspaceService — grep guards', () => {
  it('T2.6: service source contains no setTimeout or setInterval (AC-2.4)', () => {
    // 排除注释行后再检查
    const codeLines = SERVICE_SOURCE
      .split('\n')
      .filter(line => !line.trimStart().startsWith('//'))
      .filter(line => !line.trimStart().startsWith('*'))
      .join('\n')

    expect(codeLines).not.toMatch(/\bsetTimeout\b/)
    expect(codeLines).not.toMatch(/\bsetInterval\b/)
  })

  it('T2.7: service source does not import session modules (AC-2.5)', () => {
    expect(SERVICE_SOURCE).not.toMatch(/from\s+['"].*session.*['"]/)
    expect(SERVICE_SOURCE).not.toMatch(/import.*session/i)
  })
})
})
})
