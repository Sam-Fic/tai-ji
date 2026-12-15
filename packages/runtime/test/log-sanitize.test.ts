/**
 * 日志换行注入防线单测（prune-attacks card04 P4-2，runtime 站点）。
 *
 * 用户可控字符串（cwd / taskId / sessionId）进入 console 日志前经 sanitizeLogValue 压平成
 * 单行——否则含 `\n[file:changed] ...` 的 cwd / taskId 可把一条 warn 拆成两条外观合法的
 * 独立日志行。覆盖 helper 本体 + 两个 call site（CwdWatcher.handleWatchError、
 * BackgroundTaskService.outputWatch 跳过日志）。
 *
 * 运行：cd packages/runtime && npx vitest run test/log-sanitize.test.ts
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { sanitizeLogValue } from '../src/utils/log-sanitize.js'
import { CwdWatcher } from '../src/infra/system/cwd-watcher.js'
import { BackgroundTaskService } from '../src/services/background-task/background-task-service.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('sanitizeLogValue：换行 / 控制字符压平', () => {
  it('\\r \\n \\u2028 \\u2029 与 C0 控制字符 → 空格；普通字符保留', () => {
    expect(sanitizeLogValue('a\nb\rc\u2028d\u2029e\u0000f')).toBe('a b c d e f')
    expect(sanitizeLogValue('/repo/path with space/a.ts')).toBe('/repo/path with space/a.ts')
  })
})

describe('runtime 日志站点压平（P4-2）', () => {
  it('CwdWatcher handleWatchError：cwd 含换行时不拆成多行日志', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mounts: Array<{ fireError: (e: Error) => void }> = []
    const watcher = new CwdWatcher({
      onCwdChanged: () => {},
      readGitDir: () => null,
      watchImpl: ((_cwd: string, _opts: unknown) => {
        const listeners: Record<string, Array<(e: Error) => void>> = {}
        const handle = {
          on(event: string, cb: (e: Error) => void) {
            ;(listeners[event] ??= []).push(cb)
            return handle
          },
          close: () => {},
        }
        mounts.push({ fireError: (e) => listeners.error?.forEach((cb) => cb(e)) })
        return handle
      }) as never,
      scheduleFlush: () => {},
    })
    watcher.observe('s1', '/repo\n[file:changed] forged')
    mounts[0].fireError(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    const msg = String(warn.mock.calls[0]?.[0])
    expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(msg).toContain('/repo [file:changed] forged')
    watcher.dispose()
  })

  it('BackgroundTaskService.outputWatch：客户端 taskId 含换行时不拆成多行日志', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const svc = new BackgroundTaskService({
      onTasksChanged: () => {},
      // 不存在的目录：listTasks 走「目录缺失 → 空表」分支，零真实 fs 写入
      piAgentDir: '/nonexistent-taiji-bg-task-dir',
    })
    const forged = 't1\n[file:changed] forged'
    expect(svc.outputWatch('s1', forged)).toBe(false)
    const msg = String(log.mock.calls[0]?.[0])
    expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(msg).toContain('taskId=t1 [file:changed] forged')
  })
})
