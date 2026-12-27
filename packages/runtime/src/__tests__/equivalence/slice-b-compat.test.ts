// trellis-case:case-b-compat-01
// Slice B 跨节点兼容对拍（W0/W1/W2）：子键 codec + 别名 + 禁用判定 + 快照读写全链等价；
// 42 工具（20 direct + 22 deferred）name→exposure 基线快照；槽键 / customType / 命令字面量快照；
// R4 语义锁定（readResultWindow 无 user → 起点 0，与旧 extractFinalAssistantText 逐字节一致）。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import {
  EXTENSION_ALIASES,
  extensionFeaturesOf,
  formatExtensionFeatureKey,
  migrateDisabledKeys,
  normalizeDisabledKey,
  parseExtensionFeatureKey,
  type ExtensionFeatureDeclaration,
} from '@taiji/shared'
import {
  parseExtensionFeaturesFile,
  type ExtensionFeaturesSnapshot,
} from '@zhushanwen/extension-protocol/extension-features'
import { _resetExtensionFeaturesCacheForTest, isFeatureEnabled } from '@zhushanwen/pi-ext-kit/config'
import { foldTranscript, readResultWindow, type TranscriptEntryLike } from '@zhushanwen/session-core'

import { buildExtensionFeaturesSnapshot } from '../../infra/pi/extension-features-file.js'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../..')

// ── 1. 子键 codec + 别名 + 禁用判定 + 快照读写全链（纯函数链）────────────────

describe('子开关全链等价（codec → alias → derive → snapshot → parse → reader）', () => {
  const GOAL = '@zhushanwen/pi-goal'
  const declarations: ExtensionFeatureDeclaration[] = [
    { id: 'plan', label: 'Plan', default: true },
    { id: 'todo', label: 'Todo', default: false },
  ]

  it('format ↔ parse 往返 + 非法输入 null', () => {
    const key = formatExtensionFeatureKey(GOAL, 'plan')
    expect(parseExtensionFeatureKey(key)).toEqual({ source: 'npm', pkg: GOAL, feature: 'plan' })
    expect(parseExtensionFeatureKey(`npm:${GOAL}`)).toEqual({ source: 'npm', pkg: GOAL })
    expect(parseExtensionFeatureKey('discovery:x')).toEqual({ source: 'discovery', pkg: 'x' })
    expect(parseExtensionFeatureKey('nope')).toBeNull()
  })

  it('别名归一（在场 gating）→ 禁用派生 → 快照 → parse → reader 语义一致', () => {
    expect(Object.keys(EXTENSION_ALIASES)).toHaveLength(19)
    const present = new Set([GOAL])
    // 旧键 npm:@zhushanwen/pi-plan → npm:@zhushanwen/pi-goal#plan
    const normalized = normalizeDisabledKey('npm:@zhushanwen/pi-plan', present)
    expect(normalized).toBe('npm:@zhushanwen/pi-goal#plan')
    const migrated = migrateDisabledKeys(['npm:@zhushanwen/pi-plan', 'npm:@zhushanwen/pi-plan'], present)
    expect(migrated).toEqual({ next: ['npm:@zhushanwen/pi-goal#plan'], changed: true })

    const disabled = new Set([normalized])
    const infos = extensionFeaturesOf(GOAL, declarations, disabled)
    expect(infos).toEqual([
      { id: 'plan', label: 'Plan', enabled: false },
      { id: 'todo', label: 'Todo', enabled: false },
    ])
    // 别名 target 不在场 → 恒等
    expect(normalizeDisabledKey('npm:@zhushanwen/pi-plan', new Set())).toBe('npm:@zhushanwen/pi-plan')

    const snapshot = buildExtensionFeaturesSnapshot([{ pkg: GOAL, features: declarations }], disabled)
    expect(snapshot).toEqual({ [GOAL]: { plan: false, todo: false } })
    const parsed = parseExtensionFeaturesFile(JSON.parse(JSON.stringify(snapshot)))
    expect(parsed).toEqual(snapshot)
    expect(parseExtensionFeaturesFile({ pkg: { f: 'yes' } })).toBeNull()

    // 读侧：无 env（独立 pi）→ 全开（按 default）
    vi.stubEnv('TAIJI_AGENT_DATA_DIR', '')
    _resetExtensionFeaturesCacheForTest()
    expect(isFeatureEnabled(GOAL, 'plan', true)).toBe(true)
    expect(isFeatureEnabled(GOAL, 'todo', false)).toBe(false)
    vi.unstubAllEnvs()
    _resetExtensionFeaturesCacheForTest()
  })

  it('快照形状与 reader 语义对照：snapshot 值与派生值逐项一致', () => {
    const disabled = new Set([formatExtensionFeatureKey(GOAL, 'todo')])
    const snapshot: ExtensionFeaturesSnapshot = buildExtensionFeaturesSnapshot(
      [{ pkg: GOAL, features: declarations }],
      disabled,
    )
    const infos = extensionFeaturesOf(GOAL, declarations, disabled)
    for (const info of infos) {
      expect(snapshot[GOAL]![info.id]).toBe(info.enabled)
    }
  })
})

// ── 2. 42 工具 name→exposure 基线快照（20 direct + 22 deferred，合包不改 exposure）──

type ToolExposure = 'direct' | 'deferred'

/** 基线（Slice B 开工前实测登记；2026-12 锁定期口径 42 = 20 direct + 22 deferred） */
const BASELINE_TOOLS: ReadonlyArray<{ name: string; exposure: ToolExposure; pkg: string; src: string }> = [
  // pi-host-bridge（W4 合包目标）artifact 门面 — 4 deferred
  { name: 'artifact_register', exposure: 'deferred', pkg: 'artifact', src: 'extension-protocol' },
  { name: 'artifact_present', exposure: 'deferred', pkg: 'artifact', src: 'extension-protocol' },
  { name: 'artifact_comments_list', exposure: 'deferred', pkg: 'artifact', src: 'extension-protocol' },
  { name: 'artifact_comment_respond', exposure: 'deferred', pkg: 'artifact', src: 'extension-protocol' },
  // canvas — 6 deferred
  { name: 'canvas_enter', exposure: 'deferred', pkg: 'canvas', src: 'extension-protocol' },
  { name: 'canvas_edit', exposure: 'deferred', pkg: 'canvas', src: 'extension-protocol' },
  { name: 'canvas_read', exposure: 'deferred', pkg: 'canvas', src: 'extension-protocol' },
  { name: 'canvas_review', exposure: 'deferred', pkg: 'canvas', src: 'extension-protocol' },
  { name: 'canvas_export', exposure: 'deferred', pkg: 'canvas', src: 'extension-protocol' },
  { name: 'canvas_list', exposure: 'deferred', pkg: 'canvas', src: 'extension-protocol' },
  // goal / plan / todo / scheduler — 5 direct
  { name: 'goal_control', exposure: 'direct', pkg: 'goal', src: 'extension-protocol' },
  { name: 'plan', exposure: 'direct', pkg: 'plan', src: 'extension-protocol' },
  { name: 'todo', exposure: 'direct', pkg: 'todo', src: 'extension-protocol' },
  { name: 'schedule', exposure: 'direct', pkg: 'scheduler', src: 'extension-protocol' },
  { name: 'schedule_control', exposure: 'direct', pkg: 'scheduler', src: 'extension-protocol' },
  // permission — 1 direct
  { name: 'ask_user', exposure: 'direct', pkg: 'permission', src: 'extension-protocol' },
  // smart-context — 1 direct
  { name: 'compact_context', exposure: 'direct', pkg: 'smart-context', src: 'extension-protocol' },
  // subagent-workflow — 4 direct + 3 deferred
  { name: 'subagent_start', exposure: 'direct', pkg: 'subagent-workflow', src: 'extension-protocol' },
  { name: 'subagent_message', exposure: 'direct', pkg: 'subagent-workflow', src: 'extension-protocol' },
  { name: 'subagent_set_model', exposure: 'direct', pkg: 'subagent-workflow', src: 'extension-protocol' },
  { name: 'workflow_run', exposure: 'direct', pkg: 'subagent-workflow', src: 'extension-protocol' },
  { name: 'subagent_manage', exposure: 'deferred', pkg: 'subagent-workflow', src: 'extension-protocol' },
  { name: 'workflow_control', exposure: 'deferred', pkg: 'subagent-workflow', src: 'extension-protocol' },
  { name: 'message_manage', exposure: 'deferred', pkg: 'subagent-workflow', src: 'extension-protocol' },
  // session 族 — 4 direct + 7 deferred
  { name: 'create_managed_session', exposure: 'direct', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'set_session_model', exposure: 'direct', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'send_to_session', exposure: 'direct', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'read_session_history', exposure: 'direct', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'session_read', exposure: 'deferred', pkg: 'session-reader', src: 'extension-protocol' },
  { name: 'rename_session', exposure: 'deferred', pkg: 'rename-session', src: 'extension-protocol' },
  { name: 'list_sessions', exposure: 'deferred', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'get_session_status', exposure: 'deferred', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'abort_session', exposure: 'deferred', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'delete_session', exposure: 'deferred', pkg: 'session-manager', src: 'extension-protocol' },
  { name: 'archive_session', exposure: 'deferred', pkg: 'session-manager', src: 'extension-protocol' },
  // provider — 1 direct
  { name: 'quota_wait_arm', exposure: 'direct', pkg: 'provider-aggregation', src: 'extension-protocol' },
  // notify — 2 direct
  { name: 'pending_notifications', exposure: 'direct', pkg: 'notify', src: 'extension-protocol' },
  { name: 'collect_results', exposure: 'direct', pkg: 'notify', src: 'extension-protocol' },
  // base-tools — 2 direct + 2 deferred
  { name: 'bash', exposure: 'direct', pkg: 'base-tool-enhance', src: 'extension-protocol' },
  { name: 'structured_output', exposure: 'direct', pkg: 'structured-output', src: 'extension-protocol' },
  { name: 'bash_output', exposure: 'deferred', pkg: 'base-tool-enhance', src: 'extension-protocol' },
  { name: 'bash_kill', exposure: 'deferred', pkg: 'base-tool-enhance', src: 'extension-protocol' },
]

describe('工具 exposure 基线（42 = 20 direct + 22 deferred）', () => {
  it('总数与分档计数', () => {
    expect(BASELINE_TOOLS).toHaveLength(42)
    expect(BASELINE_TOOLS.filter((t) => t.exposure === 'direct')).toHaveLength(20)
    expect(BASELINE_TOOLS.filter((t) => t.exposure === 'deferred')).toHaveLength(22)
  })

  it('工具名唯一且 snake_case（下划线，无连字符）', () => {
    const names = BASELINE_TOOLS.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    for (const n of names) expect(n).toMatch(/^[a-z0-9_]+$/)
  })

  it('源侧解码一致：带字面 exposure 声明的注册与基线逐项相符（name→exposure）', () => {
    // 扫描 extensions/ 全部非测试源码的 registerTool 块，抽 name 字面量 + exposure 字面量
    const scanned = new Map<string, ToolExposure>()
    const roots = ['extensions/taiji', 'extensions/universal', 'extensions/shared']
    const walk = (dir: string): string[] => {
      const out: string[] = []
      for (const entry of readdirSyncSafe(dir)) {
        if (entry === 'node_modules' || entry === '__tests__' || entry === 'dist') continue
        const full = join(dir, entry)
        if (statIsDir(full)) out.push(...walk(full))
        else if (entry.endsWith('.ts')) out.push(full)
      }
      return out
    }
    for (const root of roots) {
      for (const file of walk(join(REPO_ROOT, root))) {
        const src = readFileSync(file, 'utf-8')
        const re = /registerTool\s*\(\s*\{/g
        let m: RegExpExecArray | null
        while ((m = re.exec(src)) !== null) {
          const seg = src.slice(m.index, m.index + 2600)
          const nm = /name:\s*["']([a-z0-9_]+)["']/.exec(seg)
          if (!nm) continue
          const ex = /exposure:\s*["'](direct|deferred)["']/.exec(seg)
          const exposure: ToolExposure = ex?.[1] === 'deferred' ? 'deferred' : 'direct'
          if (!scanned.has(nm[1]!)) scanned.set(nm[1]!, exposure)
        }
      }
    }
    const expected = new Map(BASELINE_TOOLS.map((t) => [t.name, t.exposure]))
    // 扫描命中的所有带字面 name 的注册都必须命中基线且 exposure 一致（防意外漂移）
    for (const [name, exposure] of scanned) {
      expect(expected.get(name), `未登记字面工具 ${name}`).toBeDefined()
      expect(exposure, `工具 ${name} exposure 漂移`).toBe(expected.get(name))
    }
    // 扫描必须覆盖到基线的大部分字面注册（其余为动态 name：session-manager cfg / bash override / factory）
    expect(scanned.size).toBeGreaterThanOrEqual(18)
  })
})

// ── 3. 跨进程 / 回放契约字面量快照 ──────────────────────────────────────────

describe('跨进程 / 回放契约字面量不变', () => {
  const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf-8')

  it('槽键 2 个字面量（Symbol.for 全局槽不变）', () => {
    expect(read('extensions/universal/notify/src/delivery-port/delivery-port.ts')).toContain(
      'Symbol.for("@zhushanwen/pi-delivery-port.deliveryPort")',
    )
    expect(read('extensions/universal/notify/src/delivery-port/reconcile-edge.ts')).toContain(
      '"@zhushanwen/pi-delivery-port.resumeReconcile"',
    )
  })

  it('customType 6 个 + pending:register/unregister 保留 appendEntry', () => {
    const dl = read('extensions/universal/notify/src/delivery-port/delivery-log.ts')
    expect(dl).toContain('"delivery-port-outbox"')
    expect(dl).toContain('"delivery-port-ack"')
    expect(dl).toContain('"subagent-bg-notify-ledger"')
    expect(dl).toContain('"subagent-bg-notify-ack"')
    const idx = read('extensions/universal/notify/src/index.ts')
    expect(idx).toContain('pi.appendEntry(customType, data)')
    expect(read('packages/extension-protocol/src/pending-entries.ts')).toContain("'pending:register'")
    expect(read('packages/extension-protocol/src/pending-entries.ts')).toContain("'pending:unregister'")
  })

  it('斜杠命令与内部命令清单字面量在扩展源码中在场', () => {
    const all = [
      '/goal', '/no-ask', '/plan', '/todos', '/schedule', '/permission', '/quota-wait',
      '__taiji_get_system_prompt__', '__taiji_nav__', '__taiji_cross_session_send__',
      '__taiji_compact__', '__taiji_refresh_models__', '__taiji_bg_reconcile__',
    ]
    const extCorpus = walkExtensionsSource()
    for (const cmd of all) {
      expect(extCorpus, `命令字面量缺失: ${cmd}`).toContain(cmd)
    }
  })
})

function walkExtensionsSource(): string {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSyncSafe(dir)) {
      if (entry === 'node_modules' || entry === '__tests__' || entry === 'dist') continue
      const full = join(dir, entry)
      if (statIsDir(full)) walk(full)
      else if (entry.endsWith('.ts')) out.push(readFileSync(full, 'utf-8'))
    }
  }
  for (const root of ['extensions/taiji', 'extensions/universal', 'extensions/shared', 'packages/extension-protocol/src']) {
    walk(join(REPO_ROOT, root))
  }
  return out.join('\n')
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
function statIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

// ── 4. R4 语义锁定（readResultWindow 与旧 extractFinalAssistantText 逐字节一致）─────────

/** 旧实现参考（R6-1 已删；此处按设计文案重写作对拍基准）：末 user 后全部 assistant 文本拼接 */
function legacyExtractFinalAssistantText(items: readonly TranscriptItemRef[]): string {
  let lastUser = -1
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.kind === 'user') {
      lastUser = i
      break
    }
  }
  const texts: string[] = []
  for (let i = lastUser + 1; i < items.length; i++) {
    const item = items[i]!
    if (item.kind !== 'assistant') continue
    const text = item.contentBlocks
      .filter((b) => b.type === 'text')
      .map((b) => (typeof b.text === 'string' ? b.text : ''))
      .join('')
    if (text.length > 0) texts.push(text)
  }
  return texts.join('\n\n')
}

type TranscriptItemRef = {
  kind: string
  contentBlocks: ReadonlyArray<{ type: string; text?: unknown }>
}

describe('R4 语义锁定：readResultWindow 无 user → 起点 0；空结果 → 空串', () => {
  const fixtures: TranscriptEntryLike[][] = [
    // 无 user，仅 assistant
    [
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'A' }], stopReason: 'stop' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'B' }], stopReason: 'stop' } },
    ],
    // 多轮：只取末 user 后
    [
      { type: 'message', message: { role: 'user', content: 'q1' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }], stopReason: 'stop' } },
      { type: 'message', message: { role: 'user', content: 'q2' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'a2' }], stopReason: 'stop' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'stop' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'a3' }], stopReason: 'stop' } },
    ],
    // 无 assistant
    [{ type: 'message', message: { role: 'user', content: 'q' } }],
    // 文本全空
    [{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'stop' } }],
  ]

  const expected = ['A\n\nB', 'a2\n\na3', '', '']

  it('逐 fixture 与基线期望一致（无 user → 起点 0，无 assistant / 文本全空 → 空串）', () => {
    fixtures.forEach((entries, i) => {
      const items = foldTranscript(entries)
      expect(readResultWindow(items)).toBe(expected[i])
    })
  })

  it('与旧 extractFinalAssistantText 语义逐字节一致（参考实现对拍）', () => {
    for (const entries of fixtures) {
      const items = foldTranscript(entries)
      const legacy = legacyExtractFinalAssistantText(items as unknown as TranscriptItemRef[])
      expect(readResultWindow(items)).toBe(legacy)
    }
  })

  it('空输入 → 空串', () => {
    expect(readResultWindow(foldTranscript([]))).toBe('')
  })
})
