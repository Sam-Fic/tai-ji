import { describe, it, expect } from 'vitest'
import {
  BUILTIN_TOOLS,
  BUILTIN_PRESET_IDS,
  DEFAULT_PRESETS,
  PI_THINKING_LEVELS,
  isPiLaunchPreset,
  type PiLaunchPreset,
  type PresetPromptConfig,
  type PresetExportPayload,
  type ToolMode,
  type ExtensionMode,
  type ThinkingLevel,
} from '../pi-preset'
import {
  PI_PLATFORM_MATRIX,
  extractPiDist,
  piBinaryName,
  piPackageName,
  type PiAssetAnchor,
} from '../pi-distribution'

describe('pi-preset 常量', () => {
  it('BUILTIN_TOOLS 含 pi 的 7 个内置工具', () => {
    expect(BUILTIN_TOOLS.length).toBe(7)
    expect([...BUILTIN_TOOLS]).toEqual(['read', 'write', 'bash', 'edit', 'grep', 'find', 'ls'])
  })

  it('BUILTIN_PRESET_IDS 映射正确', () => {
    expect(BUILTIN_PRESET_IDS.FULL).toBe('builtin:full')
    expect(BUILTIN_PRESET_IDS.ORCHESTRATOR).toBe('builtin:orchestrator')
    expect(BUILTIN_PRESET_IDS.READONLY).toBe('builtin:readonly')
    expect(BUILTIN_PRESET_IDS.SESSION_DISPATCH).toBe('builtin:session-dispatch')
  })
})

describe('DEFAULT_PRESETS', () => {
  it('含 4 个内置预设', () => {
    expect(DEFAULT_PRESETS.length).toBe(4)
  })

  it('所有预设 builtin=true 且 order 不重复', () => {
    expect(DEFAULT_PRESETS.every(p => p.builtin === true)).toBe(true)
    const orders = DEFAULT_PRESETS.map(p => p.order)
    expect(new Set(orders).size).toBe(orders.length)
  })

  it('FULL 预设 toolMode=all/extensionMode=all', () => {
    const full = DEFAULT_PRESETS.find(p => p.id === 'builtin:full')!
    expect(full.toolMode).toBe('all')
    expect(full.extensionMode).toBe('all')
  })

  it('ORCHESTRATOR 预设 denylist 排除 read/write/bash/edit', () => {
    const orch = DEFAULT_PRESETS.find(p => p.id === 'builtin:orchestrator')!
    expect(orch.toolMode).toBe('denylist')
    expect(orch.deniedTools).toEqual(['read', 'write', 'bash', 'edit'])
  })

  it('READONLY 预设 allowlist 只读工具', () => {
    const ro = DEFAULT_PRESETS.find(p => p.id === 'builtin:readonly')!
    expect(ro.toolMode).toBe('allowlist')
    expect(ro.allowedTools).toEqual(['read', 'grep', 'find', 'ls'])
  })

  // ── 内置「调度模式」（模式提示词面首次内置条目）──

  it('SESSION_DISPATCH 预设存在且形状正确（order=3 / allowlist 15 项含 session-manager 九件套 / denylist subagent-workflow）', () => {
    const dispatch = DEFAULT_PRESETS.find(p => p.id === 'builtin:session-dispatch')!
    expect(dispatch).toBeDefined()
    expect(dispatch.id).toBe(BUILTIN_PRESET_IDS.SESSION_DISPATCH)
    expect(dispatch.name).toBe('调度模式')
    expect(dispatch.description).toBe('主 Agent 只做拆解与派发，执行由独立会话完成')
    expect(dispatch.builtin).toBe(true)
    // order 必须是 3：mergePresets 按 (order, id) 复合键排序，同序会退化为 id 字符串比较
    expect(dispatch.order).toBe(3)
    expect(dispatch.toolMode).toBe('allowlist')
    // session-manager 九件套全部列入（含 archive_session / delete_session / set_session_model，
    // ADR-0136 补记裁决）——白名单缺项 = 调度模式下该工具不可达（allowlist 下无 tool_search 检索通道）
    expect(dispatch.allowedTools).toHaveLength(15)
    expect(dispatch.allowedTools).toEqual([
      'read', 'grep', 'find', 'ls',
      'create_managed_session', 'send_to_session', 'read_session_history',
      'list_sessions', 'get_session_status', 'abort_session',
      'archive_session', 'delete_session', 'set_session_model',
      'ask_user', 'todo',
    ])
    expect(dispatch.extensionMode).toBe('denylist')
    expect(dispatch.deniedExtensions).toContain('@zhushanwen/pi-subagent-workflow')
  })

  it('SESSION_DISPATCH 预置 append 提示词（enabled=true 且文案非空）', () => {
    const dispatch = DEFAULT_PRESETS.find(p => p.id === BUILTIN_PRESET_IDS.SESSION_DISPATCH)!
    expect(dispatch.prompt).toBeDefined()
    expect(dispatch.prompt!.append).toBeDefined()
    expect(dispatch.prompt!.append!.enabled).toBe(true)
    expect(typeof dispatch.prompt!.append!.prompt).toBe('string')
    expect(dispatch.prompt!.append!.prompt.length).toBeGreaterThan(0)
    // 预置文案含调度者语义关键词（防误删成空壳）
    expect(dispatch.prompt!.append!.prompt).toContain('调度')
    expect(dispatch.prompt!.append!.prompt).toContain('create_managed_session')
    // replace 段不预置（仅 append）
    expect(dispatch.prompt!.replace).toBeUndefined()
  })

  it('DEFAULT_PRESETS 按 order 排序后的显示序 = 全工具 → Orchestrator → 只读 → 调度', () => {
    const sorted = [...DEFAULT_PRESETS].sort((a, b) =>
      a.order !== b.order ? a.order - b.order : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    )
    expect(sorted.map(p => p.id)).toEqual([
      'builtin:full',
      'builtin:orchestrator',
      'builtin:readonly',
      'builtin:session-dispatch',
    ])
  })

  it('只有 SESSION_DISPATCH 预置 prompt，其余内置条目不设置 prompt', () => {
    const withPrompt = DEFAULT_PRESETS.filter(p => p.prompt !== undefined)
    expect(withPrompt.map(p => p.id)).toEqual([BUILTIN_PRESET_IDS.SESSION_DISPATCH])
  })

  // 测试增强 #1：toolMode 合规性——allowlist 须有非空 allowedTools，denylist 须有非空 deniedTools。
  // 'all'/'none' 模式不强制工具列表（'all' 用默认，'none' 禁全部）。
  it('toolMode=allowlist 时 allowedTools 存在且非空', () => {
    for (const p of DEFAULT_PRESETS) {
      if (p.toolMode === 'allowlist') {
        expect(Array.isArray(p.allowedTools)).toBe(true)
        expect(p.allowedTools!.length).toBeGreaterThan(0)
      }
    }
  })

  it('toolMode=denylist 时 deniedTools 存在且非空', () => {
    for (const p of DEFAULT_PRESETS) {
      if (p.toolMode === 'denylist') {
        expect(Array.isArray(p.deniedTools)).toBe(true)
        expect(p.deniedTools!.length).toBeGreaterThan(0)
      }
    }
  })

  // 测试增强 #2：extensionMode 合规性（与 toolMode 同约束）。
  // 当前内置预设 extensionMode 全是 'all'，此处断言约束在若有 allowlist/denylist 时成立。
  it('extensionMode=allowlist 时 allowedExtensions 存在且非空；denylist 同理', () => {
    for (const p of DEFAULT_PRESETS) {
      if (p.extensionMode === 'allowlist') {
        expect(Array.isArray(p.allowedExtensions)).toBe(true)
        expect(p.allowedExtensions!.length).toBeGreaterThan(0)
      }
      if (p.extensionMode === 'denylist') {
        expect(Array.isArray(p.deniedExtensions)).toBe(true)
        expect(p.deniedExtensions!.length).toBeGreaterThan(0)
      }
    }
  })

  // 测试增强 #3：BUILTIN_PRESET_IDS 的值与 DEFAULT_PRESETS[].id 完全对应。
  it('BUILTIN_PRESET_IDS 的值与 DEFAULT_PRESETS[].id 完全对应', () => {
    const presetIds = new Set(DEFAULT_PRESETS.map(p => p.id))
    const builtinIdValues = Object.values(BUILTIN_PRESET_IDS)
    // 每个 BUILTIN_PRESET_IDS 值都能在 DEFAULT_PRESETS 找到对应
    for (const id of builtinIdValues) {
      expect(presetIds.has(id)).toBe(true)
    }
    // 数量一致（DEFAULT_PRESETS 全是内置预设，故 id 集合 == BUILTIN_PRESET_IDS 值集合）
    expect(DEFAULT_PRESETS.length).toBe(builtinIdValues.length)
  })
})

describe('ThinkingLevel（W2 值域 SSOT：PI_THINKING_LEVELS 全集派生）', () => {
  // 测试增强 #4（W2 更新 7 值）：ThinkingLevel 联合全集覆盖，max 必须在列
  //（A-03：曾缺 'max' 致 composer 最高档被 runtime 白名单静默丢弃）。
  it('覆盖 7 个合法思考级别（含 max）', () => {
    const levels: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    expect(levels.length).toBe(7)
    expect(new Set(levels).size).toBe(7)
    // 每个值都是非空字符串（防御性）
    for (const lvl of levels) {
      expect(typeof lvl).toBe('string')
      expect(lvl.length).toBeGreaterThan(0)
    }
  })

  it('PI_THINKING_LEVELS 常量 = pi 0.84.1 dist/cli/args.js:6 全集（顺序一致）', () => {
    // 锚点：node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js:6
    // VALID_THINKING_LEVELS = ["off","minimal","low","medium","high","xhigh","max"]
    expect([...PI_THINKING_LEVELS]).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('ThinkingLevel 类型编译期从常量派生（max 可赋值，回退防漂移用例）', () => {
    // 若 ThinkingLevel 退化回手写 6 值联合，此赋值编译报错（vitest 不做类型检查，
    // 但 packages/shared 的 `pnpm typecheck` 覆盖本文件）。
    const maxLevel: ThinkingLevel = 'max'
    expect(PI_THINKING_LEVELS).toContain(maxLevel)
  })
})

describe('isPiLaunchPreset', () => {
  // 测试增强 #5：类型检查合法性 + 否定断言。
  it('合法 PiLaunchPreset 对象返回 true', () => {
    expect(isPiLaunchPreset({
      id: 'test',
      name: 'test',
      builtin: false,
      order: 0,
      toolMode: 'all',
      extensionMode: 'all',
    })).toBe(true)
    // 含可选字段也合法
    expect(isPiLaunchPreset({
      id: 'builtin:full',
      name: '全工具',
      builtin: true,
      order: 0,
      toolMode: 'allowlist',
      allowedTools: ['read'],
      extensionMode: 'denylist',
      deniedExtensions: ['foo'],
      modelOverride: 'anthropic/claude-sonnet-4',
      thinkingLevel: 'high',
    })).toBe(true)
    // DEFAULT_PRESETS 每个元素都通过检查
    for (const p of DEFAULT_PRESETS) {
      expect(isPiLaunchPreset(p)).toBe(true)
    }
  })

  it('缺少必填字段返回 false', () => {
    // 缺 id
    expect(isPiLaunchPreset({ name: 'x', builtin: false, order: 0, toolMode: 'all', extensionMode: 'all' })).toBe(false)
    // 缺 name
    expect(isPiLaunchPreset({ id: 'x', builtin: false, order: 0, toolMode: 'all', extensionMode: 'all' })).toBe(false)
    // 缺 builtin
    expect(isPiLaunchPreset({ id: 'x', name: 'x', order: 0, toolMode: 'all', extensionMode: 'all' })).toBe(false)
    // 缺 order
    expect(isPiLaunchPreset({ id: 'x', name: 'x', builtin: false, toolMode: 'all', extensionMode: 'all' })).toBe(false)
    // 缺 toolMode
    expect(isPiLaunchPreset({ id: 'x', name: 'x', builtin: false, order: 0, extensionMode: 'all' })).toBe(false)
    // 缺 extensionMode
    expect(isPiLaunchPreset({ id: 'x', name: 'x', builtin: false, order: 0, toolMode: 'all' })).toBe(false)
  })

  it('字段类型错误返回 false', () => {
    // id 非 string
    expect(isPiLaunchPreset({ id: 123, name: 'x', builtin: false, order: 0, toolMode: 'all', extensionMode: 'all' })).toBe(false)
    // builtin 非 boolean
    expect(isPiLaunchPreset({ id: 'x', name: 'x', builtin: 'yes', order: 0, toolMode: 'all', extensionMode: 'all' })).toBe(false)
    // order 非 number
    expect(isPiLaunchPreset({ id: 'x', name: 'x', builtin: false, order: '0', toolMode: 'all', extensionMode: 'all' })).toBe(false)
    // toolMode 非法字面量
    expect(isPiLaunchPreset({ id: 'x', name: 'x', builtin: false, order: 0, toolMode: 'invalid', extensionMode: 'all' })).toBe(false)
    // extensionMode 非法字面量
    expect(isPiLaunchPreset({ id: 'x', name: 'x', builtin: false, order: 0, toolMode: 'all', extensionMode: 'invalid' })).toBe(false)
  })

  it('非对象输入返回 false', () => {
    expect(isPiLaunchPreset(null)).toBe(false)
    expect(isPiLaunchPreset(undefined)).toBe(false)
    expect(isPiLaunchPreset('string')).toBe(false)
    expect(isPiLaunchPreset(42)).toBe(false)
    expect(isPiLaunchPreset([])).toBe(false)
  })
})

// ── 编译时类型检查（TC-W1-1/2/3 + PresetExportPayload）──

// 编译时类型检查（TC-W1-1）：可选字段可省略
const _minimalPreset: PiLaunchPreset = {
  id: 'test',
  name: 'test',
  builtin: false,
  order: 0,
  toolMode: 'all',
  extensionMode: 'all',
}
// 编译时类型检查（TC-W1-2/3）：联合类型字面量约束
const _tm: ToolMode = 'all'
const _em: ExtensionMode = 'denylist'
const _tl: ThinkingLevel = 'high'

// 测试增强 #6：PresetExportPayload 编译时形状检查（导出格式只含 3 字段）。
const _exportPayload: PresetExportPayload = {
  presets: [_minimalPreset],
  defaultPresetId: 'builtin:full',
  version: 1,
}
// 编译时类型检查：PresetPromptConfig 两段可选（与全局 SystemPromptConfig 同形）
const _promptEmpty: PresetPromptConfig = {}
const _promptAppendOnly: PresetPromptConfig = { append: { enabled: true, prompt: 'x' } }
const _presetWithPrompt: PiLaunchPreset = { ..._minimalPreset, prompt: _promptAppendOnly }
void _promptEmpty
void _presetWithPrompt
// version 是 number（非字面量 1，因导出 payload 不锁死字面量，便于未来迁移）
const _versionOnly: PresetExportPayload = { presets: [], version: 2 }
// 不应包含 usage 字段（编译时无法直接断言 absence，但赋值会报错——
// 以下一行若取消注释应编译失败，留作人工校验）：
//   const _bad: PresetExportPayload = { presets: [], version: 1, usage: {} }
void _exportPayload
void _versionOnly


// ─── pi-distribution：pi 平台分发矩阵 / 平台包与二进制命名 / registry 元数据锚解析 ───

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
