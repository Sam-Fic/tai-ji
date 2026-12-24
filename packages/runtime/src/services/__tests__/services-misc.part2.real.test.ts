/** @real-impl src/services/project/project-store.ts, src/services/scanners/agent-scanner.ts */
/**
 * services-misc 合并目标 part 2（gated / real 分片）。
 *
 * 合并来源：
 * - src/__tests__/wiring-bundle.test.ts 的 project-store 节（ProjectStore）
 * - test/domains-bundle.test.ts 的 agent-scanner 节（scanAgents）
 * 保留各节最外层 describe 名（project-store / agent-scanner，cw 验收标记 reporter 依赖）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project } from '@taiji/shared';
import { ProjectStore } from '../project/project-store.js';
import { scanAgents } from '../scanners/agent-scanner.js';

// ======================================================================
// ← src/__tests__/project-store.test.ts
// ======================================================================

describe('wiring-bundle', () => {
describe('project-store', () => {
describe('ProjectStore', () => {
  let dir: string
  let store: ProjectStore
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'projects-'))
    store = new ProjectStore(dir)
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** projects.json 磁盘形态（与 persistToFile 写入结构对齐；revision 由 store 维护）。 */
  interface RawFileState { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
    projects: Project[]
    activeProjectId: string
    revision?: number
  }

  it('命令 → load 往返：projects + activeProjectId 都持久化', async () => {
    await store.createProject('Alpha', 0)
    await store.createProject('Beta', 1)
    store.flushAll()

    const reloaded = new ProjectStore(dir)
    const loaded = reloaded.load()
    // ensureInvariants 补插默认项（name 空）在头部；锚定 = 最后创建项
    expect(loaded.projects.map((p) => p.name)).toEqual(['', 'Alpha', 'Beta'])
    expect(loaded.activeProjectId).toBe(loaded.projects.find((p) => p.name === 'Beta')?.id)
  })

  it('文件内容为 ProjectStoreState 结构（{ projects, activeProjectId }）', async () => {
    await store.createProject('Alpha', 0)
    store.flushAll()

    const raw = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf-8')) as RawFileState
    expect(Array.isArray(raw.projects)).toBe(true)
    expect(raw.projects.map((p) => p.name)).toEqual(['', 'Alpha'])
    expect(raw.activeProjectId).toBe(raw.projects.find((p) => p.name === 'Alpha')?.id)
  })

  it('删除的 project 从文件消失（命令路径 cache 清空重建语义）', async () => {
    await store.createProject('A', 0)
    const b = await store.createProject('B', 1)
    store.flushAll()
    await store.removeProject(b.state.projects.find((p) => p.name === 'B')!.id, 2)
    store.flushAll()

    const raw = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf-8')) as RawFileState
    expect(raw.projects.map((p) => p.name)).toEqual(['', 'A'])
  })

  it('首启无文件 → 归一化兜底默认项（不抛）', () => {
    const loaded = store.load()
    expect(loaded.projects.map((p) => p.id)).toEqual(['proj-default'])
    expect(loaded.activeProjectId).toBe('proj-default')
    expect(store.getRevision()).toBe(0)
  })

  it('文件损坏 → 隔离后空态兜底默认项，不抛（INV-1）', () => {
    writeFileSync(join(dir, 'projects.json'), '{broken json', 'utf-8')
    const loaded = store.load()
    expect(loaded.projects.map((p) => p.id)).toEqual(['proj-default'])
  })

  it('非法结构（非 ProjectStoreState）→ 空态兜底默认项，不抛', () => {
    writeFileSync(join(dir, 'projects.json'), JSON.stringify([{ id: 'a' }]), 'utf-8')
    const loaded = store.load()
    expect(loaded.projects.map((p) => p.id)).toEqual(['proj-default'])
  })

  it('load 触发 WriteBackCache 懒加载（命令落盘后新实例能读到已落盘数据）', async () => {
    await store.createProject('One', 0)
    store.flushAll()
    const s2 = new ProjectStore(dir)
    const loaded = s2.load()
    expect(loaded.projects.some((p) => p.name === 'One')).toBe(true)
  })

  it('existsSync 确认文件确实落盘', async () => {
    await store.createProject('One', 0)
    store.flushAll()
    expect(existsSync(join(dir, 'projects.json'))).toBe(true)
  })
})
});
});

// ======================================================================
// ← test/agent-scanner.test.ts
// ======================================================================

describe('message-bus-bundle', () => {
describe('agent-scanner', () => {
let root: string

function writeAgent(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), content, 'utf-8')
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-scan-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('scanAgents', () => {
  it('候选优先级：agent.md 胜过同名 .md 与 SKILL.md', () => {
    const dir = join(root, 'myagent')
    writeAgent(dir, 'agent.md', '---\ndescription: from agent.md\n---\nbody')
    writeAgent(dir, 'myagent.md', '---\ndescription: from dir-name\n---\nbody')
    writeAgent(dir, 'SKILL.md', '---\ndescription: from skill\n---\nbody')

    const [agent] = scanAgents([root], new Set())
    expect(agent.description).toBe('from agent.md')
    expect(agent.sourcePath).toBe(join(dir, 'agent.md'))
  })

  it('无 agent.md 时回退目录名.md', () => {
    const dir = join(root, 'second')
    writeAgent(dir, 'second.md', '---\ndescription: dir-name fallback\n---\nbody')

    const [agent] = scanAgents([root], new Set())
    expect(agent.description).toBe('dir-name fallback')
    expect(agent.sourcePath).toBe(join(dir, 'second.md'))
  })

  it('无 agent.md / 目录名.md 时回退 SKILL.md', () => {
    const dir = join(root, 'third')
    writeAgent(dir, 'SKILL.md', '---\ndescription: skill fallback\n---\nbody')

    const [agent] = scanAgents([root], new Set())
    expect(agent.description).toBe('skill fallback')
  })

  it('无任何候选文件时跳过该目录', () => {
    mkdirSync(join(root, 'empty'), { recursive: true })
    writeFileSync(join(root, 'empty', 'readme.txt'), 'not an agent')

    expect(scanAgents([root], new Set())).toEqual([])
  })

  it('description 无 frontmatter 时正文 fallback（首非标题非空行）', () => {
    const dir = join(root, 'bodyagent')
    writeAgent(dir, 'agent.md', ['# Title', '', 'first body line', 'second'].join('\n'))

    const [agent] = scanAgents([root], new Set())
    expect(agent.description).toBe('first body line')
  })

  it('description 多行 >- 折叠块', () => {
    const dir = join(root, 'multi')
    writeAgent(dir, 'agent.md', ['---', 'description: >-', '  第一行', '  第二行', '---', 'body'].join('\n'))

    const [agent] = scanAgents([root], new Set())
    expect(agent.description).toBe('第一行 第二行')
  })

  it('tools 逗号分割并 trim', () => {
    const dir = join(root, 'toolsagent')
    writeAgent(dir, 'agent.md', ['---', 'description: d', 'tools: read , write, exec', '---', 'body'].join('\n'))

    const [agent] = scanAgents([root], new Set())
    expect(agent.tools).toEqual(['read', 'write', 'exec'])
  })

  it('alreadyImported：id 命中 existingAgentIds 时为 true', () => {
    const dir = join(root, 'imp')
    writeAgent(dir, 'agent.md', '---\ndescription: d\n---\nbody')

    // sourceType 对 tmpdir 推断为 'custom'，id = `custom-imp`
    const [imported] = scanAgents([root], new Set(['custom-imp']))
    expect(imported.alreadyImported).toBe(true)

    const [fresh] = scanAgents([root], new Set())
    expect(fresh.alreadyImported).toBe(false)
  })

  it('description 截断到 200 字', () => {
    const dir = join(root, 'long')
    const longDesc = '啊'.repeat(250)
    writeAgent(dir, 'agent.md', `---\ndescription: ${longDesc}\n---\nbody`)

    const [agent] = scanAgents([root], new Set())
    expect(agent.description.length).toBe(200)
  })

  it('icon 取目录名首字母大写', () => {
    const dir = join(root, 'lowercase')
    writeAgent(dir, 'agent.md', '---\ndescription: d\n---\nbody')

    const [agent] = scanAgents([root], new Set())
    expect(agent.icon).toBe('L')
  })

  it('多 agent 目录全部收集', () => {
    writeAgent(join(root, 'a1'), 'agent.md', '---\ndescription: a1d\n---\nbody')
    writeAgent(join(root, 'a2'), 'agent.md', '---\ndescription: a2d\n---\nbody')

    const agents = scanAgents([root], new Set())
    expect(agents).toHaveLength(2)
    expect(agents.map((a) => a.name).sort()).toEqual(['a1', 'a2'])
  })
})
});
});
