// dir-browser 导航状态机单测（remote-host-parity MD2/MD3 逻辑面）。
//
// 锁定契约：
// - 纯路径工具：normalizePath/parentOf/crumbsOf/expandInputPath（~ 原样放行——运行时
//   展开，客户端伪展开成绝对路径是错误语义）/sortEntries（目录先、隐藏沉底、名字序）；
// - 状态机：open 首发导航（idle 才发）、seq 守卫丢弃迟到旧回包（并发导航后发为准）、
//   四相位（loading/ready/error/empty 由 entries 派生）、错误码透传（runtime FileError
//   五码镜像）、selectedPath 仅 ready 相位非空（失败态不产出 cwd——MD1 回填前提）、
//   upDisabled 根目录禁用、retry 重发原路径、goUp 回父目录、quick 源失败静默隐藏；
// - 复位：reset 后回 idle 且在途回包作废。
//
// mock 策略：DirBrowserDeps 注入面（dir-browser.ts 显式依赖参数）——不触 core transport，
// 零连接态依赖（纯进程内驱动）。
import { describe, expect, it, vi } from 'vitest'
import {
  baseNameOf,
  crumbsOf,
  createDirBrowserNav,
  errorCodeOf,
  expandInputPath,
  normalizePath,
  parentOf,
  sortEntries,
  type DirBrowserDeps,
} from '../dir-browser'

function makeDeps(overrides: Partial<DirBrowserDeps> = {}) {
  return {
    listDir: vi.fn(async (path: string) => ({ path, entries: [], truncated: false })) as never,
    defaultSessionDir: vi.fn(async () => '/srv/ws') as never,
    listRecent: vi.fn(async () => [{ cwd: '/srv/ws/a' }, { cwd: '/srv/ws/b' }]) as never,
    ...overrides,
  }
}

/** 逐 tick 排空微任务（seq 守卫用受控 resolve 时再 flush） */
async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('纯路径工具', () => {
  it('normalizePath：去空段/. 段、.. 弹栈、恒以 / 开头', () => {
    expect(normalizePath('/a//b/./c')).toBe('/a/b/c')
    expect(normalizePath('/a/b/../c')).toBe('/a/c')
    expect(normalizePath('')).toBe('/')
    expect(normalizePath('/')).toBe('/')
  })

  it('parentOf：父目录；根的父 = 自身；尾斜杠容忍', () => {
    expect(parentOf('/a/b/c')).toBe('/a/b')
    expect(parentOf('/a')).toBe('/')
    expect(parentOf('/')).toBe('/')
    expect(parentOf('/a/b/')).toBe('/a')
  })

  it('crumbsOf：root 段 + 逐级累积绝对路径，末段 current', () => {
    const segs = crumbsOf('/a/b')
    expect(segs.map((s) => s.path)).toEqual(['/', '/a', '/a/b'])
    expect(segs.map((s) => s.name)).toEqual(['/', 'a', 'b'])
    expect(segs[0].current).toBe(false)
    expect(segs[2].current).toBe(true)
    expect(crumbsOf('/').every((s) => !s.current || s.path === '/')).toBe(true)
    expect(crumbsOf('/').find((s) => s.current)?.path).toBe('/')
  })

  it('expandInputPath：~ 与 ~/x 原样放行（运行时展开，禁本地伪展开）', () => {
    expect(expandInputPath('~', '/w')).toBe('~')
    expect(expandInputPath('~/projects', '/w')).toBe('~/projects')
    expect(expandInputPath('  ~  ', '/w')).toBe('~')
  })

  it('expandInputPath：绝对路径归一；相对输入按当前目录解析；空串 null', () => {
    expect(expandInputPath('/a//b/../c', '/w')).toBe('/a/c')
    expect(expandInputPath('sub', '/w/current')).toBe('/w/current/sub')
    expect(expandInputPath('sub', '/')).toBe('/sub')
    expect(expandInputPath('  ', '/w')).toBeNull()
    expect(expandInputPath('', '/w')).toBeNull()
  })

  it('sortEntries：目录先于文件、隐藏条目沉底、同组内名字序', () => {
    const sorted = sortEntries([
      { name: 'zed', type: 'dir' },
      { name: '.hidden', type: 'dir' },
      { name: 'alpha.txt', type: 'file' },
      { name: 'beta', type: 'dir' },
      { name: '.config', type: 'dir' },
    ])
    expect(sorted.map((e) => e.name)).toEqual(['beta', 'zed', '.config', '.hidden', 'alpha.txt'])
  })

  it('baseNameOf：末段；根恒 /', () => {
    expect(baseNameOf('/a/b/c')).toBe('c')
    expect(baseNameOf('/')).toBe('/')
    expect(baseNameOf('/a/')).toBe('a')
  })

  it('errorCodeOf：契约五码透传；未知/缺失码兜底 read_failed', () => {
    expect(errorCodeOf({ code: 'permission_denied' })).toBe('permission_denied')
    expect(errorCodeOf({ code: 'not_found' })).toBe('not_found')
    expect(errorCodeOf({ code: 'invalid_path' })).toBe('invalid_path')
    expect(errorCodeOf({ code: 'not_a_directory' })).toBe('not_a_directory')
    expect(errorCodeOf({ code: 'read_failed' })).toBe('read_failed')
    expect(errorCodeOf(new Error('boom'))).toBe('read_failed')
    expect(errorCodeOf({ code: 'unknown_x' })).toBe('read_failed')
    expect(errorCodeOf(null)).toBe('read_failed')
  })
})

describe('导航状态机（createDirBrowserNav）', () => {
  it('open 首发导航：ensureStarted 发 ~ 且只发一次（重开保持位置）', async () => {
    const deps = makeDeps({ listDir: vi.fn(async () => ({ path: '/Users/u', entries: [{ name: 'w', type: 'dir' as const }], truncated: false })) as never })
    const nav = createDirBrowserNav(deps)
    expect(nav.phase.value).toBe('idle')
    nav.ensureStarted()
    expect(deps.listDir).toHaveBeenCalledTimes(1)
    expect(deps.listDir).toHaveBeenCalledWith('~')
    await flush()
    expect(nav.phase.value).toBe('ready')
    // currentPath 以回包 result.path 为准（~ 已展开为绝对路径）
    expect(nav.currentPath.value).toBe('/Users/u')
    expect(nav.entries.value.map((e) => e.name)).toEqual(['w'])

    nav.ensureStarted() // 非 idle：不发第二次
    expect(deps.listDir).toHaveBeenCalledTimes(1)
  })

  it('seq 守卫：慢的旧导航回包被丢弃，后发导航裁决终态', async () => {
    let resolveA: (v: { path: string; entries: never[]; truncated: boolean }) => void = () => {}
    const deps = makeDeps({
      listDir: vi.fn((p: string) =>
        p === '/slow'
          ? new Promise((resolve) => {
              resolveA = resolve
            })
          : Promise.resolve({ path: p, entries: [{ name: 'fast', type: 'dir' as const }], truncated: false }),
      ) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/slow')
    await flush()
    expect(nav.phase.value).toBe('loading')
    nav.navigate('/fast') // 后发（seq=2）
    await flush()
    expect(nav.phase.value).toBe('ready')
    expect(nav.currentPath.value).toBe('/fast')
    resolveA({ path: '/slow', entries: [], truncated: false }) // 迟到旧回包
    await flush()
    // 旧 seq 被 guard 丢弃：终态仍是 fast
    expect(nav.phase.value).toBe('ready')
    expect(nav.currentPath.value).toBe('/fast')
    expect(nav.entries.value.map((e) => e.name)).toEqual(['fast'])
  })

  it('错误相位：code 透传 + selectedPath 恒空（失败态不产出 cwd）+ retry 重发原路径', async () => {
    const deps = makeDeps({
      listDir: vi.fn((p: string) =>
        p === '/locked'
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'permission_denied' }))
          : Promise.resolve({ path: p, entries: [], truncated: false }),
      ) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/locked')
    await flush()
    expect(nav.phase.value).toBe('error')
    expect(nav.errorCode.value).toBe('permission_denied')
    expect(nav.errorPath.value).toBe('/locked')
    expect(nav.selectedPath.value).toBe('')

    nav.retry()
    await flush()
    expect(deps.listDir).toHaveBeenLastCalledWith('/locked')
    // 恢复后（同路径再成功——mock 仍拒；用另一路径验证恢复链）
    const nav2 = createDirBrowserNav(
      makeDeps({ listDir: vi.fn(async (p: string) => ({ path: p, entries: [], truncated: false })) as never }),
    )
    nav2.navigate('/ok')
    await flush()
    expect(nav2.phase.value).toBe('ready')
    expect(nav2.selectedPath.value).toBe('/ok')
  })

  it('向上/根禁用：根目录 upDisabled；goUp 回父目录', async () => {
    const deps = makeDeps({ listDir: vi.fn(async (p: string) => ({ path: p, entries: [], truncated: false })) as never })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/a/b')
    await flush()
    expect(nav.upDisabled.value).toBe(false)
    nav.goUp()
    await flush()
    expect(nav.currentPath.value).toBe('/a')
    nav.goUp()
    await flush()
    expect(nav.currentPath.value).toBe('/')
    expect(nav.upDisabled.value).toBe(true)
    // 根上再点（UI 层按钮已 disabled 不再触达；状态机层契约 = parentOf('/') 恒 '/'，
    // goUp 根→根是重复导航同路径的幂等无害形态，根禁用由按钮 disabled 承担）
    nav.goUp()
    await flush()
    expect(nav.currentPath.value).toBe('/')
  })

  it('empty 相位：ready 且 entries 空由 isEmptyReady 派生（消费方模板判据）', async () => {
    const deps = makeDeps({ listDir: vi.fn(async (p: string) => ({ path: p, entries: [], truncated: false })) as never })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/tmp-empty')
    await flush()
    expect(nav.phase.value).toBe('ready')
    expect(nav.entries.value).toEqual([])
    expect(nav.selectedPath.value).toBe('/tmp-empty') // 空目录仍可确认（选中=当前所在目录）
  })

  it('truncated 透传（runtime 截断事实直达，客户端不重算）', async () => {
    const deps = makeDeps({
      listDir: vi.fn(async (p: string) => ({ path: p, entries: [{ name: 'a', type: 'dir' as const }], truncated: true })) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/big')
    await flush()
    expect(nav.truncated.value).toBe(true)
  })

  it('quick 源：成功补齐默认目录 + 最近（去重、上限 2）；失败静默隐藏对应 chip', async () => {
    const okDeps = makeDeps()
    const nav = createDirBrowserNav(okDeps)
    expect(nav.quickRows.value.map((q) => q.kind)).toEqual(['home'])
    nav.ensureStarted()
    await flush()
    const kinds = nav.quickRows.value.map((q) => q.kind)
    expect(kinds).toEqual(['home', 'defaultDir', 'recent', 'recent'])
    expect(nav.quickRows.value[2].label).toBe('a') // recent 文案 = basename
    expect(nav.quickRows.value[3].path).toBe('/srv/ws/b')

    const failDeps = makeDeps({
      defaultSessionDir: vi.fn(async () => {
        throw new Error('rpc down')
      }) as never,
      listRecent: vi.fn(async () => {
        throw new Error('rpc down')
      }) as never,
    })
    const nav2 = createDirBrowserNav(failDeps)
    nav2.ensureStarted()
    await flush()
    expect(nav2.quickRows.value.map((q) => q.kind)).toEqual(['home']) // 辅助流降级：只留主目录
  })

  it('defaultSessionDir 空串（runtime ensure 失败契约）→ 默认目录 chip 隐藏', async () => {
    const deps = makeDeps({ defaultSessionDir: vi.fn(async () => '') as never })
    const nav = createDirBrowserNav(deps)
    nav.ensureStarted()
    await flush()
    expect(nav.quickRows.value.map((q) => q.kind)).toEqual(['home', 'recent', 'recent'])
  })

  it('reset：回 idle、在途回包作废、下次 ensureStarted 重新首发', async () => {
    let resolvePending: (v: { path: string; entries: never[]; truncated: boolean }) => void = () => {}
    const deps = makeDeps({
      listDir: vi.fn((p: string) =>
        p === '~'
          ? Promise.resolve({ path: '/Users/u', entries: [], truncated: false })
          : new Promise((resolve) => {
              resolvePending = resolve
            }),
      ) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.ensureStarted()
    await flush()
    expect(nav.currentPath.value).toBe('/Users/u')
    nav.navigate('/pending')
    nav.reset()
    resolvePending({ path: '/pending', entries: [], truncated: false })
    await flush()
    expect(nav.phase.value).toBe('idle')
    expect(nav.currentPath.value).toBe('')
    nav.ensureStarted()
    expect(deps.listDir).toHaveBeenLastCalledWith('~')
  })
})
