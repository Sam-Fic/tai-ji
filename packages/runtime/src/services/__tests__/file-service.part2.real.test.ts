import { FileError } from '../file-error.js';
import { FileService, type FileServiceOptions } from '../file-service.js';
import type { IFileExecutor } from '../ports/file-executor.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const executor_m3 = { listDir: vi.fn(), stat: vi.fn(), readFile: vi.fn() }


const sessionService_m3 = { getSummary: vi.fn() }


const ALLOWED = ['/home/user/.agents/skills', '/data/agent/skills', '/data/agent/npm']


function svc_m3(): FileService {
  return new FileService({
    sessionService: sessionService_m3 as unknown as FileServiceOptions['sessionService'],
    executor: executor_m3 as unknown as IFileExecutor,
    allowedReadDirs: ALLOWED,
  })
}

describe('git-file-bundle', () => {
describe('file-read-permission', () => {
beforeEach(() => {
  vi.clearAllMocks()
})
describe('FileService.readFileFromWhitelist (#7 BC-3 白名单)', () => {
  it('T6.11 白名单目录内文件可读（~/.agents/skills 下）', async () => {
    executor_m3.stat.mockResolvedValueOnce({ type: 'file', size: 100 })
    executor_m3.readFile.mockResolvedValueOnce('file content')
    const result = await svc_m3().readFileFromWhitelist('/home/user/.agents/skills/my-skill/SKILL.md')
    expect(result.content).toBe('file content')
    expect(result.truncated).toBe(false)
  })

  it('T6.3 白名单外路径 → FileError(out_of_cwd)', async () => {
    await expect(svc_m3().readFileFromWhitelist('/etc/passwd')).rejects.toMatchObject({
      code: 'out_of_cwd',
    })
    expect(executor_m3.readFile).not.toHaveBeenCalled()
  })

  it('路径穿越 ../../etc → FileError(out_of_cwd)', async () => {
    await expect(
      svc_m3().readFileFromWhitelist('/home/user/.agents/skills/../../../etc/passwd'),
    ).rejects.toMatchObject({ code: 'out_of_cwd' })
  })

  it('文件不存在 → FileError(not_found)', async () => {
    executor_m3.stat.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    await expect(
      svc_m3().readFileFromWhitelist('/home/user/.agents/skills/missing.md'),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('>1MB 文件 → truncated=true', async () => {
    const big = 'x'.repeat(2_000_000)
    executor_m3.stat.mockResolvedValueOnce({ type: 'file', size: 2_000_000 })
    executor_m3.readFile.mockResolvedValueOnce(big)
    const result = await svc_m3().readFileFromWhitelist('/home/user/.agents/skills/big.md')
    expect(result.truncated).toBe(true)
    expect(result.content.length).toBe(1_048_576) // MAX_FILE_SIZE
  })

  it('无 allowedReadDirs 配置 → 任何路径都 out_of_cwd', async () => {
    const svcNoWhitelist = new FileService({
      sessionService: sessionService_m3 as unknown as FileServiceOptions['sessionService'],
      executor: executor_m3 as unknown as IFileExecutor,
    })
    await expect(svcNoWhitelist.readFileFromWhitelist('/any/path')).rejects.toMatchObject({
      code: 'out_of_cwd',
    })
  })
})
/**
 * FileService.readFile(sessionId, path) 单测（W5 #7 BC-3 扩展：cwd 子树守门）。
 *
 * 覆盖 file.read 有 sessionId 的分流路径（file-message-handler 根据 sessionId 有无分流）：
 * - sessionId 存在 → readFile(sessionId, path) 走 cwd 守门（isUnderOrEqual(cwd, resolvedPath)）
 * - cwd 内文件可读（相对路径 + 绝对路径穿越）
 * - cwd 外路径 → FileError('out_of_cwd')
 * - bad sessionId → FileError('session_not_found')
 * - >1MB 截断
 */
describe('FileService.readFile (W5 #7 cwd 子树守门)', () => {
  const CWD = '/project/sample'

  beforeEach(() => {
    sessionService_m3.getSummary.mockReturnValue({ cwd: CWD })
  })

  it('cwd 内相对路径文件可读', async () => {
    executor_m3.stat.mockResolvedValueOnce({ type: 'file', size: 100 })
    executor_m3.readFile.mockResolvedValueOnce('file content')
    const result = await svc_m3().readFile('sess-1', 'src/index.ts')
    expect(result.content).toBe('file content')
    expect(result.truncated).toBe(false)
  })

  it('cwd 外路径 → FileError(out_of_cwd)', async () => {
    await expect(svc_m3().readFile('sess-1', '../../../etc/passwd')).rejects.toMatchObject({
      code: 'out_of_cwd',
    })
    expect(executor_m3.readFile).not.toHaveBeenCalled()
  })

  it('bad sessionId（无 cwd）→ FileError(session_not_found)', async () => {
    sessionService_m3.getSummary.mockReturnValueOnce(null)
    await expect(svc_m3().readFile('bad-sess', 'src/index.ts')).rejects.toMatchObject({
      code: 'session_not_found',
    })
  })

  it('>1MB 文件 → truncated=true', async () => {
    const big = 'x'.repeat(2_000_000)
    executor_m3.stat.mockResolvedValueOnce({ type: 'file', size: 2_000_000 })
    executor_m3.readFile.mockResolvedValueOnce(big)
    const result = await svc_m3().readFile('sess-1', 'big.log')
    expect(result.truncated).toBe(true)
    expect(result.content.length).toBe(1_048_576)
  })

  it('文件不存在 → FileError(not_found)', async () => {
    executor_m3.stat.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    await expect(svc_m3().readFile('sess-1', 'missing.ts')).rejects.toMatchObject({
      code: 'not_found',
    })
  })
})
});
});

// 本文件另为 FileService 合并载体（file-service-real 折叠为分节）。
/**
 * file-service.test.ts — searchFilesInCwd cwd 路用例（u2-runtime，landing `$` 候选数据通路）。
 * [ADR-0122 退役登记] F6 文件操作超时直测 describe 已随 fs 读取墙钟（READ_TIMEOUT_MS /
 * withTimeout 原语）删除。
 *
 * mock 策略照 file-service-ignore-cache.test.ts 范式（IFileExecutor + ISessionService
 * 构造注入，纯 mock 不触真实 fs）。覆盖验收条款：
 * - 合法 cwd 返回 files（全量递归 + sortNodes 排序）
 * - cwd 不存在（stat ENOENT）/ 非目录（stat type='file'）→ FileError('not_found')
 *   结构化失败（设计 D6 准入边界，不做白名单）
 * - session 路等价回归：searchFiles('s1') ≡ searchFilesInCwd(cwd)（薄包装行为不变），
 *   且 session 不存在仍抛 session_not_found（requireCwd 保留在包装层）
 */
