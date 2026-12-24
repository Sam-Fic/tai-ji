/** @real-impl src/infra/fs-executor.ts, src/interfaces.ts, src/services/file-error.ts, src/services/file-service.ts, src/services/ports/file-executor.ts, src/transport/file-message-handler.ts */
import { FsExecutor } from '../../infra/fs-executor.js';
import type { ISessionService } from '../../interfaces.js';
import { FileError } from '../file-error.js';
import { FileService, MAX_SEARCH_RESULTS, type FileServiceOptions } from '../file-service.js';
import type { FsEntry, IFileExecutor } from '../ports/file-executor.js';
import { FileMessageHandler } from '../../transport/file-message-handler.js';
import type { ClientMessage } from '@taiji/shared';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function buildMsg(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


const WS = {} as never

describe('git-file-bundle', () => {
describe('file-service', () => {
describe('FileService · searchFilesInCwd cwd 路 + searchFiles 薄包装等价回归', () => {
  const executor = { listDir: vi.fn(), stat: vi.fn(), readFile: vi.fn() }
  const sessionService = { getSummary: vi.fn() }

  const svc = () =>
    new FileService({
      sessionService: sessionService as unknown as FileServiceOptions['sessionService'],
      executor: executor as unknown as IFileExecutor,
    })

  const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' })

  /** /repo stat 目录命中，其余（.gitignore 等）ENOENT → 空 matcher，不读文件。 */
  const statRepoDir = (p: string): Promise<{ type: 'dir'; size: number; mtimeMs: number }> =>
    p === '/repo' ? Promise.resolve({ type: 'dir', size: 0, mtimeMs: 1 }) : Promise.reject(enoent())

  /** 固定小目录树：顶层 b.ts + src/ + a.ts，src/ 下 x.ts。 */
  const listRepo = async (p: string): Promise<FsEntry[]> => {
    if (p === '/repo') {
      return [
        { name: 'b.ts', type: 'file' },
        { name: 'src', type: 'dir' },
        { name: 'a.ts', type: 'file' },
      ]
    }
    if (p === '/repo/src') return [{ name: 'x.ts', type: 'file' }]
    return []
  }

  beforeEach(() => {
    vi.clearAllMocks()
    sessionService.getSummary.mockReturnValue({ cwd: '/repo' })
  })

  it('cwd 路合法目录：返回扁平 FileNode[]（dir 在前 + name 降序，子目录递归）+ truncated=false', async () => {
    executor.stat.mockImplementation(statRepoDir)
    executor.readFile.mockRejectedValue(enoent())
    executor.listDir.mockImplementation(listRepo)

    const { files, truncated } = await svc().searchFilesInCwd('/repo')

    // sortNodes：dir 在前；同类型 name 降序（x.ts > b.ts > a.ts）
    expect(files.map((n) => n.path)).toEqual(['src', 'src/x.ts', 'b.ts', 'a.ts'])
    expect(files.every((n) => !n.path.startsWith('/'))).toBe(true) // path 相对 cwd，无前导斜杠
    expect(truncated).toBe(false) // 小目录不触发 DoS 上限（D7）
  })

  it('cwd 不存在（stat ENOENT）→ FileError("not_found")，且不进入递归（准入先行）', async () => {
    executor.stat.mockRejectedValue(enoent())

    await expect(svc().searchFilesInCwd('/gone')).rejects.toMatchObject({
      name: 'FileError',
      code: 'not_found',
    })
    expect(executor.listDir).not.toHaveBeenCalled()
  })

  it('cwd 是文件非目录（stat type=file）→ FileError("not_found")', async () => {
    executor.stat.mockResolvedValue({ type: 'file', size: 3, mtimeMs: 1 })

    await expect(svc().searchFilesInCwd('/repo')).rejects.toMatchObject({
      name: 'FileError',
      code: 'not_found',
    })
  })

  it('session 路等价回归：searchFiles("s1") 与 searchFilesInCwd("…cwd") 结果一致（薄包装行为不变）', async () => {
    executor.stat.mockImplementation(statRepoDir)
    executor.readFile.mockRejectedValue(enoent())
    executor.listDir.mockImplementation(listRepo)

    const service = svc()
    const viaSession = await service.searchFiles('s1')
    const viaCwd = await service.searchFilesInCwd('/repo')
    expect(viaSession).toEqual(viaCwd.files)
    expect(viaSession.map((n) => n.path)).toEqual(['src', 'src/x.ts', 'b.ts', 'a.ts'])
  })

  it('session 路回归：session 不存在仍抛 session_not_found（requireCwd 保留在包装层）', async () => {
    sessionService.getSummary.mockReturnValue(undefined)

    await expect(svc().searchFiles('sX')).rejects.toMatchObject({
      name: 'FileError',
      code: 'session_not_found',
    })
  })

  it('session 存在但 cwd 目录已删（stat ENOENT）→ not_found（非 session_not_found，D6 #12）', async () => {
    // beforeEach 已置 getSummary → { cwd: '/repo' }：session 在、目录没了——session 路
    // 照样走 cwd 准入 stat，失败分类为 not_found（错误码语义：目录缺失 ≠ session 缺失）
    executor.stat.mockRejectedValue(enoent())

    await expect(svc().searchFiles('s1')).rejects.toMatchObject({
      name: 'FileError',
      code: 'not_found',
    })
    expect(executor.listDir).not.toHaveBeenCalled()
  })

  it('cwd 归一化（D6 #11）：`~/repo` 与带冗余段的 `/repo/./` 均 stat 归一后路径', async () => {
    const home = homedir()
    const statCalls: string[] = []
    // 归一后根有两形：/repo 与 <home>/repo（~ 展开产物）——都按目录命中
    const statNormalizedRepoDir = (p: string): Promise<{ type: 'dir'; size: number; mtimeMs: number }> =>
      p === '/repo' || p === join(home, 'repo')
        ? Promise.resolve({ type: 'dir', size: 0, mtimeMs: 1 })
        : Promise.reject(enoent())
    executor.stat.mockImplementation((p: string) => {
      statCalls.push(p)
      return statNormalizedRepoDir(p)
    })
    executor.readFile.mockRejectedValue(enoent())
    // ~ 展开后的根走 walk：listDir 把 <home>/repo 前缀映射回 /repo 的同一目录树
    const homeRepoPrefix = `${join(home, 'repo')}/`
    executor.listDir.mockImplementation(async (p: string) =>
      p === join(home, 'repo') ? listRepo('/repo') : listRepo(p.startsWith(homeRepoPrefix) ? p.replace(homeRepoPrefix, '/repo/') : p),
    )

    const { files } = await svc().searchFilesInCwd('~/repo')
    expect(files.map((n) => n.path)).toEqual(['src', 'src/x.ts', 'b.ts', 'a.ts'])
    expect(statCalls[0]).toBe(join(home, 'repo')) // ~ 已展开（executor 收到的全是规范绝对路径）

    statCalls.length = 0
    await svc().searchFilesInCwd('/repo/.')
    expect(statCalls[0]).toBe('/repo') // resolve 归一（尾段冗余剥离）
  })

  it('DoS 上限 5000 截止（D7）：同层还有未收集条目 → files 截在 5000 + truncated=true', async () => {
    // 单层 5001 文件：收集到第 5000 个时 cap 截止、本层还剩 1 条未收集（硬信号）
    executor.stat.mockImplementation(statRepoDir)
    executor.readFile.mockRejectedValue(enoent())
    executor.listDir.mockImplementation(async (p: string) =>
      p === '/repo'
        ? Array.from({ length: MAX_SEARCH_RESULTS + 1 }, (_, i) => ({ name: `f${i}.ts`, type: 'file' }))
        : [],
    )

    const { files, truncated } = await svc().searchFilesInCwd('/repo')

    expect(files).toHaveLength(MAX_SEARCH_RESULTS)
    expect(truncated).toBe(true)
  })

  it('DoS 上限边界（D7）：恰 5000 条全量收集完（自然扫完无剩余）→ truncated=false', async () => {
    executor.stat.mockImplementation(statRepoDir)
    executor.readFile.mockRejectedValue(enoent())
    executor.listDir.mockImplementation(async (p: string) =>
      p === '/repo'
        ? Array.from({ length: MAX_SEARCH_RESULTS }, (_, i) => ({ name: `f${i}.ts`, type: 'file' }))
        : [],
    )

    const { files, truncated } = await svc().searchFilesInCwd('/repo')

    expect(files).toHaveLength(MAX_SEARCH_RESULTS)
    expect(truncated).toBe(false)
  })
})

describe('FileService file.write 骨架 (#14 AC-14)', () => {
  const skeletonExecutor = { listDir: vi.fn(), stat: vi.fn(), readFile: vi.fn() }
  const skeletonSessionService = { getSummary: vi.fn() }

  const skeletonSvc = () =>
    new FileService({
      sessionService: skeletonSessionService as unknown as FileServiceOptions['sessionService'],
      executor: skeletonExecutor as unknown as IFileExecutor,
    })

  beforeEach(() => {
    vi.clearAllMocks()
    // 骨架在抛 not_implemented 前先 requireCwd 校验 session 存在
    skeletonSessionService.getSummary.mockReturnValue({ cwd: '/repo' })
  })

  it('AC-14.1~14.3 createFile/renameFile/deleteFile 均抛 FileError(not_implemented) 且不触达 executor', async () => {
    await expect(skeletonSvc().createFile('s1', 'a.txt', 'hi')).rejects.toMatchObject({
      name: 'FileError',
      code: 'not_implemented',
    })
    await expect(skeletonSvc().renameFile('s1', 'a.txt', 'b.txt')).rejects.toMatchObject({
      code: 'not_implemented',
    })
    await expect(skeletonSvc().deleteFile('s1', 'a.txt')).rejects.toMatchObject({
      code: 'not_implemented',
    })
    expect(skeletonExecutor.listDir).not.toHaveBeenCalled()
    expect(skeletonExecutor.readFile).not.toHaveBeenCalled()
  })
})

describe('file-service-real', () => {
  describe('FileService.readFile real fs', () => {
    let tempDir: string
    let service: FileService

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'file-service-real-'))
      const sessionService: ISessionService = {
        getSummary: vi.fn().mockReturnValue({ cwd: tempDir }),
      } as unknown as ISessionService
      service = new FileService({ sessionService, executor: new FsExecutor() })
    })

    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('E1: cwd 内文件正常读取', async () => {
      const insideFile = join(tempDir, 'inside.md')
      writeFileSync(insideFile, 'inside content')

      const result = await service.readFile('s1', 'inside.md')
      expect(result).toEqual({ content: 'inside content', truncated: false, etag: expect.any(String) })
    })

    it('E2: cwd 外绝对路径 → FileError(out_of_cwd)', async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'file-service-outside-'))
      const outsideFile = join(outsideDir, 'outside.md')
      writeFileSync(outsideFile, 'outside content')

      try {
        await expect(service.readFile('s1', outsideFile)).rejects.toMatchObject({
          name: 'FileError',
          code: 'out_of_cwd',
        })
      } finally {
        rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('E3: cwd 外绝对路径抛出的是 FileError 实例（类型检查）', async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'file-service-outside-'))
      const outsideFile = join(outsideDir, 'outside.md')
      writeFileSync(outsideFile, 'outside content')

      try {
        await expect(service.readFile('s1', outsideFile)).rejects.toBeInstanceOf(FileError)
      } finally {
        rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })

  /**
   * symlink 形态不一致场景（A1 实测回归）：session cwd 是前端/DB 记录的词法形态，
   * pi 子进程 process.cwd() 拼出的目标常是解析后物理形态（macOS /tmp → /private/tmp），
   * 纯词法前缀判定误拒同一物理目录内的文件。守门前两侧 realpath 归一后应放行。
   *
   * 构造：realDir（真实目录）+ linkDir（指向 realDir 的 symlink 别名）互为同一物理目录的
   * 两种形态——与 macOS /tmp vs /private/tmp 机制同构且跨平台确定（macOS 上 tmpdir 自身
   * 还叠加 /var → /private/var 一层，realDir 的 mkdtemp 返回值本身即词法形态）。
   */
  describe('FileService.readFile symlink 形态不一致（realpath 归一守门）', () => {
    let realDir: string
    let linkParent: string
    let linkDir: string

    beforeEach(() => {
      realDir = mkdtempSync(join(tmpdir(), 'file-service-sym-real-'))
      linkParent = mkdtempSync(join(tmpdir(), 'file-service-sym-link-'))
      linkDir = join(linkParent, 'alias')
      symlinkSync(realDir, linkDir, 'dir')
    })

    afterEach(() => {
      for (const dir of [realDir, linkParent]) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    const makeService = (cwd: string): FileService => {
      const sessionService: ISessionService = {
        getSummary: vi.fn().mockReturnValue({ cwd }),
      } as unknown as ISessionService
      return new FileService({ sessionService, executor: new FsExecutor() })
    }

    it('S1: cwd 用别名形态、目标用物理形态（A1 同构）→ 读取成功', async () => {
      writeFileSync(join(realDir, 'plan.md'), 'plan content')
      const result = await makeService(linkDir).readFile('s1', join(realDir, 'plan.md'))
      expect(result).toEqual({ content: 'plan content', truncated: false, etag: expect.any(String) })
    })

    it('S2: 反向——cwd 用物理形态、目标用别名形态 → 读取成功', async () => {
      writeFileSync(join(realDir, 'plan.md'), 'plan content')
      const result = await makeService(realDir).readFile('s1', join(linkDir, 'plan.md'))
      expect(result).toEqual({ content: 'plan content', truncated: false, etag: expect.any(String) })
    })

    it('S3: symlink cwd 下目标真在 cwd 外 → 仍 out_of_cwd', async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'file-service-sym-out-'))
      writeFileSync(join(outsideDir, 'outside.md'), 'outside content')
      try {
        await expect(makeService(linkDir).readFile('s1', join(outsideDir, 'outside.md'))).rejects.toMatchObject({
          name: 'FileError',
          code: 'out_of_cwd',
        })
      } finally {
        rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('S4: 目标不存在（目标侧 realpath 失败退回词法路径）→ 仍 not_found', async () => {
      // A1 同构形态：目标前缀用 realpathSync(realDir) 的物理形态（pi 侧 process.cwd() 拼出
      // /private/tmp/... 的等价物）——realpath(cwd) 归一后与退回词法的目标串同前缀 → 守门通过，
      // not_found 由后续 stat ENOENT 给出。若退词法后误判越界或 realpath 失败抛错，此用例红。
      const physicalDir = realpathSync(realDir)
      await expect(makeService(linkDir).readFile('s1', join(physicalDir, 'missing.md'))).rejects.toMatchObject({
        name: 'FileError',
        code: 'not_found',
      })
    })
  })

  describe('FileService.readFileFromWhitelist symlink 形态不一致', () => {
    let realDir: string
    let linkParent: string
    let linkDir: string

    beforeEach(() => {
      realDir = mkdtempSync(join(tmpdir(), 'file-service-wl-real-'))
      linkParent = mkdtempSync(join(tmpdir(), 'file-service-wl-link-'))
      linkDir = join(linkParent, 'alias')
      symlinkSync(realDir, linkDir, 'dir')
    })

    afterEach(() => {
      for (const dir of [realDir, linkParent]) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    const makeWhitelistService = (allowedReadDirs: string[]): FileService =>
      new FileService({
        sessionService: { getSummary: vi.fn() } as unknown as ISessionService, // 白名单路不触达 sessionService
        executor: new FsExecutor(),
        allowedReadDirs,
      })

    it('W1: 白名单目录用别名形态、目标用物理形态 → 读取成功', async () => {
      writeFileSync(join(realDir, 'SKILL.md'), 'skill body')
      const result = await makeWhitelistService([linkDir]).readFileFromWhitelist(join(realDir, 'SKILL.md'))
      // E5：读层恒带 etag = `${mtimeMs}-${size}`（真 fs 下值动态，形状断言）
      expect(result).toEqual({ content: 'skill body', truncated: false, etag: expect.any(String) })
    })

    it('W2: 白名单外路径 → 仍 out_of_cwd', async () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'file-service-wl-out-'))
      writeFileSync(join(outsideDir, 'outside.md'), 'outside content')
      try {
        await expect(
          makeWhitelistService([linkDir]).readFileFromWhitelist(join(outsideDir, 'outside.md')),
        ).rejects.toMatchObject({ name: 'FileError', code: 'out_of_cwd' })
      } finally {
        rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })
})

});
});

describe('file-read-etag', () => {
  // E5 读链 etag 单测（realtime-file-refresh E5，preview 枝）。mock 型（fake executor，无真实
  // IO）：FileService.readFile / readFileFromWhitelist 的 etag 计算与 notModified 短路 +
  // FileMessageHandler 的 ifNoneMatch 透传与回执字段。etag = `${mtimeMs}-${size}` 双判据
  // （fact-check I-08 / ARG-24 VS Code 同款）。顶层重名标识符按 bundle 惯例加 etag 前缀。
  const etagExecutor = { listDir: vi.fn(), stat: vi.fn(), readFile: vi.fn() }
  const etagSessionService = { getSummary: vi.fn() }
  const ETAG_ALLOWED = ['/home/user/.agents/skills']

  function etagSvc(): FileService {
    return new FileService({
      sessionService: etagSessionService as unknown as FileServiceOptions['sessionService'],
      executor: etagExecutor as unknown as IFileExecutor,
      allowedReadDirs: ETAG_ALLOWED,
    })
  }

  function makeEtagHandler(serviceOver: Record<string, ReturnType<typeof vi.fn>> = {}) {
    const replies: Array<{ id: string; type: string; payload: Record<string, unknown> }> = []
    const errors: Array<{ id: string; type: string; code: string }> = []
    const handler = new FileMessageHandler({
      fileService: serviceOver as unknown as FileService,
      reply: (_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
        replies.push({ id: id ?? '', type, payload: payload as Record<string, unknown> })
      },
      sendError: (_ws: unknown, code: string, _message: string, id: string | undefined) => {
        errors.push({ id: id ?? '', type: 'error', code })
      },
    } as unknown as ConstructorParameters<typeof FileMessageHandler>[0])
    return { replies, errors, handler }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    etagSessionService.getSummary.mockReturnValue({ cwd: '/repo' })
  })

  describe('FileService.readFile etag（E5）', () => {
    it('无 ifNoneMatch → 全量 content + etag = `${mtimeMs}-${size}`（形状向后兼容）', async () => {
      etagExecutor.stat.mockResolvedValueOnce({ type: 'file', size: 100, mtimeMs: 1234.5 })
      etagExecutor.readFile.mockResolvedValueOnce('file content')
      const result = await etagSvc().readFile('s1', 'docs/a.md')
      expect(result).toEqual({ content: 'file content', truncated: false, etag: '1234.5-100' })
      expect(etagExecutor.readFile).toHaveBeenCalledTimes(1)
    })

    it('ifNoneMatch 命中 etag → notModified=true + content 空串 + etag 等于请求值，不执行 readFile（零成本）', async () => {
      etagExecutor.stat.mockResolvedValueOnce({ type: 'file', size: 100, mtimeMs: 1234.5 })
      const result = await etagSvc().readFile('s1', 'docs/a.md', '1234.5-100')
      expect(result).toEqual({ content: '', truncated: false, etag: '1234.5-100', notModified: true })
      expect(etagExecutor.readFile).not.toHaveBeenCalled()
    })

    it('ifNoneMatch 未命中（mtime 变）→ 全量 content + 新 etag', async () => {
      etagExecutor.stat.mockResolvedValueOnce({ type: 'file', size: 100, mtimeMs: 9999 })
      etagExecutor.readFile.mockResolvedValueOnce('new content')
      const result = await etagSvc().readFile('s1', 'docs/a.md', '1234.5-100')
      expect(result).toEqual({ content: 'new content', truncated: false, etag: '9999-100' })
    })

    it('ifNoneMatch 未命中（size 变）→ 全量 content + 新 etag（双判据之 size）', async () => {
      etagExecutor.stat.mockResolvedValueOnce({ type: 'file', size: 200, mtimeMs: 1234.5 })
      etagExecutor.readFile.mockResolvedValueOnce('grew')
      const result = await etagSvc().readFile('s1', 'docs/a.md', '1234.5-100')
      expect(result).toEqual({ content: 'grew', truncated: false, etag: '1234.5-200' })
    })
  })

  describe('FileService.readFileFromWhitelist etag（E5 白名单路径）', () => {
    it('无 ifNoneMatch → 全量 content + etag', async () => {
      etagExecutor.stat.mockResolvedValueOnce({ type: 'file', size: 50, mtimeMs: 42 })
      etagExecutor.readFile.mockResolvedValueOnce('skill body')
      const result = await etagSvc().readFileFromWhitelist('/home/user/.agents/skills/demo/SKILL.md')
      expect(result).toEqual({ content: 'skill body', truncated: false, etag: '42-50' })
    })

    it('ifNoneMatch 命中 → notModified 短路，不执行 readFile', async () => {
      etagExecutor.stat.mockResolvedValueOnce({ type: 'file', size: 50, mtimeMs: 42 })
      const result = await etagSvc().readFileFromWhitelist('/home/user/.agents/skills/demo/SKILL.md', '42-50')
      expect(result).toEqual({ content: '', truncated: false, etag: '42-50', notModified: true })
      expect(etagExecutor.readFile).not.toHaveBeenCalled()
    })
  })

  describe('FileMessageHandler — file.read etag 透传', () => {
    it('带 ifNoneMatch 透传给 service；notModified 回执透传 etag / notModified', async () => {
      const readFile = vi.fn().mockResolvedValue({ content: '', truncated: false, etag: '1-2', notModified: true })
      const { replies, handler } = makeEtagHandler({ readFile })
      await handler.handleFileMessage(buildMsg('file.read', { sessionId: 's1', path: 'x/a.ts', ifNoneMatch: '1-2' }), WS)
      expect(readFile).toHaveBeenCalledWith('s1', 'x/a.ts', '1-2')
      expect(replies[0]?.payload).toMatchObject({ content: '', path: 'x/a.ts', etag: '1-2', notModified: true })
    })

    it('不带 ifNoneMatch → 恒透传 undefined（缺省形态兼容旧 renderer，消费方按可选字段处理）', async () => {
      const readFile = vi.fn().mockResolvedValue({ content: 'hello', truncated: false, etag: '3-4' })
      const { replies, handler } = makeEtagHandler({ readFile })
      await handler.handleFileMessage(buildMsg('file.read', { sessionId: 's1', path: 'x/a.ts' }), WS)
      expect(readFile).toHaveBeenCalledWith('s1', 'x/a.ts', undefined)
      expect(replies[0]?.payload).toMatchObject({ content: 'hello', path: 'x/a.ts', etag: '3-4' })
    })

    it('白名单路（无 sessionId）同样透传 ifNoneMatch 与 etag 回执', async () => {
      const readFileFromWhitelist = vi.fn().mockResolvedValue({ content: '', truncated: false, etag: '5-6', notModified: true })
      const { replies, handler } = makeEtagHandler({ readFileFromWhitelist })
      await handler.handleFileMessage(buildMsg('file.read', { path: '/home/user/.agents/skills/demo/SKILL.md', ifNoneMatch: '5-6' }), WS)
      expect(readFileFromWhitelist).toHaveBeenCalledWith('/home/user/.agents/skills/demo/SKILL.md', '5-6')
      expect(replies[0]?.payload).toMatchObject({ notModified: true, etag: '5-6' })
    })
  })
})
