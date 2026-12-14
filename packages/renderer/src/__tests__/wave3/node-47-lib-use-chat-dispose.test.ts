// @vitest-environment node
import { SESSION_01A09F83_GHOST_FIXTURE, type GhostFixtureSpec } from '@/__tests__/lib/subagent-ghost-fixture';
import { useChat, resetChatModuleState } from '@/composables/features/chat/useChat';
import { detectFileKind, extToLang } from '@/composables/logic/file-type';
import { parseDiff, diffCharsLCS, computeInlineDiff, type DiffHunk } from '@/composables/logic/parseDiff';
import { backgroundTaskBucket, filterBackgroundTasks, backgroundTaskStatusIcon, type BackgroundTaskEntry } from '@/lib/background-task-bucket';
import { findByBasename, collectBasenames, collectFilePaths } from '@/lib/file-basename';
import { createPartitionedLoadState, createPartitionedRecords } from '@/lib/partitioned-session-records';
import { isRunningProjection, failureCauseLabel, failureCauseToneClass } from '@/lib/subagent-bucket';
import { useChatStore } from '@/stores/chat';
import { textToSegments, type FileNode, SUBAGENT_STATUS_ALL, type FailureCause, type SubagentLastRound, type SubagentRecord, type SubagentStatus } from '@taiji/shared';
import { isActiveBackgroundTaskState, isTerminalBackgroundTaskState } from '@zhushanwen/extension-protocol';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, watchEffect } from 'vue';
import { describe, it, expect, beforeEach, vi } from 'vitest';

// wave3 簇 [renderer/node] 2 文件
/**
 * 合并产物（round6 Wave3 机械合并，环境/簇信息见来源横幅）。
 * 重名顶层标识符已加 _mN 后缀；相对 import 已按产物位置改写。
 * 来源文件：
 * - __tests__/composables/use-chat-dispose.test.ts
 * - lib/__tests__/lib.test.ts
 */

// ======================================================================
// ← __tests__/composables/use-chat-dispose.test.ts
// ======================================================================

// mock chatApi：streamSubscribe 返回可控的 unsubscribe mock
const unsubscribeMock = vi.hoisted(() => vi.fn())
const streamSubscribeMock = vi.hoisted(() => vi.fn(() => unsubscribeMock))
const sendMock = vi.hoisted(() => vi.fn(() => Promise.resolve()))

vi.mock('@/api', () => ({ project: { load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }) },
  chat: {
    streamSubscribe: streamSubscribeMock,
    send: sendMock,
    getHistory: vi.fn(() => Promise.resolve([])),
  },
  // w5：useChat 薄包装 import session.writeSegments（写 segments sidecar），mock 补全
  session: {
    writeSegments: vi.fn(() => Promise.resolve()),
  },
}))

describe('useChat disposeSession（W1：取消 streamSubscriptions + 清 chat store）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetChatModuleState()
    vi.clearAllMocks()
  })

  it('U2: disposeSession 调用 unsubscribe 并从 streamSubscriptions 删除 + 清 chat store', async () => {
    const chat = useChat()
    const store = useChatStore()
    const sid = 's1'

    // send 触发 ensureStreamSubscription → streamSubscriptions.set(sid, unsub)
    await chat.send(sid, textToSegments('hello'))

    // 前置：streamSubscribe 被调用，unsub 已存入 Map
    expect(streamSubscribeMock).toHaveBeenCalledWith(sid, expect.any(Function))

    // 写入一些 chat store 状态以便验证清理
    store.hydrate(sid, [{ id: 'm1', role: 'user', content: 'x', status: 'complete', timestamp: 1 }])
    expect(store.isHydrated(sid)).toBe(true)

    // act
    chat.disposeSession(sid)

    // assert：unsub 被调用
    await vi.waitFor(() => {
      expect(unsubscribeMock).toHaveBeenCalledTimes(1)
    }, { interval: 1 })
    // chat store 状态被清理
    expect(store.isHydrated(sid)).toBe(false)
    expect(store.getMessages(sid)).toEqual([])

    // 再次 disposeSession 幂等（unsub 不重复调用）
    chat.disposeSession(sid)
    expect(unsubscribeMock).toHaveBeenCalledTimes(1)
  })
})

// ======================================================================
// ← lib/__tests__/lib.test.ts
// ======================================================================

/** 构造 file 节点的辅助函数（减少样板） */
function file(path: string, name = path.split('/').pop()!): FileNode {
  return { path, name, type: 'file' }
}

/** 构造 dir 节点（含可选 children） */
function dir(path: string, children: FileNode[] = [], name = path.split('/').pop()!): FileNode {
  return { path, name, type: 'dir', children }
}

describe('findByBasename', () => {
  it('唯一匹配 → 返回单元素数组', () => {
    const nodes = [file('src/index.ts'), file('README.md'), file('package.json')]
    const matches = findByBasename(nodes, 'README.md')
    expect(matches).toHaveLength(1)
    expect(matches[0].path).toBe('README.md')
  })

  it('多匹配 → 返回所有同名文件（歧义场景）', () => {
    const nodes = [
      file('src/a.ts'),
      file('lib/a.ts'),
      file('test/a.ts'),
      file('README.md'),
    ]
    const matches = findByBasename(nodes, 'a.ts')
    expect(matches).toHaveLength(3)
    expect(matches.map((m) => m.path).sort()).toEqual(['lib/a.ts', 'src/a.ts', 'test/a.ts'])
  })

  it('0 匹配 → 返回空数组（文件不存在/缓存过期）', () => {
    const nodes = [file('src/index.ts'), file('README.md')]
    expect(findByBasename(nodes, 'nonexistent.ts')).toEqual([])
  })

  it('目录同名不应匹配（type===dir 过滤）', () => {
    const nodes = [
      file('src/foo.ts'),
      dir('src/foo.ts', [], 'foo.ts'), // 故意构造同名 dir（罕见但防御性测试）
    ]
    const matches = findByBasename(nodes, 'foo.ts')
    expect(matches).toHaveLength(1)
    expect(matches[0].type).toBe('file')
  })

  it('空节点列表 → 返回空数组', () => {
    expect(findByBasename([], 'any.md')).toEqual([])
  })
})

describe('collectBasenames', () => {
  it('扁平列表 → 收集所有 file 的 name', () => {
    const nodes = [
      file('src/index.ts'),
      file('README.md'),
      file('package.json'),
    ]
    const names = collectBasenames(nodes)
    expect(names.size).toBe(3)
    expect(names.has('index.ts')).toBe(true)
    expect(names.has('README.md')).toBe(true)
    expect(names.has('package.json')).toBe(true)
  })

  it('嵌套 children → 递归收集（防未来数据结构变化）', () => {
    const nodes = [
      dir('src', [
        file('src/index.ts'),
        dir('src/utils', [file('src/utils/helper.ts')]),
      ]),
      file('README.md'),
    ]
    const names = collectBasenames(nodes)
    expect(names.has('index.ts')).toBe(true)
    expect(names.has('helper.ts')).toBe(true)
    expect(names.has('README.md')).toBe(true)
  })

  it('目录 name 不进集合（只收 file）', () => {
    const nodes = [
      dir('src', [file('src/index.ts')], 'src'),
      dir('docs', [], 'docs'),
    ]
    const names = collectBasenames(nodes)
    expect(names.has('index.ts')).toBe(true)
    expect(names.has('src')).toBe(false) // 目录名不收
    expect(names.has('docs')).toBe(false)
  })

  it('重复 basename 去重（Set 语义）', () => {
    // 项目里可能有多个 index.ts（src/index.ts + lib/index.ts）
    const nodes = [file('src/index.ts'), file('lib/index.ts')]
    const names = collectBasenames(nodes)
    expect(names.size).toBe(1) // 去重
    expect(names.has('index.ts')).toBe(true)
  })

  it('空列表 → 空 Set', () => {
    expect(collectBasenames([]).size).toBe(0)
  })
})

describe('collectFilePaths', () => {
  it('扁平列表 → 收集全部 file path', () => {
    const nodes = [file('src/index.ts'), file('README.md')]
    const paths = collectFilePaths(nodes)
    expect(paths.has('src/index.ts')).toBe(true)
    expect(paths.has('README.md')).toBe(true)
  })

  it('嵌套 children → 递归收集 path', () => {
    const nodes = [
      dir('src', [file('src/index.ts'), dir('src/utils', [file('src/utils/helper.ts')])]),
      file('README.md'),
    ]
    const paths = collectFilePaths(nodes)
    expect(paths.has('src/index.ts')).toBe(true)
    expect(paths.has('src/utils/helper.ts')).toBe(true)
    expect(paths.has('README.md')).toBe(true)
  })

  it('目录 path 不进集合（只收 file）', () => {
    const nodes = [dir('src', [file('src/index.ts')], 'src'), dir('docs', [], 'docs')]
    const paths = collectFilePaths(nodes)
    expect(paths.has('src/index.ts')).toBe(true)
    expect(paths.has('src')).toBe(false)
    expect(paths.has('docs')).toBe(false)
  })

  it('空列表 → 空 Set', () => {
    expect(collectFilePaths([]).size).toBe(0)
  })
})

// ══════════════ 源: src/__tests__/lib/file-type.test.ts ══════════════
/**
 * file-type 判定纯函数单测（合并文件，波次 2a 簇 3-13）：
 * file-type.test.ts（本文件）+ background-task-bucket.test.ts +
 * partitioned-session-records.test.ts——三源同为 node 环境纯函数直测，
 * 零 mock 零 hook 零定时器，合并为纯搬运。
 *
 * 覆盖：
 * - 各 FileKind 的扩展名映射（markdown/image/code）
 * - 未知扩展名 → text 兜底
 * - 无扩展名 → text
 * - dotfile（.eslintrc）处理
 * - 路径含目录前缀（src/a/b.ts）
 * - 大小写不敏感（.MD/.TS）
 * - extToLang 映射 + fallback 'typescript'
 * - background-task-bucket 分桶 / 筛选 / 计数 / statusIcon SSOT
 * - partitioned-session-records 共享分区工厂行为直测
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/wave3/node-47-lib-use-chat-dispose.test.ts（file-type 节）
 */
describe('detectFileKind', () => {
  describe('markdown', () => {
    const cases = ['README.md', 'doc.markdown', 'page.mdx']
    for (const p of cases) {
      it(`${p} → markdown`, () => {
        expect(detectFileKind(p)).toBe('markdown')
      })
    }
  })

  describe('image', () => {
    const cases = ['logo.png', 'photo.jpg', 'icon.jpeg', 'anim.gif', 'vec.svg', 'pic.webp', 'old.bmp', 'fav.ico']
    for (const p of cases) {
      it(`${p} → image`, () => {
        expect(detectFileKind(p)).toBe('image')
      })
    }
  })

  describe('code', () => {
    const cases = ['a.ts', 'b.tsx', 'c.js', 'd.jsx', 'Comp.vue', 'cfg.json', 'app.py', 'srv.go', 'lib.rs', 'Main.java']
    for (const p of cases) {
      it(`${p} → code`, () => {
        expect(detectFileKind(p)).toBe('code')
      })
    }
  })

  it('未知扩展名 → text', () => {
    expect(detectFileKind('notes.unknownext')).toBe('text')
    expect(detectFileKind('data.csv')).toBe('text')
  })

  it('无扩展名 → text', () => {
    expect(detectFileKind('Makefile')).toBe('text')
    expect(detectFileKind('LICENSE')).toBe('text')
  })

  it('路径含目录前缀', () => {
    expect(detectFileKind('src/components/Panel.vue')).toBe('code')
    expect(detectFileKind('docs/architecture/readme.md')).toBe('markdown')
  })

  it('大小写不敏感', () => {
    expect(detectFileKind('README.MD')).toBe('markdown')
    expect(detectFileKind('App.TS')).toBe('code')
    expect(detectFileKind('IMG.PNG')).toBe('image')
  })

  it('dotfile 扩展名处理', () => {
    expect(detectFileKind('.eslintrc')).toBe('text')
    expect(detectFileKind('.gitignore')).toBe('text')
  })
})

describe('extToLang', () => {
  it('ts → typescript', () => {
    expect(extToLang('a.ts')).toBe('typescript')
    expect(extToLang('a.tsx')).toBe('typescript')
  })

  it('js → javascript', () => {
    expect(extToLang('a.js')).toBe('javascript')
  })

  it('vue → vue', () => {
    expect(extToLang('Comp.vue')).toBe('vue')
  })

  it('py → python', () => {
    expect(extToLang('app.py')).toBe('python')
  })

  it('sh → bash', () => {
    expect(extToLang('run.sh')).toBe('bash')
  })

  it('未知扩展名 fallback typescript', () => {
    expect(extToLang('notes.unknownext')).toBe('typescript')
    expect(extToLang('Makefile')).toBe('typescript')
  })
})

// ═══════════════════════════════════════════════════════════════════
// 源: background-task-bucket.test.ts —— 分桶 / 筛选 / 计数 / statusIcon SSOT
//（u-renderer-store 验收条款：分桶判据谓词复用 isActive/isTerminal；statusIcon 判定顺序
// killed null 优先 dim / exitCode!==0 吸 null → danger / orphaned→info，D10①⑤）。
//
// 「谓词复用」的可测口径：四 state 全枚举的 bucket 结果与契约谓词
// isActiveBackgroundTaskState / isTerminalBackgroundTaskState 逐一对账（实现若改为
// 本地重写枚举判定，对账仍绿但 filter/count 的同源一致性断言会锁死两处不可漂移；
// 谓词身份由行为等价 + 全枚举覆盖锁定）。
// ═══════════════════════════════════════════════════════════════════

/** 构造 registry 条目（协议镜像形状；未给出的字段取合法默认）。 */
function entry(overrides: Partial<BackgroundTaskEntry> & { state: BackgroundTaskEntry['state'] }): BackgroundTaskEntry {
  return {
    taskId: 'bt-test-a1b2c3',
    pid: 53241,
    command: 'pnpm test',
    outputFile: '/tmp/bt.log',
    startedAt: 1_000,
    ownerPiPid: 100,
    sessionId: 'sess-x',
    ...overrides,
  }
}

const RUNNING = entry({ state: 'running' })
const KILLING = entry({ state: 'killing' })
const EXITED_OK = entry({ state: 'exited', exitCode: 0, reason: 'natural', endedAt: 5_000, durationMs: 4_000 })
const EXITED_FAIL = entry({ state: 'exited', exitCode: 1, reason: 'natural', endedAt: 6_000, durationMs: 5_000 })
const EXITED_KILLED = entry({ state: 'exited', exitCode: null, reason: 'killed', endedAt: 7_000, durationMs: 6_000 })
const EXITED_TIMEOUT = entry({ state: 'exited', exitCode: null, reason: 'timeout', endedAt: 8_000, durationMs: 7_000 })
const ORPHANED = entry({ state: 'orphaned', endedAt: 9_000 })

describe('backgroundTaskBucket 分桶判据（谓词复用 isActive/isTerminal）', () => {
  it('四 state 全枚举：bucket 结果与契约谓词逐一对账', () => {
    const states: BackgroundTaskEntry['state'][] = ['running', 'killing', 'exited', 'orphaned']
    for (const state of states) {
      const e = entry({ state })
      const active = backgroundTaskBucket(e) === 'active'
      // 对账契约谓词：active 桶 ⇔ isActiveBackgroundTaskState；ended 桶 ⇔ isTerminal
      expect(active).toBe(isActiveBackgroundTaskState(e.state))
      expect(!active).toBe(isTerminalBackgroundTaskState(e.state))
    }
  })

  it('运行中桶 = running + killing（killing 是活跃瞬态，不落入已结束）', () => {
    expect(backgroundTaskBucket(RUNNING)).toBe('active')
    expect(backgroundTaskBucket(KILLING)).toBe('active')
  })

  it('已结束桶 = exited（含 killed/timeout）+ orphaned', () => {
    expect(backgroundTaskBucket(EXITED_OK)).toBe('ended')
    expect(backgroundTaskBucket(EXITED_KILLED)).toBe('ended')
    expect(backgroundTaskBucket(EXITED_TIMEOUT)).toBe('ended')
    expect(backgroundTaskBucket(ORPHANED)).toBe('ended')
  })
})

describe('filterBackgroundTasks 过滤与排序（S1 验收口径同源）', () => {
  // 乱序输入：ended 按 endedAt 倒序应翻转；active 按 startedAt 升序
  const tasks = [EXITED_TIMEOUT, RUNNING, EXITED_OK, KILLING, ORPHANED, EXITED_FAIL, EXITED_KILLED]

  it("filter='active' 只留运行中（含 killing），startedAt 升序", () => {
    const out = filterBackgroundTasks(tasks, 'active')
    expect(out.map((t) => t.taskId)).toEqual([RUNNING.taskId, KILLING.taskId])
  })

  it("filter='ended' 只留终态（exited+orphaned），endedAt 倒序（最近结束在前）", () => {
    const out = filterBackgroundTasks(tasks, 'ended')
    expect(out.map((t) => t.state)).toEqual(['orphaned', 'exited', 'exited', 'exited', 'exited'])
    const endedAts = out.map((t) => t.endedAt as number)
    expect([...endedAts].sort((a, b) => b - a)).toEqual(endedAts)
  })

  it("filter='all' 运行中置顶（startedAt 升序）+ 已结束段倒序——全量保持分组有序", () => {
    const out = filterBackgroundTasks(tasks, 'all')
    expect(out).toHaveLength(tasks.length)
    expect(out.map((t) => backgroundTaskBucket(t))).toEqual([
      'active', 'active',
      'ended', 'ended', 'ended', 'ended', 'ended',
    ])
    const firstEndedIdx = out.findIndex((t) => backgroundTaskBucket(t) === 'ended')
    const activeSegment = out.slice(0, firstEndedIdx)
    const endedSegment = out.slice(firstEndedIdx)
    expect(activeSegment.map((t) => t.startedAt)).toEqual(
      [...activeSegment].map((t) => t.startedAt).sort((a, b) => a - b),
    )
    const endedAts = endedSegment.map((t) => t.endedAt as number)
    expect([...endedAts].sort((a, b) => b - a)).toEqual(endedAts)
  })

  it('空列表三值过滤均返回空数组', () => {
    for (const f of ['active', 'ended', 'all'] as const) {
      expect(filterBackgroundTasks([], f)).toEqual([])
    }
  })
})

describe('backgroundTaskStatusIcon 判定顺序（D10⑤，顺序即语义）', () => {
  it('state 先分流：running → accent 旋转环；killing → warn 点；orphaned → info 点', () => {
    expect(backgroundTaskStatusIcon(RUNNING)).toEqual({
      shape: 'spinner', tone: 'accent', statusKey: 'running',
    })
    expect(backgroundTaskStatusIcon(KILLING)).toEqual({
      shape: 'dot', tone: 'warn', statusKey: 'killing',
    })
    expect(backgroundTaskStatusIcon(ORPHANED)).toEqual({
      shape: 'dot', tone: 'info', statusKey: 'orphaned',
    })
  })

  it('killed 优先 dim：reason=killed + exitCode=null 不误入 danger（判定顺序锚——先判 exitCode 会红）', () => {
    expect(backgroundTaskStatusIcon(EXITED_KILLED)).toEqual({
      shape: 'dot', tone: 'dim', statusKey: 'killed',
    })
  })

  it('exitCode!==0 吸收 null：timeout（exitCode=null）与显式失败（exitCode=1）同为 danger，色档不区分 reason', () => {
    expect(backgroundTaskStatusIcon(EXITED_TIMEOUT)).toEqual({
      shape: 'dot', tone: 'danger', statusKey: 'failed',
    })
    expect(backgroundTaskStatusIcon(EXITED_FAIL)).toEqual({
      shape: 'dot', tone: 'danger', statusKey: 'failed',
    })
  })

  it('exitCode===0 → success 点', () => {
    expect(backgroundTaskStatusIcon(EXITED_OK)).toEqual({
      shape: 'dot', tone: 'success', statusKey: 'succeeded',
    })
  })
})

// ═══════════════════════════════════════════════════════════════════
// 源: partitioned-session-records.test.ts —— 共享分区工厂行为直测
//（不 import 任何 store，无环）。
//
// - createPartitionedRecords：record 表四件套（state ref + 响应式视图 + 非响应式读 +
//   不可变写/清）——apply 触发响应性 / 空数组兜底 / clear 幂等 / 多 sid 独立。
// - createPartitionedLoadState：加载态三件套（loading / loadError / oversize，待裁决项 1
//   收敛 2026-10-04）——缺省读取 / beginLoad 清错误 / endLoad 删条目不重生 / facet 独立 /
//   clear 精确释放 / clearAll 整表替换。
//
// 两 store（subagent / workflow）的 facet 领域语义与工厂接线由各自 store 测试锁定；
// 本节锁工厂自身的分区范式（与 createPartitionedRecords 同风格的行为范围）。
// ═══════════════════════════════════════════════════════════════════

describe('createPartitionedRecords — record 表四件套', () => {
  it('get / recordsOf 缺省空数组（无条目不写 Map）', () => {
    const p = createPartitionedRecords<{ id: string }>()
    expect(p.get('s1')).toEqual([])
    expect(p.recordsOf('s1').value).toEqual([])
  })

  it('apply 写入分区并触发响应式视图重算（不可变替换整 Map）', () => {
    const p = createPartitionedRecords<{ id: string }>()
    const view = p.recordsOf('s1')
    expect(view.value).toEqual([])
    p.apply('s1', [{ id: 'a' }])
    expect(view.value).toEqual([{ id: 'a' }])
    expect(p.get('s1')).toEqual([{ id: 'a' }])
  })

  it('clear 精确释放指定 sid，其他 sid 不受影响；对缺失 sid 幂等', () => {
    const p = createPartitionedRecords<{ id: string }>()
    p.apply('s1', [{ id: 'a' }])
    p.apply('s2', [{ id: 'b' }])
    p.clear('s1')
    expect(p.get('s1')).toEqual([])
    expect(p.get('s2')).toEqual([{ id: 'b' }])
    expect(() => p.clear('never')).not.toThrow()
  })

  it('apply 空数组是合法写入（真实删空语义，分区存在但为空）', () => {
    const p = createPartitionedRecords<{ id: string }>()
    p.apply('s1', [{ id: 'a' }])
    p.apply('s1', [])
    expect(p.get('s1')).toEqual([])
  })

  it('[frontend-incremental W2] 单键隔离：会话 A apply/clear 不触发会话 B 订阅者重算（keyed 写，非整 Map 替换）', async () => {
    const p = createPartitionedRecords<{ id: string }>()
    const viewB = p.recordsOf('B')
    let runs = 0
    const stop = watchEffect(() => {
      void viewB.value
      runs += 1
    })
    expect(runs).toBe(1) // 初始求值恰 1 次

    // A 的写入对 B 订阅者 0 次重算（W2 验收锚：整 Map 替换基线此处必然 +1）
    p.apply('A', [{ id: 'a1' }])
    await nextTick()
    expect(runs).toBe(1)

    // B 自身写入 → 恰 1 次重算（隔离不是断路：本 key 读者仍响应）
    p.apply('B', [{ id: 'b1' }])
    await nextTick()
    expect(runs).toBe(2)
    expect(viewB.value).toEqual([{ id: 'b1' }])

    // A 的 clear 同样不连坐 B
    p.clear('A')
    await nextTick()
    expect(runs).toBe(2)
    stop()
  })
})

describe('createPartitionedLoadState — 加载态三件套（待裁决项 1 收敛）', () => {
  it('读取缺省：无条目 = loading false / error null / oversize false', () => {
    const load = createPartitionedLoadState()
    expect(load.isLoadingOf('s1')).toBe(false)
    expect(load.loadErrorOf('s1')).toBeNull()
    expect(load.oversizeOf('s1')).toBe(false)
  })

  it('beginLoad：loading 置位 + 该 sid 错误清除（loadXxx 入口语义单点）', () => {
    const load = createPartitionedLoadState()
    load.setLoadError('s1', 'stale error')
    load.beginLoad('s1')
    expect(load.isLoadingOf('s1')).toBe(true)
    expect(load.loadErrorOf('s1')).toBeNull()
  })

  it('endLoad：loading 条目删除（无条目残留 = 不在途语义，非 set false）', () => {
    const load = createPartitionedLoadState()
    load.beginLoad('s1')
    load.endLoad('s1')
    expect(load.isLoadingOf('s1')).toBe(false)
    // 未 begin 的 sid endLoad 是 no-op（不重生条目）
    load.endLoad('never')
    expect(load.isLoadingOf('never')).toBe(false)
  })

  it('setLoadError / oversize 置清：facet 各自独立，互不串扰', () => {
    const load = createPartitionedLoadState()
    load.beginLoad('s1')
    load.setLoadError('s1', 'rpc down')
    load.setOversize('s1')
    expect(load.loadErrorOf('s1')).toBe('rpc down')
    expect(load.oversizeOf('s1')).toBe(true)
    expect(load.isLoadingOf('s1')).toBe(true)

    load.clearOversize('s1')
    expect(load.oversizeOf('s1')).toBe(false)
    expect(load.loadErrorOf('s1')).toBe('rpc down')
  })

  it('clear：三分区精确释放（deleteSession 路径），其他 sid 不受影响', () => {
    const load = createPartitionedLoadState()
    load.beginLoad('s1')
    load.setLoadError('s1', 'e1')
    load.setOversize('s1')
    load.beginLoad('s2')
    load.setOversize('s2')

    load.clear('s1')

    expect(load.isLoadingOf('s1')).toBe(false)
    expect(load.loadErrorOf('s1')).toBeNull()
    expect(load.oversizeOf('s1')).toBe(false)
    expect(load.isLoadingOf('s2')).toBe(true)
    expect(load.oversizeOf('s2')).toBe(true)
  })

  it('clearAll：整表替换（clearSubagents / clearWorkflows 全局重置语义）', () => {
    const load = createPartitionedLoadState()
    load.beginLoad('s1')
    load.setLoadError('s2', 'e2')
    load.setOversize('s3')

    load.clearAll()

    expect(load.isLoadingOf('s1')).toBe(false)
    expect(load.loadErrorOf('s2')).toBeNull()
    expect(load.oversizeOf('s3')).toBe(false)
  })

  it('多 sid 分区独立（ADR-0049：split 双面板并行拉取互不遮蔽）', () => {
    const load = createPartitionedLoadState()
    load.beginLoad('a')
    expect(load.isLoadingOf('a')).toBe(true)
    expect(load.isLoadingOf('b')).toBe(false)
    load.setLoadError('b', 'pane-b down')
    expect(load.loadErrorOf('a')).toBeNull()
    expect(load.loadErrorOf('b')).toBe('pane-b down')
  })
})

// ══════════════ 源: src/__tests__/lib/subagent-bucket.test.ts ══════════════
/**
 * renderer lib/subagent-bucket.test.ts —— 判据 SSOT 模块单测
 * （[modeless 波4] chatMode 比对维度随字段消亡删除，done 展示判据 idle+result 化）。
 *
 * 合并文件（波次 2a 簇 3-18）：subagent-bucket.test.ts（本文件）+ parseDiff.test.ts
 * （unified diff 解析纯函数，见文末节）——两源同为 node 环境纯函数直测，
 * 零 mock 零 hook 零定时器，合并为纯搬运。
 *
 * [两视图裁决 2026-09-16 托盘两态化] 原分桶面（subagentBucket / filterSubagents /
 * countSubagents / DEFAULT_SUBAGENT_FILTER 及其类型）随托盘「已收起」桶退役删除，
 * 其用例一并退役——已结束桶判据 = !isRunningProjection（「已收起」机制现已全链路删除，
 * intent 字段不复存在），口径断言现承载于 `__tests__/panel/tray/useTrayCounts.test.ts`。
 * 本文件保留两谓词本体的完整断言体系：
 *
 * 三视角：
 * - 白盒：isRunningProjection 占用谓词（SUBAGENT_STATUS_ALL 全集 × 占用矩阵 + P1 形态矩阵）
 * - 使用者（黑盒）：01a09f83 真实形态 fixture 回放（严格口径下在跑计数 = 0）
 * - 形态：谓词已导出且为函数
 *
 * 运行：cd packages/renderer && pnpm test src/__tests__/lib/subagent-bucket.test.ts
 */
/**
 * [B3] 全集数据源 = shared 导出的 SUBAGENT_STATUS_ALL（不再本地硬拷贝）：shared 扩
 * SubagentStatus 枚举时同步该元组，下方全部形态矩阵即自动覆盖新值；漏同步则由
 * shared 侧编译锁（_subagentStatusCoversAll）与全集覆盖矩阵断言分别拦截。
 */
const ALL_STATUSES: readonly SubagentStatus[] = SUBAGENT_STATUS_ALL

/** 构造最小合法 SubagentRecord（仅必填字段 + 形态字段注入） */
function makeRecord(status: SubagentStatus, extra: Partial<SubagentRecord> = {}): SubagentRecord {
  return {
    subagentId: `bg-test-${status}-${Math.random().toString(36).slice(2, 8)}`,
    sessionFile: null,
    agent: 'reviewer',
    slug: 'review-1',
    task: 'review the diff',
    status,
    ...extra,
  }
}

describe('isRunningProjection 占用谓词（白盒：G2「正在跑」严格口径，two-state-convergence D1；[U6] 判据终态化）', () => {
  it('仅 running 落 true（idle 不算在跑；[U6] 类型收窄后词表已两态）', () => {
    for (const status of ALL_STATUSES) {
      const expected = status === 'running'
      expect(isRunningProjection(makeRecord(status)), `status=${status} 占用派生视图应 ${expected}`).toBe(expected)
    }
  })

  it('[U6 终态判据] running + stopReason=∅（真在跑，含首轮与轮始清点后的第 2+ 轮）→ true', () => {
    expect(isRunningProjection(makeRecord('running'))).toBe(true)
  })

  it('[U6 终态判据] running + stopReason 在场（轮收条已写：legacy failed 值 / A-lite 轮终 completed）→ false（stopReason 子句排除）', () => {
    expect(isRunningProjection(makeRecord('running', { stopReason: 'failed' }))).toBe(false)
    expect(isRunningProjection(makeRecord('running', { stopReason: 'completed' }))).toBe(false)
  })

  it('result 在场不再参与判定（[U6] result 子句退役——轮终排除由 status 子句（U4 翻边 idle）+ runtime 第五归一承接；result 是数据非状态）', () => {
    // running + result + 无 stopReason：U4 部署边界旧 entry 的理论形态（归一层
    // `running && resumable===true → idle` 承接存量桥接；无 resumable 的 W16 前
    // entry 无 result 字段）——renderer 层按占用判（在途缺停因信号，保守计入）。
    expect(isRunningProjection(makeRecord('running', { result: 'round output' }))).toBe(true)
    // idle + result（U4 后轮终权威形态）→ status 子句排除
    expect(isRunningProjection(makeRecord('idle', { result: 'round output' }))).toBe(false)
  })

  it('轮终幽灵形态（U4 翻边后 = idle + result）→ false（status 子句排除——badge 幽灵根因修复，session 01a09f83 实测形态）', () => {
    expect(isRunningProjection(makeRecord('idle', { result: 'round output' }))).toBe(false)
  })

  it('真在跑形态（running 无 result）→ true（首轮在跑计入，与产出数据正交）', () => {
    expect(isRunningProjection(makeRecord('running'))).toBe(true)
    expect(isRunningProjection(makeRecord('running', { result: 'x' }))).toBe(true)
  })

  it('idle 记录不参与占用判定（[两视图裁决 2026-09-16] 已结束桶判据 = !isRunningProjection；「已收起」机制已全链路删除，无第三桶维度）', () => {
    expect(isRunningProjection(makeRecord('idle'))).toBe(false)
  })
})

describe('导出形态（观察者：SSOT 模块公共范围齐全）', () => {
  it('谓词函数已导出且为函数（分桶面已随托盘两态化退役，[两视图裁决 2026-09-16]）', () => {
    expect(typeof isRunningProjection).toBe('function')
  })
})

// ── [B3] 全集覆盖矩阵（adversarial-review-fixes §3.3 B3）──────────────
//
// 护栏语义：Record<SubagentStatus, boolean> 断言表是显式的「枚举 → 占用归属」决策
// 记录——shared 扩枚举后此表缺新键时，循环取值为 undefined 与实际派生视图值不等，本矩阵
// 翻红；翻红处置 = 评估新值归属（「进行中类」值必须落 true，不得静默归 false 的
// idle 半边），补键后再绿。矩阵与 ALL_STATUSES（shared SUBAGENT_STATUS_ALL）双源互证。

describe('[B3] 全集覆盖矩阵（SUBAGENT_STATUS_ALL 每值都有显式占用归属断言）', () => {
  /** 枚举 → 占用归属的显式断言表（决策记录：扩枚举须先评估再补键，缺键即红）。
   *  [U6] 类型收窄后全集 = 两态。 */
  const RUNNING_MATRIX: Record<SubagentStatus, boolean> = {
    running: true, // 唯一「进行中类」值（带停因 running 经 stopReason 子句自然排除，见 P1 矩阵；原「W4 纳管态」措辞随 adoptEngineDeath 写点退役删除，登记见 subagent-bucket.ts isRunningProjection 注释）
    idle: false, // 两态收尾：随时可续聊的空闲，不算在跑
  }

  it('每个枚举值的 streaming 形态（无附加形态字段）占用归属与断言表一致', () => {
    for (const status of ALL_STATUSES) {
      expect(
        isRunningProjection(makeRecord(status)),
        `status=${status} 的占用归属与 RUNNING_MATRIX 声明不符（扩枚举后未评估归属？）`,
      ).toBe(RUNNING_MATRIX[status])
    }
  })

  it('断言表键集 = SUBAGENT_STATUS_ALL 全集（矩阵缺键/多键即覆盖数失配）', () => {
    expect(Object.keys(RUNNING_MATRIX).length).toBe(SUBAGENT_STATUS_ALL.length)
    expect(Object.keys(RUNNING_MATRIX).sort()).toEqual([...SUBAGENT_STATUS_ALL].sort())
  })

  it('SUBAGENT_STATUS_ALL 无重复值且含 running（占用谓词的唯一真值基准）', () => {
    expect(new Set(SUBAGENT_STATUS_ALL).size).toBe(SUBAGENT_STATUS_ALL.length)
    expect(SUBAGENT_STATUS_ALL).toContain('running')
  })

  it('[GUI 快修⑤ 派生视图范围] idle record（含 turns/tokens 复活形态）落已结束桶（非 running）——冷重启后统计信号不丢展示位', () => {
    const revived = makeRecord('idle', { stopReason: 'completed', turns: 4, totalTokens: 88000 })
    expect(isRunningProjection(revived)).toBe(false)
  })
})

// ── [P1 ⛔实施期门] 形态 × 判据矩阵全量（two-state-convergence D7，[modeless 波4] 收敛 8 形态）──
//
// 门语义：8 现实形态 × SSOT 谓词本体（isRunningProjection），全矩阵钉住「同 record
// 同答案」。失败处置 = 判据矩阵有形态遗漏，补形态后重跑，禁止放宽断言（D7 门探针
// 降级路径）。形态视角 = renderer 收到的 record（legacy 值已经 runtime 归一层映射）。
// [modeless 波4] 旧 5/6/7 三行按 chatMode 区分的轮终形态（chat / one-shot / legacy
// 缺省）合并退化为单一「轮终完成」形态——字段消亡后三者在 renderer 侧不可区分（亦无需区分）。

describe('[P1 门] 形态 × 判据矩阵全量（8 现实形态，two-state-convergence D7/U6）', () => {
  /** 形态表：现实形态描述 + record 构造 + 占用期望（显式决策记录，缺行即遗漏） */
  const MATRIX: Array<{ name: string; rec: SubagentRecord; occupied: boolean }> = [
    {
      // 形态 1：§2.1 表「真在跑（观察时点）」
      name: '1 真在跑（首轮在途：running + result=∅ + stopReason=∅）',
      rec: makeRecord('running'),
      occupied: true,
    },
    {
      // 形态 2：R4 MF-A 第 2+ 轮在途型（轮始清点扩字段后的应有形态——markRoundStarted
      // 已清上轮 stopReason，record 与首轮在途同形）。若清点失效（stale stopReason
      // 残留）本谓词将误排除——该失效由 subagent-core 轮始清点测试检查，
      // 本行钉住「扩字段后第 2+ 轮在途不误排除」的renderer侧终态。
      name: '2 第 2+ 轮在途（轮始清点后：running + result=∅ + stopReason 已清）',
      rec: makeRecord('running'),
      occupied: true,
    },
    {
      // 形态 3：轮收条已写在途残留（running + error + stopReason='failed' + result=∅）。
      // 「failed」为 legacy 停因值：引擎死亡走正常轮终 error 停因 + 失败事实入账，
      // 无独立死亡纳管写点；stopReason 子句按「轮收条已写 = 本轮不在途」排除。
      name: "3 轮收条已写残留（running + result=∅ + stopReason='failed'）",
      rec: makeRecord('running', { stopReason: 'failed', error: 'engine died' }),
      occupied: false,
    },
    {
      // 形态 4：U4 边界 A-lite 轮终残留（running + result + stopReason='completed'——
      // 归一层第五归一未触发时〔resumable 缺失〕仍被 stopReason 子句排除）
      name: "4 A-lite 轮终残留（running + result 在场 + stopReason='completed'）",
      rec: makeRecord('running', { result: '(redacted)', stopReason: 'completed' }),
      occupied: false,
    },
    {
      // 形态 5：轮终完成（U4 翻边后轮终权威形态；[modeless 波4] 旧 chat/one-shot/
      // legacy 缺省三行随 chatMode 字段消亡合并归一）
      name: '5 轮终完成（idle + result + completed）',
      rec: makeRecord('idle', { result: '(redacted)', stopReason: 'completed' }),
      occupied: false,
    },
    {
      // 形态 6：§3.4 第 5 行 重建孤儿（runtime 第五归一 → idle；result=∅ + stopReason=∅）
      name: '6 重建孤儿归一后（idle + result=∅ + stopReason=∅）',
      rec: makeRecord('idle'),
      occupied: false,
    },
    {
      // 形态 7：§3.4 第 7 行 中断收尾（markSettled idle + interrupted 族）
      name: "7 中断收尾（idle + stopReason='interrupted'）",
      rec: makeRecord('idle', { stopReason: 'interrupted' }),
      occupied: false,
    },
    {
      // 形态 8：W4 旧型经 runtime 第五归一（running+resumable=true → idle，无 stopReason）
      name: '8 W4 旧型经第五归一（idle + result=∅ + stopReason=∅——跨重启孤儿纠偏形态）',
      rec: makeRecord('idle'),
      occupied: false,
    },
  ]

  it('⛔门：全矩阵钉住「同 record 同答案」（8 形态 × isOccupied 判据本体）', () => {
    for (const { name, rec, occupied } of MATRIX) {
      expect(isRunningProjection(rec), name).toBe(occupied)
    }
  })

  it('形态表恰好 8 行（D7 全量清单——[modeless 波4] 10 行随 chatMode 维度合并退化）', () => {
    expect(MATRIX).toHaveLength(8)
  })
})

// ── [P1 ⛔实施期门] session 01a09f83 形态 fixture 回放（two-state-convergence U1/D1/D7）──
//
// 门语义：39 条真实 record 形态按修复后严格口径回放 badge 计数 = 0（D1「幽灵 8→0」）。
// 失败处置 = 判据矩阵有形态遗漏，补形态后重跑，禁止放宽断言（D7 门探针降级路径）。
// [modeless 波4] 历史判据对照断言（旧组合判据回放 = 8）随 chatMode 比对维度消亡删除
// ——旧判据含 `chatMode === false` 子句已不可复刻；幽灵根因面（running + result 桥接
// 形态误计入）已被第五归一 + status 子句结构性消灭，对照使命终止。

describe('[P1 门] 01a09f83 fixture 回放（严格口径 badge 计数 = 0）', () => {
  /** 脱敏形态规格 → 最小合法 SubagentRecord（只注形态字段，无任何正文内容） */
  function recordFromSpec(spec: GhostFixtureSpec): SubagentRecord {
    return makeRecord(spec.status, {
      subagentId: spec.aliasId,
      ...(spec.hasResult ? { result: '(redacted)' } : {}),
      ...(spec.stopReason !== undefined ? { stopReason: spec.stopReason } : {}),
    })
  }

  const fixtureRecords: SubagentRecord[] = SESSION_01A09F83_GHOST_FIXTURE.map(recordFromSpec)

  it('fixture 完整性：39 个 record id（8 幽灵 + 29 one-shot 轮终 + 2 中断收尾，与 §2.1 实测分布一致；[modeless 波4] 幽灵/one-shot 区分退化为 aliasId 前缀）', () => {
    expect(SESSION_01A09F83_GHOST_FIXTURE).toHaveLength(39)
    // 37 条轮终（idle + result 在场）+ 2 条中断收尾（无 result）
    expect(SESSION_01A09F83_GHOST_FIXTURE.filter((s) => s.hasResult)).toHaveLength(37)
    expect(SESSION_01A09F83_GHOST_FIXTURE.filter((s) => s.aliasId.startsWith('ghost-chat-'))).toHaveLength(8)
    expect(SESSION_01A09F83_GHOST_FIXTURE.filter((s) => s.aliasId.startsWith('oneshot-done-'))).toHaveLength(29)
    expect(SESSION_01A09F83_GHOST_FIXTURE.filter((s) => s.aliasId.startsWith('idle-interrupted-'))).toHaveLength(2)
  })

  it('⛔门：修复后严格口径回放「真在跑」集合为空（幽灵 8→0；[两视图裁决 2026-09-16] 后计数口径 = isRunningProjection 过滤）', () => {
    expect(fixtureRecords.filter(isRunningProjection)).toEqual([])
  })
})

// ── [subagent-observability u8] wire 契约字段存在性 + 失败红点判据四形态 ──────────
//
// 门语义（§3.3.3⑤）：红点判据消费的 lastRound 必须在 shared SubagentRecord 契约上——
// 缺登记则判据运行恒 undefined、红点恒绿（「失败显示成功绿」自警示形态）。编译期探针
// 挡 shared 侧删字段/改形状；运行时断言是探针的消费点。红点判据测试的数据全部自 shared
// 类型构造（makeRecord 的 Partial<SubagentRecord> 上下文 + 判别联合检查）——mock 自造
// 字段（拼错键名/词表外 kind）= 编译红，结构性排除「mock 假绿」。

/** 编译期探针①：lastRound 字段在 shared 契约上且形状 ≡ SubagentLastRound（含 undefined 缺省） */
type LastRoundWireProbe = SubagentRecord['lastRound'] extends SubagentLastRound | undefined ? true : false
/** 编译期探针②：failure 字段形状 ≡ FailureCause（sdk 权威、shared type-only re-export） */
type LastRoundFailureWireProbe = NonNullable<SubagentRecord['lastRound']>['failure'] extends FailureCause | undefined ? true : false
/** 探针消费点（导出以通过 noUnusedLocals；值恒 true 无运行期语义——类型才承重） */
const LAST_ROUND_WIRE_CONTRACT: LastRoundWireProbe & LastRoundFailureWireProbe = true

describe('[subagent-observability u8] wire 契约字段存在性（§3.3.3⑤）', () => {
  it('SubagentRecord.lastRound（及 lastRound.failure）在 shared 契约上——探针消费点恒 true', () => {
    expect(LAST_ROUND_WIRE_CONTRACT).toBe(true)
  })
})

// [容器扩展点统一 §6.6/U9] 原「失败红点判据四形态 / subagentDotClass 兜底」两段随
// 托盘 subagent 件迁移退役（宿主托盘行删，状态点规则表删除）——四形态 fixture 迁插件
// 侧 interface/gui/tray-widget.ts 单测承载。

// ── 轮收条失败分类展示 helper（SubagentTab 标题栏与任务托盘共用，§3.4 u8）────────

describe('failureCauseLabel / failureCauseToneClass（展示判据 SSOT）', () => {
  it('label = class.kind 点拼（与 run 终局 failedMembers[].cause 序列化同形）', () => {
    expect(failureCauseLabel({ class: 'provider', kind: 'rate_limited', retryable: 'conditional', raw: 'x' })).toBe('provider.rate_limited')
    expect(failureCauseLabel({ class: 'engine', kind: 'engine_crash', retryable: false, raw: 'x' })).toBe('engine.engine_crash')
  })

  it('tone：user.cancelled 中性 dim，其余 danger（红点判据同源二分）', () => {
    expect(failureCauseToneClass({ class: 'user', kind: 'cancelled', retryable: false, raw: 'x' })).toBe('text-neutral-dim opacity-70')
    expect(failureCauseToneClass({ class: 'harness', kind: 'turn_budget_exhausted', retryable: false, raw: 'x' })).toBe('text-danger')
    expect(failureCauseToneClass({ class: 'engine', kind: 'engine_crash', retryable: false, raw: 'x' })).toBe('text-danger')
  })
})

// ═══════════════════════════════════════════════════════════════════
// 源: parseDiff.test.ts —— unified diff 解析纯函数单测。
//
// 覆盖：
// - 标准 patch：文件头跳过 + hunk 头解析 + context/add/del 分类 + 行号推进
// - 多 hunk：行号计数器随 hunk 头重置
// - 空 patch / 非 diff 文本 → 空 hunks
// - 行号连续性（context 推进双计数，add 推进 newNo，del 推进 oldNo）
// - hunk 头省略 count（@@ -1 +1 @@）
// - 'No newline at end of file' meta 行
// - 空行作 context 处理
// ═══════════════════════════════════════════════════════════════════

/** 标准 unified diff 样例（含文件头 + 单 hunk + context/add/del） */
const STANDARD_PATCH = `diff --git a/src/existing.ts b/src/existing.ts
index 111..222 100644
--- a/src/existing.ts
+++ b/src/existing.ts
@@ -1,3 +1,5 @@
 line1
+new line
 line2
+added line`

describe('parseDiff', () => {
  it('空 patch → 空 hunks', () => {
    expect(parseDiff('')).toEqual({ hunks: [] })
  })

  it('非 diff 文本（无 hunk 头）→ 空 hunks', () => {
    expect(parseDiff('just some text\nno diff here')).toEqual({ hunks: [] })
  })

  it('标准 patch：解析单 hunk 的行分类与行号', () => {
    const { hunks } = parseDiff(STANDARD_PATCH)
    expect(hunks).toHaveLength(1)
    const h = hunks[0]
    expect(h.oldStart).toBe(1)
    expect(h.newStart).toBe(1)

    // hunk 内行序列：hunk头 + context + add + context + add
    expect(h.lines).toHaveLength(5)
    const [h0, h1, h2, h3, h4] = h.lines

    expect(h0.type).toBe('hunk')
    expect(h0.content).toContain('@@ -1,3 +1,5 @@')

    // line1（context）：双行号推进
    expect(h1).toMatchObject({ type: 'context', oldNo: 1, newNo: 1, content: 'line1' })
    // +new line（add）：仅 newNo
    expect(h2).toMatchObject({ type: 'add', newNo: 2, content: 'new line' })
    expect(h2.oldNo).toBeUndefined()
    // line2（context）：双行号推进
    expect(h3).toMatchObject({ type: 'context', oldNo: 2, newNo: 3, content: 'line2' })
    // +added line（add）
    expect(h4).toMatchObject({ type: 'add', newNo: 4, content: 'added line' })
  })

  it('del 行仅推进 oldNo', () => {
    const patch = `--- a/f.txt
+++ b/f.txt
@@ -1,2 +1 @@
-removed
 keep`
    const { hunks } = parseDiff(patch)
    const lines = hunks[0].lines
    // hunk头 + del + context
    expect(lines[1]).toMatchObject({ type: 'del', oldNo: 1, content: 'removed' })
    expect(lines[1].newNo).toBeUndefined()
    expect(lines[2]).toMatchObject({ type: 'context', oldNo: 2, newNo: 1, content: 'keep' })
  })

  it('多 hunk：行号计数器随各 hunk 头重置', () => {
    const patch = `--- a/f
+++ b/f
@@ -1,1 +1,1 @@
 a
@@ -10,1 +20,1 @@
 b`
    const { hunks } = parseDiff(patch)
    expect(hunks).toHaveLength(2)
    expect(hunks[0].oldStart).toBe(1)
    expect(hunks[0].newStart).toBe(1)
    expect(hunks[1].oldStart).toBe(10)
    expect(hunks[1].newStart).toBe(20)
  })

  it('hunk 头省略 count（@@ -1 +1 @@）', () => {
    const patch = `--- a/f
+++ b/f
@@ -5 +5 @@
 x`
    const { hunks } = parseDiff(patch)
    expect(hunks[0].oldStart).toBe(5)
    expect(hunks[0].newStart).toBe(5)
  })

  it("'\\ No newline at end of file' 归为 meta", () => {
    const patch = `--- a/f
+++ b/f
@@ -1,1 +1,1 @@
 x
\\ No newline at end of file`
    const lines = parseDiff(patch).hunks[0].lines
    const meta = lines[lines.length - 1]
    expect(meta.type).toBe('meta')
    expect(meta.content).toBe('\\ No newline at end of file')
  })

  it('hunk 内空行作 context 处理', () => {
    const patch = `--- a/f
+++ b/f
@@ -1,2 +1,3 @@
 a

b`
    const { hunks } = parseDiff(patch)
    const lines = hunks[0].lines
    // hunk头 + context(a) + context(空行) + context(b)
    expect(lines[2]).toMatchObject({ type: 'context', content: '' })
  })

  it('文件头 meta 行被跳过（不进 hunks）', () => {
    const patch = `diff --git a/x b/x
index 111..222 100644
--- a/x
+++ b/x
@@ -1,1 +1,1 @@
 x`
    const { hunks } = parseDiff(patch)
    // 文件头 4 行不进任何 hunk
    const allTypes = hunks.flatMap((h) => h.lines.map((l) => l.type))
    expect(allTypes).not.toContain('meta')
    expect(hunks[0].lines[0].type).toBe('hunk')
  })
})

describe('diffCharsLCS', () => {
  it('完全相同 → 单个 normal segment', () => {
    expect(diffCharsLCS('hello', 'hello')).toEqual([{ text: 'hello', kind: 'normal' }])
  })

  it('a 空 → 单个 add segment', () => {
    expect(diffCharsLCS('', 'abc')).toEqual([{ text: 'abc', kind: 'add' }])
  })

  it('b 空 → 单个 del segment', () => {
    expect(diffCharsLCS('abc', '')).toEqual([{ text: 'abc', kind: 'del' }])
  })

  it('完全不同 → del 段 + add 段', () => {
    const segs = diffCharsLCS('abc', 'qrs')
    expect(segs).toHaveLength(2)
    expect(segs[0]).toEqual({ text: 'abc', kind: 'del' })
    expect(segs[1]).toEqual({ text: 'qrs', kind: 'add' })
  })

  it('单字符差异：前缀相同 + 中间单字符改动 + 后缀相同', () => {
    // "const x = 1" → "const y = 1"，仅中间 x→y 不同
    const segs = diffCharsLCS('const x = 1', 'const y = 1')
    // 期望：normal("const ") + del("x") + add("y") + normal(" = 1")
    expect(segs.map((s) => ({ text: s.text, kind: s.kind }))).toEqual([
      { text: 'const ', kind: 'normal' },
      { text: 'x', kind: 'del' },
      { text: 'y', kind: 'add' },
      { text: ' = 1', kind: 'normal' },
    ])
  })

  it('前缀变化：开头不同 + 后缀相同', () => {
    const segs = diffCharsLCS('fooBar', 'bazBar')
    expect(segs).toEqual([
      { text: 'foo', kind: 'del' },
      { text: 'baz', kind: 'add' },
      { text: 'Bar', kind: 'normal' },
    ])
  })

  it('后缀变化：前缀相同 + 结尾不同', () => {
    const segs = diffCharsLCS('getValue', 'getValues')
    expect(segs).toEqual([
      { text: 'getValue', kind: 'normal' },
      { text: 's', kind: 'add' },
    ])
  })

  it('纯新增行（a 是 b 的前缀）', () => {
    const segs = diffCharsLCS('const x', 'const x = 1')
    expect(segs).toEqual([
      { text: 'const x', kind: 'normal' },
      { text: ' = 1', kind: 'add' },
    ])
  })

  it('Unicode 字符按 code point 拆分（emoji 不被拆成代理对）', () => {
    const segs = diffCharsLCS('a🎉b', 'a🎊b')
    // emoji 各占一个 segment 字符，不被拆成两个 UTF-16 code unit
    expect(segs).toEqual([
      { text: 'a', kind: 'normal' },
      { text: '🎉', kind: 'del' },
      { text: '🎊', kind: 'add' },
      { text: 'b', kind: 'normal' },
    ])
  })

  it('超长行（合计 > 1000 字符）退化为整行级，不跑 O(m×n) DP', () => {
    // 两段 600 字符的行（合计 1200 > 1000），应退化为 del + add 整行
    const longA = 'a'.repeat(600)
    const longB = 'b'.repeat(600)
    const segs = diffCharsLCS(longA, longB)
    expect(segs).toHaveLength(2)
    expect(segs[0]).toEqual({ text: longA, kind: 'del' })
    expect(segs[1]).toEqual({ text: longB, kind: 'add' })
  })
})

describe('computeInlineDiff', () => {
  /** 构造 hunk 的辅助函数 */
  function makeHunk(lines: { type: 'context' | 'add' | 'del' | 'hunk'; content: string; oldNo?: number; newNo?: number }[]): DiffHunk {
    return { oldStart: 1, newStart: 1, lines: lines.map((l) => ({ ...l })) }
  }

  it('del+add 配对：双方都写回 segments', () => {
    const hunk = makeHunk([
      { type: 'del', content: 'const x = 1', oldNo: 1 },
      { type: 'add', content: 'const y = 1', newNo: 1 },
    ])
    computeInlineDiff(hunk)
    const [delLine, addLine] = hunk.lines

    // del 行 segments：normal + del + normal（无 add 片段）
    expect(delLine.segments).toBeDefined()
    expect(delLine.segments!.map((s) => s.kind)).not.toContain('add')
    expect(delLine.segments).toEqual([
      { text: 'const ', kind: 'normal' },
      { text: 'x', kind: 'del' },
      { text: ' = 1', kind: 'normal' },
    ])

    // add 行 segments：normal + add + normal（无 del 片段）
    expect(addLine.segments).toBeDefined()
    expect(addLine.segments!.map((s) => s.kind)).not.toContain('del')
    expect(addLine.segments).toEqual([
      { text: 'const ', kind: 'normal' },
      { text: 'y', kind: 'add' },
      { text: ' = 1', kind: 'normal' },
    ])
  })

  it('未配对的行（del 块后无 add 块）无 segments', () => {
    const hunk = makeHunk([
      { type: 'del', content: 'removed line', oldNo: 1 },
      { type: 'context', content: 'unchanged', oldNo: 2, newNo: 1 },
    ])
    computeInlineDiff(hunk)
    // del 行后是 context 不是 add，不配对
    expect(hunk.lines[0].segments).toBeUndefined()
  })

  it('多行配对取较小行数：2 del + 1 add → 仅第一对配对', () => {
    const hunk = makeHunk([
      { type: 'del', content: 'line1 old', oldNo: 1 },
      { type: 'del', content: 'line2 old', oldNo: 2 },
      { type: 'add', content: 'line1 new', newNo: 1 },
    ])
    computeInlineDiff(hunk)
    expect(hunk.lines[0].segments).toBeDefined() // del[0] 配对 add[0]
    expect(hunk.lines[1].segments).toBeUndefined() // del[1] 无配对
    expect(hunk.lines[2].segments).toBeDefined() // add[0] 配对 del[0]
  })

  it('context 行不产生 segments', () => {
    const hunk = makeHunk([
      { type: 'context', content: 'same', oldNo: 1, newNo: 1 },
      { type: 'del', content: 'old', oldNo: 2 },
      { type: 'add', content: 'new', newNo: 2 },
      { type: 'context', content: 'same2', oldNo: 3, newNo: 3 },
    ])
    computeInlineDiff(hunk)
    expect(hunk.lines[0].segments).toBeUndefined() // context
    expect(hunk.lines[3].segments).toBeUndefined() // context
    expect(hunk.lines[1].segments).toBeDefined() // del 配对
    expect(hunk.lines[2].segments).toBeDefined() // add 配对
  })

  it('完全相同的 del+add 行 → segments 全 normal', () => {
    const hunk = makeHunk([
      { type: 'del', content: 'same content', oldNo: 1 },
      { type: 'add', content: 'same content', newNo: 1 },
    ])
    computeInlineDiff(hunk)
    expect(hunk.lines[0].segments).toEqual([{ text: 'same content', kind: 'normal' }])
    expect(hunk.lines[1].segments).toEqual([{ text: 'same content', kind: 'normal' }])
  })
})

describe('parseDiff 集成：字符级 diff', () => {
  it('parseDiff 返回的 hunks 中 del+add 行有 segments', () => {
    const patch = `--- a/f.txt
+++ b/f.txt
@@ -1,2 +1,2 @@
-const x = 1
+const y = 1
 keep`
    const { hunks } = parseDiff(patch)
    const lines = hunks[0].lines
    // hunk头 + del + add + context
    expect(lines[1].type).toBe('del')
    expect(lines[2].type).toBe('add')
    expect(lines[1].segments).toBeDefined()
    expect(lines[2].segments).toBeDefined()
    // del 行含 del 片段
    expect(lines[1].segments!.some((s) => s.kind === 'del')).toBe(true)
    // add 行含 add 片段
    expect(lines[2].segments!.some((s) => s.kind === 'add')).toBe(true)
  })
})
