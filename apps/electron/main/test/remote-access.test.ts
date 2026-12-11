// remote-access.test.ts —— electron-main-test C03 簇合并产物（round5-G）。
// 共同被测业务模块：`supervisor/process-control.ts`。mock 相容：全簇同工厂 mock（../logs/main-logger.js、electron、node:child_process、node:fs），文件级一份。
// 顶层正文按来源包 describe 纯前缀分节，it 层名零改动。
//
// 来源：
//   - test/remote-access-credentials.test.ts（2 用例，skip 0）
//   - test/remote-access-spawn-args.test.ts（5 用例，skip 0）
//   - desktop-remote-connect 审查 P0-1 链②：dev 转写 [runtime:out] 连接串 token 掩码

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REMOTE_ACCESS_FILENAME } from '@taiji/shared'

const spawnMock = vi.hoisted(() => vi.fn())
const electronMock = vi.hoisted(() => ({
  app: {
    isPackaged: false,
    getAppPath: () => '/fake/app-path',
    getVersion: () => '0.0.0-test',
  },
}))
vi.mock('electron', () => ({ app: electronMock.app }))
vi.mock('node:child_process', () => ({
  spawn: spawnMock,
  execFileSync: vi.fn(() => ''),
}))
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(() => true),
}))
vi.mock('../logs/main-logger.js', () => ({
  mainLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  readMainLogMaxBytes: vi.fn(() => 50 * 1024 * 1024),
  initMainLogger: vi.fn(),
  closeMainLogger: vi.fn(async () => undefined),
}))

// ======== 来源：remote-access-credentials.test.ts ========
describe("remote-access-credentials", () => {
  // 动态 import：确保 mock 先于模块加载生效
  async function loadModule() {
    return await import('../supervisor/process-control.js')
  }

  describe('spawnRuntimeProcess 凭据链（token 双通道：env + runtime-token 文件）', () => {
    let tmpDataDir: string
    let originalResourcesPath: PropertyDescriptor | undefined
    let logSpy: ReturnType<typeof vi.spyOn>
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      tmpDataDir = mkdtempSync(join(tmpdir(), 'remote-access-credentials-'))
      // issueRuntimeToken 落盘与 readRemoteAccessConfig 现读都走 getDataDir()：
      // 钉 env 到 tmp，禁触真实数据目录
      process.env.TAIJI_AGENT_DATA_DIR = tmpDataDir
      // prod 分支 resources 路径推导依赖该属性（Electron 注入，Node 测试环境缺省）
      originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
      Object.defineProperty(process, 'resourcesPath', { value: '/res', configurable: true })
      electronMock.app.isPackaged = true
      spawnMock.mockReset()
      spawnMock.mockImplementation(() => ({
        on: vi.fn(),
        killed: false,
        exitCode: null,
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
      }))
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      if (originalResourcesPath) {
        Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
      } else {
        // 测试环境原本无该属性（Node 无 Electron 注入），删除恢复原状
        delete (process as unknown as Record<string, unknown>).resourcesPath
      }
      electronMock.app.isPackaged = false
      delete process.env.TAIJI_AGENT_DATA_DIR
      rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      logSpy.mockRestore()
      errorSpy.mockRestore()
    })

    /** 向指定数据目录写开态 remote-access.json（凭据链测试夹具，token 值与凭据断言无关）。 */
    function seedEnabledConfig(dataDir: string): void {
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(
        join(dataDir, REMOTE_ACCESS_FILENAME),
        JSON.stringify({ enabled: true, token: 'b'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' }),
        'utf-8',
      )
    }

    /** 读取第 callIndex 次 spawn（0 起）options（第 3 参）env 中注入的 TAIJI_RUNTIME_TOKEN（无值时断言失败可读）。 */
    function spawnEnvToken(callIndex = 0): string {
      const options = spawnMock.mock.calls[callIndex][2] as { env: NodeJS.ProcessEnv }
      const token = options.env.TAIJI_RUNTIME_TOKEN
      expect(token, 'spawn env 必须注入 TAIJI_RUNTIME_TOKEN').toBeTruthy()
      return token as string
    }

    it('开态 spawn：env 注入 64 位 hex token，runtime-token 文件 0600 落盘且内容与 env 一致', async () => {
      seedEnabledConfig(tmpDataDir)
      const tokenFile = join(tmpDataDir, 'runtime-token')
      const { spawnRuntimeProcess } = await loadModule()

      spawnRuntimeProcess(45680, () => {})

      const envToken = spawnEnvToken()
      expect(envToken).toMatch(/^[0-9a-f]{64}$/)
      // 文件通道：同一 token 落盘 <dataDir>/runtime-token（CLI / 脚本消费通道）
      expect(existsSync(tokenFile)).toBe(true)
      expect(readFileSync(tokenFile, 'utf-8')).toBe(envToken)
      // token 等同 WS 凭据，禁 group/other 读取（win32 无 POSIX mode 语义）
      if (process.platform !== 'win32') {
        expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
      }
    })

    it('两次 spawn 轮换：token 重新生成，runtime-token 文件跟随更新为最新值', async () => {
      seedEnabledConfig(tmpDataDir)
      const tokenFile = join(tmpDataDir, 'runtime-token')
      const { spawnRuntimeProcess } = await loadModule()

      spawnRuntimeProcess(45681, () => {})
      const firstToken = spawnEnvToken(0)

      spawnRuntimeProcess(45682, () => {})
      const secondToken = spawnEnvToken(1)

      // 轮换语义：每次 spawn 新 token（旧 token 随旧进程死亡），两次不重复
      expect(firstToken).toMatch(/^[0-9a-f]{64}$/)
      expect(secondToken).toMatch(/^[0-9a-f]{64}$/)
      expect(secondToken).not.toBe(firstToken)
      // 文件通道跟随更新：落盘内容 = 最新一次 spawn 的 token（非首次残留）
      expect(readFileSync(tokenFile, 'utf-8')).toBe(secondToken)
    })
  })
});

// ======== 来源：remote-access-spawn-args.test.ts ========
describe("remote-access-spawn-args", () => {
  // 动态 import：确保 mock 先于模块加载生效
  async function loadModule() {
    return await import('../supervisor/process-control.js')
  }

  describe('buildRemoteAccessSpawnArgs（纯函数：dev/prod 分支路径；M2 E15 后 --mobile-dist 恒传）', () => {
    it('关态（enabled=false）→ 仅 --mobile-dist（手机壳 handler 装配条件 = dist 在场，M2 E14/E15）', async () => {
      const { buildRemoteAccessSpawnArgs } = await loadModule()
      expect(
        buildRemoteAccessSpawnArgs({ isPackaged: false, resourcesPath: '/res', appPath: '/fake/app-path' }, false),
      ).toEqual([`--mobile-dist=${join('/', 'packages', 'mobile-renderer', 'dist')}`])
    })

    it('开态 dev：--mobile-dist = <仓库根>/packages/mobile-renderer/dist', async () => {
      const { buildRemoteAccessSpawnArgs } = await loadModule()
      // appPath = apps/electron，仓库根相对其 ../..（与 process-control dev 分支 repoRoot 同构）
      expect(
        buildRemoteAccessSpawnArgs({ isPackaged: false, resourcesPath: '/res', appPath: '/fake/app-path' }, true),
      ).toEqual(['--remote-access', `--mobile-dist=${join('/', 'packages', 'mobile-renderer', 'dist')}`])
    })

    it('开态 prod：--mobile-dist = <resources>/mobile-dist（与 builder.yml extraResources to 一致）', async () => {
      const { buildRemoteAccessSpawnArgs } = await loadModule()
      expect(
        buildRemoteAccessSpawnArgs({ isPackaged: true, resourcesPath: '/res', appPath: '/ignored' }, true),
      ).toEqual(['--remote-access', `--mobile-dist=${join('/res', 'mobile-dist')}`])
    })
  })

  describe('spawnRuntimeProcess 全链 argv（打包分支）', () => {
    let tmpDataDir: string
    let originalResourcesPath: PropertyDescriptor | undefined
    let logSpy: ReturnType<typeof vi.spyOn>
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      tmpDataDir = mkdtempSync(join(tmpdir(), 'remote-access-full-'))
      // spawnRuntimeProcess 在 spawn 时刻现读 readRemoteAccessConfig()（缺省走 getDataDir()）：
      // 钉 env 到 tmp，禁触真实数据目录
      process.env.TAIJI_AGENT_DATA_DIR = tmpDataDir
      // prod 分支 runtimeDist 存在性检查与 resources 路径推导依赖该属性（Electron 注入，Node 测试环境缺省）
      originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
      Object.defineProperty(process, 'resourcesPath', { value: '/res', configurable: true })
      electronMock.app.isPackaged = true
      spawnMock.mockReset()
      spawnMock.mockImplementation(() => ({
        on: vi.fn(),
        killed: false,
        exitCode: null,
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
      }))
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      if (originalResourcesPath) {
        Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
      } else {
        // 测试环境原本无该属性（Node 无 Electron 注入），删除恢复原状
        delete (process as unknown as Record<string, unknown>).resourcesPath
      }
      electronMock.app.isPackaged = false
      delete process.env.TAIJI_AGENT_DATA_DIR
      rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      logSpy.mockRestore()
      errorSpy.mockRestore()
    })

    it('关态：argv = 基础三参 + --mobile-dist（M2 E15：手机壳 handler 恒装配；无 --remote-access）', async () => {
      rmSync(join(tmpDataDir, REMOTE_ACCESS_FILENAME), { force: true })
      const { spawnRuntimeProcess } = await loadModule()

      spawnRuntimeProcess(45678, () => {})

      expect(spawnMock).toHaveBeenCalledTimes(1)
      const [, args] = spawnMock.mock.calls[0] as [string, string[]]
      expect(args).toEqual([
        join('/res', 'app.asar.unpacked', 'dist', 'runtime', 'index.cjs'),
        '--port=45678',
        `--builtin-plugins-dir=${join('/res', 'resources', 'plugins')}`,
        `--mobile-dist=${join('/res', 'mobile-dist')}`,
      ])
    })

    it('开态：argv 尾部追加 --remote-access 与 --mobile-dist=<prod 资源路径>', async () => {
      seedConfigFull(tmpDataDir, true)
      const { spawnRuntimeProcess } = await loadModule()

      spawnRuntimeProcess(45679, () => {})

      const [, args] = spawnMock.mock.calls[0] as [string, string[]]
      expect(args).toEqual([
        join('/res', 'app.asar.unpacked', 'dist', 'runtime', 'index.cjs'),
        '--port=45679',
        `--builtin-plugins-dir=${join('/res', 'resources', 'plugins')}`,
        '--remote-access',
        `--mobile-dist=${join('/res', 'mobile-dist')}`,
      ])
    })
  })

  /** 向指定数据目录写 remote-access.json（全链测试夹具）。 */
  function seedConfigFull(dataDir: string, enabled: boolean): void {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      join(dataDir, REMOTE_ACCESS_FILENAME),
      JSON.stringify({ enabled, token: 'b'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' }),
      'utf-8',
    )
  }
});

// ======== 来源：desktop-remote-connect 审查 P0-1 链②（dev 转写掩码） ========
describe('remote-access-stdout-masking', () => {
  async function loadModule() {
    return await import('../supervisor/process-control.js')
  }

  it('含连接串的行：token 段掩码为保留前 4 位 + …，scheme/host/port 保持原样', async () => {
    const { maskConnectionTokens } = await loadModule()
    const token = 'a'.repeat(60) + 'bcde'
    const masked = maskConnectionTokens(`[remote-access] 连接串 taiji-connect://192.168.1.5:8718/${token}`)
    expect(masked).toBe('[remote-access] 连接串 taiji-connect://192.168.1.5:8718/aaaa…')
    expect(masked).not.toContain(token)
  })

  it('同一行多条串逐个掩码；串后紧贴的其他文本不被吞', async () => {
    const { maskConnectionTokens } = await loadModule()
    const tokenA = '1'.repeat(64)
    const tokenB = 'f'.repeat(64)
    const masked = maskConnectionTokens(
      `taiji-connect://10.0.0.7:9000/${tokenA}（共 2 条） taiji-connect://myhost.local:9001/${tokenB}`,
    )
    expect(masked).toBe('taiji-connect://10.0.0.7:9000/1111…（共 2 条） taiji-connect://myhost.local:9001/ffff…')
    expect(masked).not.toContain(tokenA)
    expect(masked).not.toContain(tokenB)
  })

  it('无连接串的行原样透传（普通日志不受影响）', async () => {
    const { maskConnectionTokens } = await loadModule()
    const line = '[runtime] ready startup breakdown: listen=1.2ms'
    expect(maskConnectionTokens(line)).toBe(line)
  })
});
