/** @real-impl src/infra/fs-executor.ts, src/infra/system/cwd-watcher.ts, src/infra/system/output-file-watcher.ts, src/services/file-error.ts, src/services/file-service.ts */
/**
 * 实时刷新 watcher / 读路径的真实文件系统集成测试（TAIJI_TEST_INTEGRATION 门控）。
 *
 * 覆盖（api.md 新测试登记清单 / prune-attacks card05 P2-3 · P2-5 / card07 P3-5）：
 * - CwdWatcher 真实 fs.watch：文件写入 → 帧；排除目录（node_modules）不进帧
 * - CwdWatcher worktree 布局（P2-5）：临时 git 仓 + git worktree add，`.git` 是 gitfile，
 *   纯索引操作（git add）写 cwd 之外 gitdir → 帧含 `.git/index`（readWorktreeGitDir 真实路径）
 * - OutputFileWatcher 真实 fs.watch：追加 → 帧；文件被删 / 置换为 FIFO（P2-3）→ 发一帧后
 *   拆 watcher + warn（非普通文件措辞）
 * - FileService.readFile FIFO 置换（P2-3）：立即 reject FileError('read_failed')，不挂起
 *
 * 门控：整文件 describe.skipIf(!INTEGRATION_TESTS_ENABLED)（TAIJI_TEST_INTEGRATION=1 真跑）；
 * 同时登记在 test-guard/integration-fs-pool.json（mkdtemp 闭包判据，门控关闭时各 project
 * 不收集该文件）。临时目录一律 mkdtempSync(join(tmpdir(), …))，用例自建自删。
 *
 * 运行：TAIJI_TEST_INTEGRATION=1 pnpm --filter @taiji/runtime exec vitest run src/services/__tests__/file-live-fs.integration.test.ts
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTEGRATION_TESTS_ENABLED } from '../../../../../test-guard/integration-gate.ts'
import { CwdWatcher, readWorktreeGitDir } from '../../infra/system/cwd-watcher.js'
import { OutputFileWatcher } from '../../infra/system/output-file-watcher.js'
import { FsExecutor } from '../../infra/fs-executor.js'
import { FileService } from '../file-service.js'
import { FileError } from '../file-error.js'

/** 条件轮询（先查条件再让出；20ms < 盲等检查阈值 50ms，非固定 sleep 断言） */
async function waitFor(pred: () => boolean, what: string, budgetMs = 4000): Promise<void> {
  const deadline = Date.now() + budgetMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor: ${what} 未在 ${budgetMs}ms 内达成`)
    await new Promise<void>((r) => setTimeout(r, 20))
  }
}

/** 重注入式等待：每轮先查条件，未达则重做触发动作（fs.watch 挂载完成前的事件会丢，重注入消除该窗口） */
async function waitForAction(pred: () => boolean, action: () => void, what: string, budgetMs = 4000): Promise<void> {
  const deadline = Date.now() + budgetMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitForAction: ${what} 未在 ${budgetMs}ms 内达成`)
    action()
    await new Promise<void>((r) => setTimeout(r, 20))
  }
}

function mkfifo(path: string): boolean {
  if (process.platform === 'win32') return false
  return spawnSync('mkfifo', [path], { encoding: 'utf8' }).status === 0
}

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'taiji-file-live-fs-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)('file-live 真实 fs 集成（门控）', () => {
  it('CwdWatcher 真实 fs.watch：文件写入成帧；排除目录（node_modules）不进帧', async () => {
    const dir = join(root, 'cwd-basic')
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    mkdirSync(join(dir, 'src'), { recursive: true })
    const frames: Array<{ changes: Array<{ path: string }> }> = []
    const w = new CwdWatcher({ onCwdChanged: (frame) => frames.push({ changes: frame.changes }) })
    try {
      w.observe('s1', dir)
      writeFileSync(join(dir, 'node_modules', 'x.js'), '1\n')
      writeFileSync(join(dir, 'src', 'a.ts'), '1\n')
      await waitFor(() => frames.some((f) => f.changes.some((c) => c.path === 'src/a.ts')), 'cwd 文件事件成帧')
      expect(frames.flatMap((f) => f.changes.map((c) => c.path))).not.toContain('node_modules/x.js')
    } finally {
      w.dispose()
    }
  })

  it('CwdWatcher worktree 布局：.git 是 gitfile，git add 写 cwd 外 gitdir → 帧含 .git/index（P2-5）', async () => {
    const repo = join(root, 'main-repo')
    mkdirSync(repo)
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    }
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
    git(repo, 'init', '-q', '.')
    writeFileSync(join(repo, 'a.txt'), 'a1\n')
    git(repo, 'add', 'a.txt')
    git(repo, 'commit', '-qm', 'i')

    const wt = join(root, 'wt-cwd')
    git(repo, 'worktree', 'add', '-q', '-b', 'wtb', wt)
    // 默认解析器（readWorktreeGitDir）真实路径：gitdir 落在 main repo 的 .git/worktrees/<name>
    const gitDir = readWorktreeGitDir(wt)
    expect(gitDir).not.toBeNull()
    expect(realpathSync(gitDir as string).startsWith(join(realpathSync(repo), '.git', 'worktrees'))).toBe(true)

    const frames: Array<{ changes: Array<{ path: string }> }> = []
    const w = new CwdWatcher({ onCwdChanged: (frame) => frames.push({ changes: frame.changes }) })
    try {
      w.observe('s-wt', wt)
      // 重注入式等待（fs.watch 挂载完成前的事件会丢，同本文件其余用例）：每次重写工作树文件再 add，
      // 保证 index 内容真的变化、git 必然重写 index
      let n = 1
      await waitForAction(
        () => frames.some((f) => f.changes.some((c) => c.path === '.git/index')),
        () => {
          writeFileSync(join(wt, 'a.txt'), `a${++n}\n`)
          git(wt, 'add', 'a.txt')
        },
        'worktree git add 产出的 .git/index 帧',
      )
    } finally {
      w.dispose()
    }
  })

  it('OutputFileWatcher 真实 fs.watch：追加成帧；文件被删发一帧后拆 watcher（B6）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const outFile = join(root, 'task.log')
    writeFileSync(outFile, 'line1\n')
    const frames: Array<{ sid: string; tid: string }> = []
    const w = new OutputFileWatcher({ onOutputChanged: (sid, tid) => frames.push({ sid, tid }) })
    try {
      expect(w.watch('s1', 't1', outFile)).toBe(true)
      // 重注入式追加（fs.watch 挂载完成前的事件不可靠）：先确认观测已活跃
      await waitForAction(() => frames.length >= 1, () => appendFileSync(outFile, 'line2\n'), '追加成帧')
      unlinkSync(outFile)
      await waitFor(() => !w.isWatching('s1', 't1'), '删除后拆 watcher')
      expect(frames.length).toBeGreaterThanOrEqual(2)
      expect(warn.mock.calls.some((c) => String(c[0]).includes('output file missing'))).toBe(true)
    } finally {
      w.dispose()
      warn.mockRestore()
    }
  })

  it('OutputFileWatcher 输出文件被置换为 FIFO（P2-3）：发一帧后按非普通文件拆 watcher + warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const outFile = join(root, 'task-fifo.log')
    writeFileSync(outFile, 'line1\n')
    const frames: Array<{ sid: string; tid: string }> = []
    const w = new OutputFileWatcher({ onOutputChanged: (sid, tid) => frames.push({ sid, tid }) })
    try {
      expect(w.watch('s1', 't1', outFile)).toBe(true)
      // 先重注入式追加确认观测已活跃（挂载完成前的事件会丢）
      await waitForAction(() => frames.length >= 1, () => appendFileSync(outFile, 'line1\n'), '追加成帧')
      unlinkSync(outFile)
      if (!mkfifo(outFile)) return
      await waitFor(() => !w.isWatching('s1', 't1'), 'FIFO 置换后拆 watcher')
      expect(frames.length).toBeGreaterThanOrEqual(1)
      expect(warn.mock.calls.some((c) => String(c[0]).includes('not a regular file'))).toBe(true)
    } finally {
      w.dispose()
      warn.mockRestore()
    }
  })

  it('FileService.readFile 对 FIFO 立即拒绝 FileError(read_failed)，不挂起（P2-3）', async () => {
    const dir = join(root, 'fifo-cwd')
    mkdirSync(dir)
    const pipe = join(dir, 'pipe.txt')
    if (!mkfifo(pipe)) return
    const svc = new FileService({
      executor: new FsExecutor(),
      sessionService: { getSummary: (id: string) => ({ id, cwd: dir }) },
    } as unknown as ConstructorParameters<typeof FileService>[0])
    const err = await svc.readFile('s1', 'pipe.txt').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FileError)
    expect((err as FileError).code).toBe('read_failed')
  })
})
