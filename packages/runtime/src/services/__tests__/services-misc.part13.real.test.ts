/** @real-impl src/infra/installers/extension-resolver.ts, src/infra/installers/npm-git-installer.ts, src/infra/installers/npm-installer.ts, src/infra/pi/pi-extension-settings.ts, src/infra/pi/pi-settings-store.ts, src/services/extension-service.ts, src/services/ports/config.ts, src/transport/connection-manager.ts */
/**
 * services-misc 合并目标 part 13（gated 真实进程层，源：test/mcp-codemode-bundle.test.ts 的
 * extension-service / SEC-U2 WS transport hardening / fs-executor-listdir 节）。
 *
 * 机械合并产物（P5 落盘，bucket B40 part 13）；源 bundle 保持原位不删（清理由收尾任务统一做）。
 * 相对路径已按目标目录深度重算（test/ → src/services/__tests__/）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExtensionResolver } from '../../infra/installers/extension-resolver.js'
import { NpmGitInstaller } from '../../infra/installers/npm-git-installer.js'
import { NpmInstallError, installDependencies, installPackage, uninstallPackage } from '../../infra/installers/npm-installer.js'
import { PiExtensionSettings } from '../../infra/pi/pi-extension-settings.js'
import { setSettingsPath } from '../../infra/pi/pi-settings-store.js'
import { ExtensionInstallError, ExtensionService } from '../extension-service.js'
import type { IConfigStore } from '../ports/config.js'
import { ConnectionManager } from '../../transport/connection-manager.js'
import { MAX_WS_PAYLOAD_BYTES, type ClientMessage } from '@taiji/shared'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts'
import { WebSocket } from 'ws'

// ======================================================================
// ← test/extension-service.test.ts（vi.mock / helper）
// ======================================================================
vi.mock('../../infra/installers/npm-installer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../infra/installers/npm-installer.js')>()
  return { ...actual, installPackage: vi.fn(),
  uninstallPackage: vi.fn(),
  // RT-8#4：installDeps 返回 { failed } 失败聚合，默认无失败（用例可 override）
  installDependencies: vi.fn(async () => ({ failed: [] })),
  NpmInstallError: class extends Error {
    code: 'not_found' | 'network' | 'extract' | 'integrity'
    constructor(code: 'not_found' | 'network' | 'extract' | 'integrity', message: string) {
      super(message)
      this.code = code
      this.name = 'NpmInstallError'
    }
  }, }
})


// git clone still uses execFileSync
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execSync: vi.fn(() => ''),
  execFileSync: vi.fn(() => ''), }
})


// RT-6#1 失败路径注入（测试作用域开关，vi.hoisted 使 mock 工厂可引用）：
// - cpSync：源路径含 fail-cp 标记时抛错（仅 cp 失败用例的 fixture 用该目录名）；
// - renameSync：仅当 failRenameMarker 非空且 from 路径命中「marker + .tmp-」（原子
//   换代「顶上」一步）时抛错，其余委托原实现——换代中断后的备份恢复
//   （.old- → destDir）走原实现，才能断言恢复真实发生；
// - renameSync failRestoreRenameMarker：from 路径命中「marker + .old-」（恢复一步）
//   时抛错，与 failRenameMarker 组合触发「顶上 + 恢复双失败」深防御分支；
// - rmSync failRmBackupMarker：路径命中「marker + .old-」（备份清理）时抛错，
//   触发「删备份失败 best-effort 告警」深防御分支（rename 全走原实现，换代成功）。
const fsFailState = vi.hoisted(() => ({
  failRenameMarker: '',
  failRestoreRenameMarker: '',
  failRmBackupMarker: '',
}))


vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const cpSyncMock: typeof actual.cpSync = (src, dest, opts) => {
    if (String(src).includes('fail-cp')) {
      throw new Error('simulated copy failure (disk full)')
    }
    return actual.cpSync(src, dest, opts)
  }
  const renameSyncMock: typeof actual.renameSync = (fromPath, toPath) => {
    const from = String(fromPath)
    if (fsFailState.failRenameMarker !== ''
      && from.includes(fsFailState.failRenameMarker)
      && from.includes('.tmp-')) {
      throw Object.assign(new Error('ENOTEMPTY: simulated rename failure'), { code: 'ENOTEMPTY' })
    }
    if (fsFailState.failRestoreRenameMarker !== ''
      && from.includes(fsFailState.failRestoreRenameMarker)
      && from.includes('.old-')) {
      throw Object.assign(new Error('EPERM: simulated restore rename failure'), { code: 'EPERM' })
    }
    return actual.renameSync(fromPath, toPath)
  }
  const rmSyncMock: typeof actual.rmSync = (targetPath, opts) => {
    if (fsFailState.failRmBackupMarker !== ''
      && String(targetPath).includes(fsFailState.failRmBackupMarker)
      && String(targetPath).includes('.old-')) {
      throw Object.assign(new Error('EPERM: simulated backup cleanup failure'), { code: 'EPERM' })
    }
    return actual.rmSync(targetPath, opts)
  }
  return { ...actual, cpSync: vi.fn(cpSyncMock), renameSync: vi.fn(renameSyncMock), rmSync: vi.fn(rmSyncMock) }
})


const mockedInstallPackage = vi.mocked(installPackage)


const mockedUninstallPackage = vi.mocked(uninstallPackage)


const mockedInstallDependencies = vi.mocked(installDependencies)


const mockedExecFileSync = vi.mocked(execFileSync)
// ======================================================================
// ← test/ws-listen-hardening.test.ts（helper）
// ======================================================================

const TEST_TOKEN = 'sec-u2-token-0123456789abcdef'


/** 起一个最小 ConnectionManager（onMessage/onConnect 全 mock，只测传输层行为）。
 * listen(0) 由内核分配空闲端口（无 TOCTOU 取号竞态），实际端口经 conn.listeningPort 读回。 */
async function startManager(token: string | null): Promise<{ conn: ConnectionManager; port: number; onMessage: ReturnType<typeof vi.fn>; onConnect: ReturnType<typeof vi.fn> }> {
  const onMessage = vi.fn().mockResolvedValue(undefined)
  const onConnect = vi.fn()
  const conn = new ConnectionManager(0, {
    onConnect,
    onMessage,
    sendError: vi.fn(),
  }, token)
  await conn.start()
  return { conn, port: conn.listeningPort, onMessage, onConnect }
}


/** 连接 + 发 auth + 等 auth.result，resolve 携带 { ws, authResult }。 */
function connectAndAuth(port: number, token: string): Promise<{ ws: WebSocket; authResult: { ok: boolean; reason?: string } }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const timeout = setTimeout(() => reject(new Error('auth flow timeout')), 4000)
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', payload: { token } }))
    })
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data))
      if (msg.type === 'auth.result') {
        clearTimeout(timeout)
        resolve({ ws, authResult: msg.payload })
      }
    })
    ws.on('error', reject)
  })
}


/** 等连接关闭，resolve 携带 close code。 */
function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }))
  })
}
// ======================================================================
// ← extension-service 节
// ======================================================================

describe('test-extra2', () => {
describe('extension-service', () => {
describe('ExtensionService', () => {
  let service: ExtensionService
  let testSettingsDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    // RT-6#1 注入开关复位（失败用例内显式打开）
    fsFailState.failRenameMarker = ''
    fsFailState.failRestoreRenameMarker = ''
    fsFailState.failRmBackupMarker = ''
    // Create test directory structure
    testSettingsDir = mkdtempSync(join(tmpdir(), 'ext-service-test-'))
    // RT-3#12：PiExtensionSettings 构造不再对齐全局 settings 路径（去全局化），
    // 测试显式注入 setSettingsPath 指向 testSettingsDir（全仓测试惯例）。
    setSettingsPath(join(testSettingsDir, 'settings.json'))
    writeFileSync(join(testSettingsDir, 'settings.json'), JSON.stringify({
      packages: ['npm:pi-ask-user'],
    }), 'utf-8')
    // Create a fake pi-ask-user package
    const npmDir = join(testSettingsDir, 'npm', 'node_modules', 'pi-ask-user')
    mkdirSync(npmDir, { recursive: true })
    writeFileSync(join(npmDir, 'package.json'), JSON.stringify({
      name: 'pi-ask-user',
      version: '0.1.0',
      description: 'Ask user questions',
      keywords: ['pi-package'],
      peerDependencies: { '@mariozechner/pi-coding-agent': '*' },
    }), 'utf-8')
    writeFileSync(join(npmDir, 'index.ts'), '', 'utf-8')

    // Create settings.json in the npm directory for --prefix install
    writeFileSync(join(testSettingsDir, 'npm', 'package.json'), JSON.stringify({ private: true }), 'utf-8')

    service = new ExtensionService({
      settingsDir: testSettingsDir,
      projectRoot: process.cwd(),
      packaged: false, // 环境可能设 TAIJI_AGENT_PACKAGED=1（pi 桌面进程），测试显式覆盖为 dev 模式
      installer: new NpmGitInstaller(),
      resolver: new ExtensionResolver({
        settingsDir: testSettingsDir,
        thirdPartyDir: join(testSettingsDir, 'extensions'),
        // Phase 1 路径迁移：npmDir 已从 settingsDir 子树迁出，注入回 testSettingsDir/npm 让 fixture 继续生效。
        npmDir: join(testSettingsDir, 'npm'),
      }),
      // IExtensionSettings port：经 pi-settings-store 统一读写 settings.json（D17）。
      // 构造时把 store 路径对齐到 testSettingsDir，使 model 域与 extension 域在测试中读写同一文件。
      extensionSettings: new PiExtensionSettings(testSettingsDir),
      // Phase 1 路径迁移：extensions/npm/tmp 已从 settingsDir 子树迁出到 dataDir 根层，
      // 注入回 testSettingsDir 子目录让现有 fixture（settingsDir/npm、settingsDir/extensions、settingsDir/tmp）继续生效。
      extensionsDir: join(testSettingsDir, 'extensions'),
      npmDir: join(testSettingsDir, 'npm'),
      tmpDir: join(testSettingsDir, 'tmp'),
    })
  })

  afterEach(() => {
    // Cleanup test dir
    try {
      rmSync(testSettingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    } catch { /* ignore */ }
  })

  describe('scanExtensions', () => {
    it('returns extensions from all resolver sources', async () => {
      const extensions = await service.scanExtensions()
      const askUser = extensions.find(e => e.name === 'pi-ask-user')
      expect(askUser).toBeDefined()
      expect(askUser!.source).toBe('user-installed')
      expect(askUser!.enabled).toBe(true)
      expect(askUser!.version).toBe('0.1.0')
      expect(askUser!.dirName).toBe('pi-ask-user')
    })

    it('marks disabled extensions as not enabled', async () => {
      writeFileSync(join(testSettingsDir, 'disabled-packages.json'), JSON.stringify({
        disabled: ['npm:pi-ask-user'],
      }), 'utf-8')

      const extensions = await service.scanExtensions()
      // 无条件断言条目存在：扫描回归致 pi-ask-user 条目消失时必须红，
      // 不能让断言包在 if 检查内静默绿
      const askUser = extensions.find(e => e.name === 'pi-ask-user')
      expect(askUser).toBeDefined()
      expect(askUser!.enabled).toBe(false)
    })

    it('returns empty array when no extensions found', async () => {
      // 独立空环境实例：共享 setup 的 projectRoot=process.cwd() 会让 bundled dev 分支
      // 扫到真实仓库 extensions 树，空环境前提不成立。此处 projectRoot 指向仓库外自建
      // tmpdir（bundled dev 分支的 <root>/../../extensions 与 npm 源的 <root>/package.json
      // 均不存在），settings 源经 setSettingsPath 指向同目录的空 settings.json，
      // bundled/npm/settings/third-party/user/discovery 源全为空。
      const emptyDir = mkdtempSync(join(tmpdir(), 'ext-service-empty-'))
      writeFileSync(join(emptyDir, 'settings.json'), JSON.stringify({ packages: [] }), 'utf-8')
      setSettingsPath(join(emptyDir, 'settings.json'))
      try {
        const emptyService = new ExtensionService({
          settingsDir: emptyDir,
          projectRoot: emptyDir,
          packaged: false,
          installer: new NpmGitInstaller(),
          resolver: new ExtensionResolver({
            settingsDir: emptyDir,
            thirdPartyDir: join(emptyDir, 'extensions'),
            npmDir: join(emptyDir, 'npm'),
          }),
          extensionSettings: new PiExtensionSettings(emptyDir),
          extensionsDir: join(emptyDir, 'extensions'),
          npmDir: join(emptyDir, 'npm'),
          tmpDir: join(emptyDir, 'tmp'),
        })

        const extensions = await emptyService.scanExtensions()
        expect(extensions).toHaveLength(0)
      } finally {
        rmSync(emptyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })

  describe('getRecommendedExtensions', () => {
    it('excludes mandatory packages from recommended list (all 6 recommended are now mandatory)', async () => {
      const recommended = await service.getRecommendedExtensions()
      // recommended-extensions.json 的 6 个条目全部属于 mandatory SSOT，
      // Task 4.3 要求 getRecommendedExtensions 过滤掉 mandatory 项 → 返回空列表。
      // 这是新契约：mandatory 扩展不进推荐列表（它们由 boot 强制安装）。
      expect(recommended.length).toBe(0)
    })
  })

  describe('mandatory extensions', () => {
    it('scanExtensions sets mandatory=true for mandatory packages', async () => {
      // 在 npm/node_modules 下造一个 mandatory 包（@zhushanwen/pi-goal）
      const pkgDir = join(testSettingsDir, 'npm', 'node_modules', '@zhushanwen', 'pi-goal')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: '@zhushanwen/pi-goal',
        version: '0.4.0',
        description: 'goal ext',
        keywords: ['pi-package'],
        peerDependencies: { '@mariozechner/pi-coding-agent': '*' },
      }), 'utf-8')
      const settingsPath = join(testSettingsDir, 'settings.json')
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      settings.packages = [...(settings.packages || []), 'npm:@zhushanwen/pi-goal']
      writeFileSync(settingsPath, JSON.stringify(settings), 'utf-8')

      const extensions = await service.scanExtensions()
      const goal = extensions.find(e => e.name === '@zhushanwen/pi-goal')
      expect(goal).toBeDefined()
      expect(goal!.mandatory).toBe(true)
      // S10：tier 直接从 resolveExtensions 透传（pi-goal 是 feature mandatory）
      expect(goal!.tier).toBe('feature')
      // 非 mandatory 包 mandatory 字段为 false（无条件断言，防条目消失时静默绿）
      const askUser = extensions.find(e => e.name === 'pi-ask-user')
      expect(askUser).toBeDefined()
      expect(askUser!.mandatory).toBe(false)
    })

    it('uninstallExtension rejects builtin packages', async () => {
      // @zhushanwen/pi-goal 是 builtin（feature 子级，仍不可卸）
      // 阶段 2 改名：mandatory_cannot_uninstall → builtin_cannot_uninstall
      await expect(service.uninstallExtension('@zhushanwen/pi-goal'))
        .rejects.toThrow(/Builtin extension cannot be uninstalled/)
    })
    // 非 builtin 包可卸载的 resolves 语义由 uninstallExtension「removes from settings.json」
    // 用例覆盖（test-pkg 非 builtin，uninstall 若 rejects 该用例即红）
  })

  describe('getExtensionPaths', () => {
    it('returns paths of enabled extensions', async () => {
      const paths = await service.getExtensionPaths()
      expect(paths.some(p => p.includes('pi-ask-user'))).toBe(true)
    })

    it('excludes disabled extensions', async () => {
      writeFileSync(join(testSettingsDir, 'disabled-packages.json'), JSON.stringify({
        disabled: ['npm:pi-ask-user'],
      }), 'utf-8')

      const paths = await service.getExtensionPaths()
      expect(paths.some(p => p.includes('pi-ask-user'))).toBe(false)
    })

    it('infrastructure builtin 包无视 disabled 强加载', async () => {
      // pi-pending-notifications 是 infrastructure builtin（被依赖的基础包），仍无视 disabled 强加载
      const pkgDir = join(testSettingsDir, 'npm', 'node_modules', '@zhushanwen', 'pi-pending-notifications')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: '@zhushanwen/pi-pending-notifications',
        version: '1.0.0',
        description: 'infra ext',
        keywords: ['pi-package'],
        peerDependencies: { '@mariozechner/pi-coding-agent': '*' },
      }), 'utf-8')
      const settingsPath = join(testSettingsDir, 'settings.json')
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      settings.packages = [...(settings.packages || []), 'npm:@zhushanwen/pi-pending-notifications']
      writeFileSync(settingsPath, JSON.stringify(settings), 'utf-8')

      // 把 infrastructure 包加入 disabled-packages.json（应当被无视）
      writeFileSync(join(testSettingsDir, 'disabled-packages.json'), JSON.stringify({
        disabled: ['npm:@zhushanwen/pi-pending-notifications'],
      }), 'utf-8')

      const paths = await service.getExtensionPaths()
      // infrastructure 包即使被 disabled 仍出现在路径中（强制加载）
      expect(paths.some(p => p.includes('@zhushanwen') && p.includes('pi-pending-notifications'))).toBe(true)
    })
  })

  describe('TAIJI_EXTENSION_PATHS', () => {
    let userExtDir: string

    beforeEach(() => {
      // 造一个临时 extension 目录，满足 isValidPiExtension（keywords 含 pi-package）
      userExtDir = mkdtempSync(join(tmpdir(), 'ext-user-path-'))
      writeFileSync(join(userExtDir, 'package.json'), JSON.stringify({
        name: 'my-dev-extension',
        version: '0.0.1',
        description: 'local dev extension',
        keywords: ['pi-package'],
      }), 'utf-8')
      writeFileSync(join(userExtDir, 'index.ts'), '', 'utf-8')
      process.env.TAIJI_EXTENSION_PATHS = userExtDir
    })

    afterEach(() => {
      delete process.env.TAIJI_EXTENSION_PATHS
      try { rmSync(userExtDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
    })

    it('scanExtensions 能扫到 TAIJI_EXTENSION_PATHS 指向的 extension', async () => {
      const extensions = await service.scanExtensions()
      const found = extensions.find(e => e.name === 'my-dev-extension')
      expect(found).toBeDefined()
      expect(found!.path).toBe(userExtDir)
    })

    // 「getExtensionPaths 返回的路径包含 user extension 目录」与「无效路径静默跳过」
    // 两条已删：前者是「scan 能扫到」+「get 返回 scan 结果」两个已证契约的组合复测；
    // 后者 owner 层覆盖在 test/extension-resolver.test.ts（skips non-existent paths），
    // 且其断言只验有效项仍在，无独立失败信号。

    it('多个路径用分隔符隔开都能扫到', async () => {
      const userExtDir2 = mkdtempSync(join(tmpdir(), 'ext-user-path2-'))
      writeFileSync(join(userExtDir2, 'package.json'), JSON.stringify({
        name: 'second-dev-extension',
        version: '0.0.1',
        keywords: ['pi-package'],
      }), 'utf-8')
      writeFileSync(join(userExtDir2, 'index.ts'), '', 'utf-8')
      try {
        process.env.TAIJI_EXTENSION_PATHS = `${userExtDir}${delimiter}${userExtDir2}`
        const extensions = await service.scanExtensions()
        expect(extensions.find(e => e.path === userExtDir)).toBeDefined()
        expect(extensions.find(e => e.path === userExtDir2)).toBeDefined()
      } finally {
        rmSync(userExtDir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })

  describe('installExtension', () => {
    it('throws for non-npm sources', async () => {
      await expect(service.installExtension('git:foo/bar')).rejects.toThrow('Unsupported source')
    })

    it('rejects builtin packages (builtin_already_installed guard, MF-4)', async () => {
      // @zhushanwen/pi-goal 是 builtin（feature 级），installExtension 检查应拒绝用户 npm 安装。
      // 否则与内置副本产生去重冲突，deduplicate 保留用户装的那份，
      // 产生 source(user-installed)/tier(mandatory) 矛盾条目（不可卸载却显示为用户安装）。
      // 与 uninstall/toggle 的 builtin 检查对称（均有测），唯独 install 入口原缺测（MF-4）。
      try {
        await service.installExtension('npm:@zhushanwen/pi-goal')
        expect.unreachable('Should have thrown builtin_already_installed')
      } catch (e) {
        expect(e).toBeInstanceOf(ExtensionInstallError)
        expect((e as ExtensionInstallError).code).toBe('builtin_already_installed')
        expect((e as Error).message).toMatch(/already built in/i)
      }
    })
    // 非 pi extension 安装的 message 文案断言已并入 installExtension error classification
    // 「classifies invalid pi extension as not_extension」（code + message 一处断言）
  })

  // ── 钉版本安装源 npm:<pkg>@<version>（羊毛清单安全契约，ADR-0156 D2）──────
  // 核心契约：版本只存在于安装执行时刻（installNpm 收 <纯名>@<版本>），
  // settings.json packages[] 一律登记 npm:<纯名>（既有消费方 deduplicate/enabled/uninstall
  // 全按纯名构造 key）；目录校验/回滚始终按纯名（scoped 纯名 path.join 拼路径天然正确）。
  describe('installExtension pinned version source (npm:<pkg>@<version>)', () => {
    /** 在 npm/node_modules 下造一个有效 pi extension fixture（scoped 纯名路径 node_modules/@scope/name） */
    const seedScopedExtFixture = (scope: string, name: string): string => {
      const pkgDir = join(testSettingsDir, 'npm', 'node_modules', `@${scope}`, name)
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: `@${scope}/${name}`,
        version: '1.2.3',
        description: 'pinned install fixture',
        keywords: ['pi-package'],
        peerDependencies: { '@mariozechner/pi-coding-agent': '*' },
      }), 'utf-8')
      return pkgDir
    }

    const readSettingsPackages = (): string[] => {
      const raw = readFileSync(join(testSettingsDir, 'settings.json'), 'utf-8')
      return (JSON.parse(raw) as { packages: string[] }).packages
    }

    it('npm:@scope/xx@1.2.3 安装成功：installNpm 收带版本串、settings 登记纯名、校验按纯名目录', async () => {
      const fixtureDir = seedScopedExtFixture('scope', 'xx')
      mockedInstallPackage.mockResolvedValue(undefined)

      await service.installExtension('npm:@scope/xx@1.2.3')

      // 安装执行：installNpm → installPackage 第一参数是带版本安装串
      expect(mockedInstallPackage).toHaveBeenCalledTimes(1)
      expect(mockedInstallPackage.mock.calls[0]![0]).toBe('@scope/xx@1.2.3')
      // settings 登记：一律写 npm:<纯名>，无版本形态（带版本入 settings 会令既有消费方 key 全量失配）
      const packages = readSettingsPackages()
      expect(packages).toContain('npm:@scope/xx')
      expect(packages).not.toContain('npm:@scope/xx@1.2.3')
      // isValidPiExtension 按纯名目录校验：fixture（node_modules/@scope/xx）未被回滚删除
      expect(existsSync(fixtureDir)).toBe(true)
    })

    it('npm:@scope/xx（无版本，现状形态）行为完全不变：installNpm 收纯名、settings 登记纯名', async () => {
      seedScopedExtFixture('scope', 'xx')
      mockedInstallPackage.mockResolvedValue(undefined)

      await service.installExtension('npm:@scope/xx')

      expect(mockedInstallPackage).toHaveBeenCalledTimes(1)
      expect(mockedInstallPackage.mock.calls[0]![0]).toBe('@scope/xx')
      expect(readSettingsPackages()).toContain('npm:@scope/xx')
    })

    it('npm:name@1.2.3（unscoped 带版本）同 scoped 契约：installNpm 收 name@1.2.3、settings 登记纯名', async () => {
      const pkgDir = join(testSettingsDir, 'npm', 'node_modules', 'plain-name')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: 'plain-name',
        version: '1.2.3',
        description: 'unscoped pinned fixture',
        keywords: ['pi-package'],
      }), 'utf-8')
      mockedInstallPackage.mockResolvedValue(undefined)

      await service.installExtension('npm:plain-name@1.2.3')

      expect(mockedInstallPackage).toHaveBeenCalledTimes(1)
      expect(mockedInstallPackage.mock.calls[0]![0]).toBe('plain-name@1.2.3')
      expect(readSettingsPackages()).toContain('npm:plain-name')
    })

    it('npm:@scope/xx@abc（@ 后非数字开头）→ 整体按纯名处理 → isValidNpmPackageName 拒绝且不触发安装', async () => {
      seedScopedExtFixture('scope', 'xx')

      await expect(service.installExtension('npm:@scope/xx@abc'))
        .rejects.toThrow('Invalid npm package name: @scope/xx@abc')

      expect(mockedInstallPackage).not.toHaveBeenCalled()
    })

    it('npm install 成功但非 pi extension → 回滚 uninstall 用纯名（非带版本串）', async () => {
      // 造一个非 extension 目录（package.json 无 pi 标记），install 成功后校验失败触发回滚
      const badDir = join(testSettingsDir, 'npm', 'node_modules', '@scope', 'bad')
      mkdirSync(badDir, { recursive: true })
      writeFileSync(join(badDir, 'package.json'), JSON.stringify({
        name: '@scope/bad',
        version: '1.2.3',
      }), 'utf-8')
      mockedInstallPackage.mockResolvedValue(undefined)
      mockedUninstallPackage.mockResolvedValue(undefined)

      await expect(service.installExtension('npm:@scope/bad@1.2.3'))
        .rejects.toThrow(/not a valid pi extension/)

      // 回滚 uninstallNpm 第一参数必须是纯包名（带版本串拼目录会错位）
      expect(mockedUninstallPackage).toHaveBeenCalledTimes(1)
      expect(mockedUninstallPackage.mock.calls[0]![0]).toBe('@scope/bad')
      // 失败路径不写 settings
      expect(readSettingsPackages()).not.toContain('npm:@scope/bad')
    })
  })

  describe('uninstallExtension', () => {
    it('removes from settings.json', async () => {
      const pkgDir = join(testSettingsDir, 'npm', 'node_modules', 'test-pkg')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: 'test-pkg', version: '0.1.0', description: '',
        keywords: ['pi-package'],
        peerDependencies: { '@mariozechner/pi-coding-agent': '*' },
      }), 'utf-8')

      const settingsPath = join(testSettingsDir, 'settings.json')
      const raw = readFileSync(settingsPath, 'utf-8')
      const settings = JSON.parse(raw)
      settings.packages = [...(settings.packages || []), 'npm:test-pkg']
      writeFileSync(settingsPath, JSON.stringify(settings), 'utf-8')

      mockedUninstallPackage.mockResolvedValue(undefined)
      await service.uninstallExtension('test-pkg')

      const updatedRaw = readFileSync(settingsPath, 'utf-8')
      const updatedSettings = JSON.parse(updatedRaw)
      expect(updatedSettings.packages).not.toContain('npm:test-pkg')
    })
  })

  describe('toggleExtension', () => {
    it('toggles extension to disabled', async () => {
      await service.toggleExtension('pi-ask-user', false)

      const disabledPath = join(testSettingsDir, 'disabled-packages.json')
      expect(existsSync(disabledPath)).toBe(true)
      const raw = readFileSync(disabledPath, 'utf-8')
      const data = JSON.parse(raw)
      expect(data.disabled).toContain('npm:pi-ask-user')
    })

    it('toggles disabled extension back to enabled', async () => {
      await service.toggleExtension('pi-ask-user', false)
      await service.toggleExtension('pi-ask-user', true)

      const disabledPath = join(testSettingsDir, 'disabled-packages.json')
      expect(existsSync(disabledPath)).toBe(false)
    })

    it('rejects disabling infrastructure but allows feature', async () => {
      // 阶段 2：检查只拦截 infrastructure builtin（被依赖的基础包，不可禁）；
      // feature builtin（pi-goal）可禁，禁用走正常 disabled-packages.json 路径。

      // [1] infrastructure builtin（pi-pending-notifications）禁用应抛 infrastructure_cannot_disable
      // （阶段 2 改名：mandatory_cannot_disable → infrastructure_cannot_disable）
      await expect(service.toggleExtension('@zhushanwen/pi-pending-notifications', false))
        .rejects.toThrow(/Infrastructure extension cannot be disabled/)

      // [2] feature builtin（pi-goal）禁用应成功（feature 现在可禁）
      await expect(service.toggleExtension('@zhushanwen/pi-goal', false))
        .resolves.toBeUndefined()
      // 落盘到 disabled-packages.json（用 npm: 前缀，pi-goal 非 discovery 源）
      const disabledPath = join(testSettingsDir, 'disabled-packages.json')
      expect(existsSync(disabledPath)).toBe(true)
      const raw = readFileSync(disabledPath, 'utf-8')
      const data = JSON.parse(raw)
      expect(data.disabled).toContain('npm:@zhushanwen/pi-goal')

      // [3] builtin 可 enable（检查只拦截禁用，开启无害；原「allows enabling builtin packages」并入）
      await expect(service.toggleExtension('@zhushanwen/pi-goal', true))
        .resolves.toBeUndefined()
    })
  })

  // ── Task 3: ExtensionInstallError and error classification ────

  describe('ExtensionInstallError', () => {
    it('has code, message, and optional hint', () => {
      // 带 hint 构造
      const withHint = new ExtensionInstallError('not_found', 'Package not found', 'Check the package name')
      expect(withHint.code).toBe('not_found')
      expect(withHint.message).toBe('Package not found')
      expect(withHint.hint).toBe('Check the package name')
      expect(withHint).toBeInstanceOf(Error)
      expect(withHint).toBeInstanceOf(ExtensionInstallError)

      // 不带 hint 构造（原「works without hint」用例并入）
      const withoutHint = new ExtensionInstallError('network', 'Connection timeout')
      expect(withoutHint.code).toBe('network')
      expect(withoutHint.message).toBe('Connection timeout')
      expect(withoutHint.hint).toBeUndefined()
    })
  })

  describe('installExtension error classification', () => {
    it('classifies 404 errors as not_found', async () => {
      mockedInstallPackage.mockRejectedValue(new NpmInstallError('not_found', 'Package not found (404)'))

      try {
        await service.installExtension('npm:nonexistent-pkg')
        expect.unreachable('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(ExtensionInstallError)
        expect((e as ExtensionInstallError).code).toBe('not_found')
      }
    })

    it('classifies E404 errors as not_found', async () => {
      mockedInstallPackage.mockRejectedValue(new Error('npm ERR! E404 Package not found'))

      try {
        await service.installExtension('npm:e404-pkg')
        expect.unreachable('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(ExtensionInstallError)
        expect((e as ExtensionInstallError).code).toBe('not_found')
      }
    })

    it('classifies other npm errors as network', async () => {
      mockedInstallPackage.mockRejectedValue(new NpmInstallError('network', 'Connection timeout'))

      try {
        await service.installExtension('npm:timeout-pkg')
        expect.unreachable('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(ExtensionInstallError)
        expect((e as ExtensionInstallError).code).toBe('network')
      }
    })

    it('classifies invalid pi extension as not_extension', async () => {
      mockedInstallPackage.mockResolvedValue(undefined)
      mockedUninstallPackage.mockResolvedValue(undefined)
      const pkgDir = join(testSettingsDir, 'npm', 'node_modules', 'lodash')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: 'lodash',
        version: '4.17.21',
      }), 'utf-8')

      try {
        await service.installExtension('npm:lodash')
        expect.unreachable('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(ExtensionInstallError)
        expect((e as ExtensionInstallError).code).toBe('not_extension')
        // message 文案（原「throws when package is not a valid pi extension」用例的断言并入）
        expect((e as Error).message).toMatch(/not a valid pi extension/)
      }
    })
  })

  // ── Task 4: installLocalDirectory, installGitRepository, finishInstall ──

  describe('installLocalDirectory', () => {
    it('throws for non-existent path', async () => {
      await expect(service.installLocalDirectory('/nonexistent/path'))
        .rejects.toThrow('does not exist')
    })

    it('throws for non-directory path', async () => {
      const filePath = join(testSettingsDir, 'some-file.txt')
      writeFileSync(filePath, 'hello', 'utf-8')

      await expect(service.installLocalDirectory(filePath))
        .rejects.toThrow('not a directory')
    })

    it('discovers extensions from a local directory with single pi extension', async () => {
      const sourceDir = join(testSettingsDir, 'source-ext')
      const extDir = join(sourceDir, 'my-pi-ext')
      mkdirSync(extDir, { recursive: true })
      writeFileSync(join(extDir, 'package.json'), JSON.stringify({
        name: 'pi-my-ext',
        version: '1.0.0',
        description: 'A test extension',
        keywords: ['pi-package'],
      }), 'utf-8')

      const result = await service.installLocalDirectory(sourceDir)

      try {
        expect(result.tempDir).toContain('ext-scan-')
        expect(result.candidates).toHaveLength(1)
        expect(result.candidates[0].name).toBe('pi-my-ext')
        expect(result.candidates[0].version).toBe('1.0.0')
      } finally {
        try { rmSync(result.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
      }
    })

    it('discovers extensions from a directory that IS a pi extension itself', async () => {
      const sourceDir = join(testSettingsDir, 'source-ext-single')
      mkdirSync(sourceDir, { recursive: true })
      writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
        name: 'pi-direct-ext',
        version: '2.0.0',
        description: 'Direct extension',
        pi: { type: 'extension' },
      }), 'utf-8')

      const result = await service.installLocalDirectory(sourceDir)

      try {
        expect(result.candidates).toHaveLength(1)
        expect(result.candidates[0].name).toBe('pi-direct-ext')
      } finally {
        try { rmSync(result.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
      }
    })

    it('根即 extension：dirName 是源目录名（非 tempDir basename），finishInstall 回路完整', async () => {
      // 回归测试：源目录本身就是单个 pi extension 时，dirName 必须是源目录 basename，
      // 而非 tempDir 的 basename（"ext-scan-xxxx"）。否则 finishInstall 找不到子目录。
      const sourceDir = join(testSettingsDir, 'ask-user')
      mkdirSync(sourceDir, { recursive: true })
      writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
        name: 'pi-ask-user',
        version: '0.1.0',
        description: 'single ext at root',
        keywords: ['pi-package'],
      }), 'utf-8')
      writeFileSync(join(sourceDir, 'index.ts'), '', 'utf-8')

      const result = await service.installLocalDirectory(sourceDir)

      try {
        expect(result.candidates).toHaveLength(1)
        // dirName 是源目录名，不是 tempDir basename（"ext-scan-xxxx"）
        expect(result.candidates[0].dirName).toBe('ask-user')
        expect(result.tempDir).toContain('ext-scan-') // tempDir 名仍带前缀，但 dirName 不等于它

        // finishInstall 回路：用返回的 tempDir + dirName 完成安装
        await service.finishInstall(result.tempDir, [result.candidates[0].dirName])
        const extensionsDir = join(testSettingsDir, 'extensions')
        expect(existsSync(join(extensionsDir, 'ask-user', 'package.json'))).toBe(true)
      } finally {
        try { rmSync(result.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
      }
    })

    it('returns empty candidates when no valid extensions found', async () => {
      const sourceDir = join(testSettingsDir, 'source-empty')
      mkdirSync(sourceDir, { recursive: true })

      const result = await service.installLocalDirectory(sourceDir)

      try {
        expect(result.candidates).toHaveLength(0)
      } finally {
        try { rmSync(result.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
      }
    })
  })

  describe('installGitRepository', () => {
    it('throws when git clone fails', async () => {
      mockedExecFileSync.mockImplementation(() => {
        throw new Error('git clone failed: repository not found')
      })

      await expect(service.installGitRepository('https://github.com/nonexistent/repo.git'))
        .rejects.toThrow('git clone failed')
    })

    it('RT-8#4: 依赖安装失败（failed 非空）→ 抛 deps_failed（code+hint+清单），tempDir 回收，不进发现/登记', async () => {
      // clone 成功且仓库根有 package.json（触发 installDeps 路径）
      mockedExecFileSync.mockImplementation((_cmd: string, args?: readonly string[]) => {
        if (args?.[0] === 'clone') {
          const targetDir = args[4] ?? ''
          if (targetDir) {
            mkdirSync(targetDir, { recursive: true })
            writeFileSync(join(targetDir, 'package.json'), JSON.stringify({
              name: 'dep-repo',
              dependencies: { 'some-dep': '^1.0.0' },
            }), 'utf-8')
          }
        }
        return ''
      })
      mockedInstallDependencies.mockResolvedValueOnce({
        failed: [{ name: 'some-dep', error: 'network unreachable' }],
      })

      // 此前此处仅 warn 后继续（"Non-fatal"）→ 缺依赖扩展按「已安装」走完发现/登记，
      // 以子进程崩溃形式延后暴露；现抛 deps_failed（ExtensionInstallError 透传范式，
      // 消息层 sendInstallError 转 error envelope code/hint 到前端）
      const err: unknown = await service.installGitRepository('https://github.com/user/dep-repo.git')
        .then(
          () => { throw new Error('expected installGitRepository to reject with deps_failed') },
          (e) => e,
        )
      expect(err).toBeInstanceOf(ExtensionInstallError)
      expect(err).toMatchObject({
        code: 'deps_failed',
        message: expect.stringMatching(/some-dep: network unreachable/),
        hint: expect.stringMatching(/重试|retry/),
      })

      // tempDir 已回收（tmp 下无 ext-scan-* 残留半成品）
      const tmpRoot = join(testSettingsDir, 'tmp')
      expect(existsSync(tmpRoot) ? readdirSync(tmpRoot).filter(n => n.startsWith('ext-scan-')) : []).toEqual([])
    })

    it('discovers extensions from a cloned git repo', async () => {
      // Mock: when git clone is called via execFileSync, create the extension structure in the target dir
      mockedExecFileSync.mockImplementation((_cmd: string, args?: readonly string[]) => {
        if (args?.[0] === 'clone') {
          // git clone args: ['clone', '--depth', '1', url, targetDir]
          const targetDir = args[4] ?? ''
          if (targetDir) {
            mkdirSync(targetDir, { recursive: true })
            const extDir = join(targetDir, 'packages', 'pi-cloned-ext')
            mkdirSync(extDir, { recursive: true })
            writeFileSync(join(extDir, 'package.json'), JSON.stringify({
              name: 'pi-cloned-ext',
              version: '0.5.0',
              description: 'A cloned extension',
              keywords: ['pi-package'],
            }), 'utf-8')
          }
        }
        return ''
      })

      const result = await service.installGitRepository('https://github.com/user/pi-ext-repo.git')

      expect(result.tempDir).toContain('ext-scan-')
      expect(result.candidates.length).toBeGreaterThanOrEqual(1)
      expect(result.candidates.some(c => c.name === 'pi-cloned-ext')).toBe(true)

      // Cleanup
      try { rmSync(result.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
    })

    it('clone 到 tempDir/<repoName>/ 子目录，dirName 是仓库名非 tempDir basename', async () => {
      // 回归：仓库根本身是单个 extension 时，clone 目标是 tempDir/repoName/，
      // discoverExtensions 走子目录扫描，dirName = repoName，finishInstall 回路完整。
      mockedExecFileSync.mockImplementation((_cmd: string, args?: readonly string[]) => {
        if (args?.[0] === 'clone') {
          const targetDir = args[4] ?? ''
          if (targetDir) {
            mkdirSync(targetDir, { recursive: true })
            // 仓库根本身就是 extension（package.json 直接在 targetDir 下）
            writeFileSync(join(targetDir, 'package.json'), JSON.stringify({
              name: 'pi-single-repo',
              version: '1.0.0',
              description: 'repo root IS the extension',
              keywords: ['pi-package'],
            }), 'utf-8')
            writeFileSync(join(targetDir, 'index.ts'), '', 'utf-8')
          }
        }
        return ''
      })

      const result = await service.installGitRepository('https://github.com/user/pi-single-repo.git')

      try {
        expect(result.candidates).toHaveLength(1)
        // repoName = pi-single-repo（URL 末段去 .git）
        expect(result.candidates[0].dirName).toBe('pi-single-repo')
        expect(result.tempDir).toContain('ext-scan-')

        // finishInstall 回路
        await service.finishInstall(result.tempDir, [result.candidates[0].dirName])
        const extensionsDir = join(testSettingsDir, 'extensions')
        expect(existsSync(join(extensionsDir, 'pi-single-repo', 'package.json'))).toBe(true)
      } finally {
        try { rmSync(result.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
      }
    })
  })

  describe('finishInstall', () => {
    it('copies selected extensions to extensions dir and cleans up temp', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-finish')
      const extA = join(tempDir, 'ext-a')
      const extB = join(tempDir, 'ext-b')
      mkdirSync(extA, { recursive: true })
      mkdirSync(extB, { recursive: true })
      writeFileSync(join(extA, 'package.json'), JSON.stringify({
        name: 'pi-ext-a', version: '1.0.0', description: 'A', keywords: ['pi-package'],
      }), 'utf-8')
      writeFileSync(join(extB, 'package.json'), JSON.stringify({
        name: 'pi-ext-b', version: '1.0.0', description: 'B', keywords: ['pi-package'],
      }), 'utf-8')

      // 全新安装（destDir 不存在）走 tmp+rename 直装，返回空失败清单
      // （原「全新安装（destDir 不存在）：tmp+rename 直装成功，返回空失败清单」并入）
      const failures = await service.finishInstall(tempDir, ['ext-a', 'ext-b'])
      expect(failures).toEqual([])

      const extensionsDir = join(testSettingsDir, 'extensions')
      expect(existsSync(join(extensionsDir, 'ext-a', 'package.json'))).toBe(true)
      expect(existsSync(join(extensionsDir, 'ext-b', 'package.json'))).toBe(true)
      expect(existsSync(tempDir)).toBe(false)
    })

    it('only installs selected extensions, not all', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-partial')
      const extA = join(tempDir, 'ext-a')
      const extB = join(tempDir, 'ext-b')
      mkdirSync(extA, { recursive: true })
      mkdirSync(extB, { recursive: true })
      writeFileSync(join(extA, 'package.json'), JSON.stringify({
        name: 'pi-ext-a', version: '1.0.0', description: 'A', keywords: ['pi-package'],
      }), 'utf-8')
      writeFileSync(join(extB, 'package.json'), JSON.stringify({
        name: 'pi-ext-b', version: '1.0.0', description: 'B', keywords: ['pi-package'],
      }), 'utf-8')

      await service.finishInstall(tempDir, ['ext-a'])

      const extensionsDir = join(testSettingsDir, 'extensions')
      expect(existsSync(join(extensionsDir, 'ext-a'))).toBe(true)
      expect(existsSync(join(extensionsDir, 'ext-b'))).toBe(false)
    })

    it('throws when selected extension does not exist in temp dir', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-missing')
      mkdirSync(tempDir, { recursive: true })

      await expect(service.finishInstall(tempDir, ['nonexistent']))
        .rejects.toThrow('not found in')
    })

    it('rejects symlink extension in temp dir', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-symlink')
      mkdirSync(tempDir, { recursive: true })
      // Create a symlink pointing to a real dir outside tempDir
      const targetDir = join(testSettingsDir, 'symlink-target')
      mkdirSync(targetDir, { recursive: true })
      writeFileSync(join(targetDir, 'package.json'), '{}', 'utf-8')
      symlinkSync(targetDir, join(tempDir, 'evil-link'))

      await expect(service.finishInstall(tempDir, ['evil-link']))
        .rejects.toThrow('symlink')
    })

    // ── RT-6#1 原子换代失败路径（cp/rename 抛错 → 旧目录保留 + tmp 清理 + 失败聚合）──
    // node:fs 部分替换：cpSync 对源路径含 fail-cp 标记时抛错；renameSync 对 from
    // 路径含 .tmp- 标记（换代「顶上」一步）时抛错，其余全部委托原实现——
    // 换代中断后的备份恢复（.old- → destDir）走原实现，才能断言恢复真实发生。
    it('cpSync 失败：旧目录内容原样保留、tmp 被清理、单包失败不阻断其余包、失败聚合进返回清单', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-cp-fail')
      for (const name of ['fail-cp', 'ok-ext']) {
        const src = join(tempDir, name)
        mkdirSync(src, { recursive: true })
        writeFileSync(join(src, 'package.json'), JSON.stringify({
          name: `pi-${name}`, version: '1.0.0', description: name, keywords: ['pi-package'],
        }), 'utf-8')
      }
      // 预置旧版本 fail-cp（marker 断言旧内容不被先毁后写吞掉）
      const extensionsDir = join(testSettingsDir, 'extensions')
      const oldDir = join(extensionsDir, 'fail-cp')
      mkdirSync(oldDir, { recursive: true })
      writeFileSync(join(oldDir, 'old-version.txt'), 'v1-old-content', 'utf-8')

      const failures = await service.finishInstall(tempDir, ['fail-cp', 'ok-ext'])

      // 失败聚合进返回清单（仅 fail-cp，错误消息透传 mock 的异常文案）
      expect(failures).toHaveLength(1)
      expect(failures[0]!.dirName).toBe('fail-cp')
      expect(failures[0]!.error).toContain('simulated copy failure')
      // 旧目录内容原样保留（先毁后写缺陷的回归断言）
      expect(readFileSync(join(extensionsDir, 'fail-cp', 'old-version.txt'), 'utf-8')).toBe('v1-old-content')
      // tmp 半成品被清理，无 .tmp- / .old- 残留
      expect(readdirSync(extensionsDir).some((e) => e.includes('.tmp-') || e.includes('.old-'))).toBe(false)
      // 单包失败不阻断其余包：ok-ext 正常装入
      expect(existsSync(join(extensionsDir, 'ok-ext', 'package.json'))).toBe(true)
    })

    it('renameSync 换代失败：备份恢复旧目录、tmp 被清理、失败聚合进返回清单', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-rename-fail')
      const src = join(tempDir, 'ext-a')
      mkdirSync(src, { recursive: true })
      writeFileSync(join(src, 'package.json'), JSON.stringify({
        name: 'pi-ext-a', version: '2.0.0', description: 'A', keywords: ['pi-package'],
      }), 'utf-8')
      // 预置旧版本 ext-a
      const extensionsDir = join(testSettingsDir, 'extensions')
      const oldDir = join(extensionsDir, 'ext-a')
      mkdirSync(oldDir, { recursive: true })
      writeFileSync(join(oldDir, 'old-version.txt'), 'v1-old-content', 'utf-8')
      // 打开 rename 失败注入（仅 ext-a 的 tmp 换代一步抛错）
      fsFailState.failRenameMarker = 'ext-a'

      const failures = await service.finishInstall(tempDir, ['ext-a'])

      expect(failures).toHaveLength(1)
      expect(failures[0]!.dirName).toBe('ext-a')
      expect(failures[0]!.error).toContain('ENOTEMPTY')
      // 换代中断后旧版本经备份恢复（非半目录、非丢失）
      expect(readFileSync(join(extensionsDir, 'ext-a', 'old-version.txt'), 'utf-8')).toBe('v1-old-content')
      // tmp 与备份均被清理（恢复后备份已不在）
      expect(readdirSync(extensionsDir).some((e) => e.includes('.tmp-') || e.includes('.old-'))).toBe(false)
    })

    // 深防御分支 1（RT-6#1）：顶上失败后「恢复也失败」——抛错必须带 destDir 与
    // backupDir 路径（旧内容仍在盘可手工找回的承诺），绝不静默丢弃。
    it('renameSync 顶上与恢复双失败：失败消息带 destDir/backupDir 路径与两侧错误，旧内容仍在备份目录', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-restore-also-fail')
      const src = join(tempDir, 'ext-restore-fail')
      mkdirSync(src, { recursive: true })
      writeFileSync(join(src, 'package.json'), JSON.stringify({
        name: 'pi-ext-restore-fail', version: '2.0.0', description: 'R', keywords: ['pi-package'],
      }), 'utf-8')
      // 预置旧版本 ext-restore-fail
      const extensionsDir = join(testSettingsDir, 'extensions')
      const destDir = join(extensionsDir, 'ext-restore-fail')
      mkdirSync(destDir, { recursive: true })
      writeFileSync(join(destDir, 'old-version.txt'), 'v1-old-content', 'utf-8')
      // 双注入：顶上（.tmp- → destDir）与恢复（.old- → destDir）两步 rename 均抛错
      fsFailState.failRenameMarker = 'ext-restore-fail'
      fsFailState.failRestoreRenameMarker = 'ext-restore-fail'

      const failures = await service.finishInstall(tempDir, ['ext-restore-fail'])

      expect(failures).toHaveLength(1)
      expect(failures[0]!.dirName).toBe('ext-restore-fail')
      const err = failures[0]!.error
      // 错误消息承诺旧版本所在备份路径 + 透传两侧根因（顶上 ENOTEMPTY / 恢复 EPERM）
      expect(err).toContain('restore also failed')
      expect(err).toContain(`destDir=${destDir}`)
      expect(err).toContain('ENOTEMPTY: simulated rename failure')
      expect(err).toContain('EPERM: simulated restore rename failure')
      // 备份目录名含运行期 token（pid-ts），按前缀定位后核对路径承诺与旧内容在盘
      const backupEntry = readdirSync(extensionsDir).find((e) => e.startsWith('ext-restore-fail.old-'))
      expect(backupEntry).toBeDefined()
      const backupDir = join(extensionsDir, backupEntry!)
      expect(err).toContain(`old version preserved at ${backupDir}`)
      expect(readFileSync(join(backupDir, 'old-version.txt'), 'utf-8')).toBe('v1-old-content')
      // 换代未完成且恢复也未完成：destDir 不存在（内容全在备份目录，未静默丢弃）
      expect(existsSync(destDir)).toBe(false)
    })

    // 深防御分支 2（RT-6#1）：删备份失败——换代已成功，仅磁盘残留，best-effort
    // 告警不上报（不进失败清单）。
    it('备份清理 rmSync 失败：换代成功且失败清单为空，best-effort warn 带备份路径、备份残留', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-backup-cleanup-fail')
        const src = join(tempDir, 'ext-cleanup-fail')
        mkdirSync(src, { recursive: true })
        writeFileSync(join(src, 'package.json'), JSON.stringify({
          name: 'pi-ext-cleanup-fail', version: '2.0.0', description: 'C', keywords: ['pi-package'],
        }), 'utf-8')
        // 预置旧版本 ext-cleanup-fail
        const extensionsDir = join(testSettingsDir, 'extensions')
        const destDir = join(extensionsDir, 'ext-cleanup-fail')
        mkdirSync(destDir, { recursive: true })
        writeFileSync(join(destDir, 'old-version.txt'), 'v1-old-content', 'utf-8')
        // 仅注入备份清理失败（路径含 .old- 的 rmSync）；rename 全走原实现 → 换代成功
        fsFailState.failRmBackupMarker = 'ext-cleanup-fail'

        const failures = await service.finishInstall(tempDir, ['ext-cleanup-fail'])

        // 换代已成功：destDir 是新版本内容，且不进失败清单（磁盘残留仅 best-effort）
        expect(failures).toEqual([])
        expect(JSON.parse(readFileSync(join(destDir, 'package.json'), 'utf-8')).version).toBe('2.0.0')
        // 备份目录残留（注入的 rmSync 失败未影响换代）+ warn 告警带备份路径与根因
        const backupEntry = readdirSync(extensionsDir).find((e) => e.startsWith('ext-cleanup-fail.old-'))
        expect(backupEntry).toBeDefined()
        const backupDir = join(extensionsDir, backupEntry!)
        const warned = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n')
        expect(warned).toContain('failed to cleanup backup dir')
        expect(warned).toContain(backupDir)
        expect(warned).toContain('EPERM: simulated backup cleanup failure')
        expect(readFileSync(join(backupDir, 'old-version.txt'), 'utf-8')).toBe('v1-old-content')
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

  describe('cancelInstall', () => {
    it('cleans up valid temp directory', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-test-cancel')
      mkdirSync(tempDir, { recursive: true })
      writeFileSync(join(tempDir, 'marker.txt'), 'test', 'utf-8')

      await service.cancelInstall(tempDir)

      expect(existsSync(tempDir)).toBe(false)
    })

    it('throws for path outside allowedPrefixes', async () => {
      await expect(service.cancelInstall('/tmp/outside-foo'))
        .rejects.toThrow()
    })

    it('handles non-existent temp dir gracefully', async () => {
      const tempDir = join(testSettingsDir, 'tmp', 'ext-scan-nonexistent-cancel')
      // Should not throw — rmSync force:true is idempotent
      await expect(service.cancelInstall(tempDir)).resolves.toBeUndefined()
    })
  })

  describe('installGitRepository URL validation', () => {
    it('rejects http:// URLs (SSRF prevention)', async () => {
      await expect(service.installGitRepository('http://169.254.169.254/latest/meta-data/'))
        .rejects.toThrow('Invalid Git URL')
    })

    it('rejects git:// URLs', async () => {
      await expect(service.installGitRepository('git://github.com/user/repo.git'))
        .rejects.toThrow('Invalid Git URL')
    })

    it('rejects ftp:// URLs', async () => {
      await expect(service.installGitRepository('ftp://example.com/repo'))
        .rejects.toThrow('Invalid Git URL')
    })

    it('accepts https:// URLs', async () => {
      mockedExecFileSync.mockImplementation(() => {
        throw new Error('git clone failed: test')
      })
      // Should fail with git clone error, not URL validation error
      await expect(service.installGitRepository('https://github.com/user/repo.git'))
        .rejects.toThrow('git clone failed')
    })
  })

  describe('scanExtensions with discovery dirs', () => {
    // discovery.json 中的 extension 目录分两类：绝对路径（全局有效）与相对路径（项目级）。
    // 这组测试验证拆分契约：绝对路径进 scanExtensions 全局视图，相对路径只进 session 启动（getDiscoveredAndDisabled）。
    // 注意 discovery 扩展入口复刻 pi 原生扫描：扫描结果是「入口路径」（单文件 *.ts 或 <ext>/index.ts），
    // 而非扩展目录本身——ExtensionInfo.name 取入口路径 basename，readPkgMeta 也以入口为基准读 package.json。
    // 因此 fixture 用单文件 my-discovery-ext.ts（name = 'my-discovery-ext.ts'），可测 toggleExtension 的 discovery:<name> 串联回路。
    let discoveryService: ExtensionService
    let discoverySettingsDir: string

    beforeEach(() => {
      vi.clearAllMocks()
      discoverySettingsDir = mkdtempSync(join(tmpdir(), 'ext-discovery-test-'))
      writeFileSync(join(discoverySettingsDir, 'settings.json'), JSON.stringify({ packages: [] }), 'utf-8')
      mkdirSync(join(discoverySettingsDir, 'npm'), { recursive: true })
      writeFileSync(join(discoverySettingsDir, 'npm', 'package.json'), JSON.stringify({ private: true }), 'utf-8')
    })

    afterEach(() => {
      try { rmSync(discoverySettingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* ignore */ }
    })

    /**
     * 构造带 configStore 的 service（复刻主 beforeEach 的端口装配，额外注入 configStore）。
     * 只需 getExtensionDirs，其余 IConfigStore 方法测试不触达，按既定 partial-mock 惯例 cast。
     */
    const buildService = (configStore: { getExtensionDirs: () => string[] }): ExtensionService => new ExtensionService({
      settingsDir: discoverySettingsDir,
      // 相对路径 discovery 目录按 projectRoot resolve，测试用 discoverySettingsDir 作 base
      projectRoot: discoverySettingsDir,
      installer: new NpmGitInstaller(),
      resolver: new ExtensionResolver({
        settingsDir: discoverySettingsDir,
        thirdPartyDir: join(discoverySettingsDir, 'extensions'),
        npmDir: join(discoverySettingsDir, 'npm'),
      }),
      extensionSettings: new PiExtensionSettings(discoverySettingsDir),
      extensionsDir: join(discoverySettingsDir, 'extensions'),
      npmDir: join(discoverySettingsDir, 'npm'),
      tmpDir: join(discoverySettingsDir, 'tmp'),
      configStore: configStore as unknown as IConfigStore,
    })

    it('absolute-path discovery dir 中的扩展在 scanExtensions 可见，source=discovery', async () => {
      // 在绝对路径 discovery 目录下放一个单文件 pi extension 入口
      const discDir = join(discoverySettingsDir, 'discovery-exts')
      mkdirSync(discDir, { recursive: true })
      writeFileSync(join(discDir, 'my-discovery-ext.ts'),
        '// discovery ext entry', 'utf-8')

      const configStore = { getExtensionDirs: () => [discDir] } // 绝对路径
      discoveryService = buildService(configStore)

      const extensions = await discoveryService.scanExtensions()
      const discExt = extensions.find(e => e.source === 'discovery')
      expect(discExt).toBeDefined()
      expect(discExt!.source).toBe('discovery')
      expect(discExt!.enabled).toBe(true)
      // 单文件入口：name/dirName = 入口路径 basename，path 指向入口文件
      expect(discExt!.name).toBe('my-discovery-ext.ts')
      expect(discExt!.path).toBe(join(discDir, 'my-discovery-ext.ts'))
    })

    it('toggleExtension(false) 后 discovery 扩展 enabled=false（disabled-packages.json 按 discovery:<name> 隔离）', async () => {
      const discDir = join(discoverySettingsDir, 'discovery-exts')
      mkdirSync(discDir, { recursive: true })
      writeFileSync(join(discDir, 'my-discovery-ext.ts'), '// entry', 'utf-8')

      const configStore = { getExtensionDirs: () => [discDir] }
      discoveryService = buildService(configStore)

      const before = await discoveryService.scanExtensions()
      const discExt = before.find(e => e.source === 'discovery')!
      expect(discExt).toBeDefined()

      // 用扫描出的 name 禁用——discovery 源走 discovery:<name> 机制（#2 与 npm 源隔离）
      await discoveryService.toggleExtension(discExt.name, false)

      const after = await discoveryService.scanExtensions()
      const discExtAfter = after.find(e => e.name === discExt.name)!
      expect(discExtAfter.enabled).toBe(false)

      // disabled-packages.json 落盘 discovery:<name>（#2 源隔离）
      const disabledRaw = readFileSync(join(discoverySettingsDir, 'disabled-packages.json'), 'utf-8')
      const disabledData = JSON.parse(disabledRaw) as { disabled: string[] }
      expect(disabledData.disabled).toContain(`discovery:${discExt.name}`)
      // 不应误写 npm: 前缀（避免与同名 npm 扩展串扰）
      expect(disabledData.disabled).not.toContain(`npm:${discExt.name}`)

      // 再启用，状态恢复 enabled=true
      await discoveryService.toggleExtension(discExt.name, true)
      const reEnabled = await discoveryService.scanExtensions()
      const discExtReEnabled = reEnabled.find(e => e.name === discExt.name)!
      expect(discExtReEnabled.enabled).toBe(true)
    })

    it('relative-path discovery dir 不进 scanExtensions 全局视图（拆分契约）', async () => {
      // 相对路径 discovery 目录：依赖 projectRoot，项目级，只 session 启动按 cwd resolve 加载
      const relDirName = 'relative-exts'
      mkdirSync(join(discoverySettingsDir, relDirName), { recursive: true })
      writeFileSync(join(discoverySettingsDir, relDirName, 'rel-ext.ts'), '// rel entry', 'utf-8')

      // configStore 返回相对路径（projectRoot = discoverySettingsDir，故能 resolve 到上面造的目录）
      const configStore = { getExtensionDirs: () => [relDirName] }
      discoveryService = buildService(configStore)

      // 全局视图不应含相对路径 discovery 扩展
      const scanResult = await discoveryService.scanExtensions()
      expect(scanResult.filter(e => e.source === 'discovery')).toHaveLength(0)

      // 但 session 启动（getDiscoveredAndDisabled）按 cwd resolve 后应含相对路径 discovery 扩展
      const { discovered } = await discoveryService.getDiscoveredAndDisabled(discoverySettingsDir)
      const discoveryEntries = discovered.filter(d => d.source === 'discovery')
      expect(discoveryEntries).toHaveLength(1)
      expect(discoveryEntries[0].path).toBe(join(discoverySettingsDir, relDirName, 'rel-ext.ts'))
    })
  })

  describe('installLocalDirectory path security', () => {
    it('rejects paths outside home and tmp', async () => {
      // 传白名单外的已存在目录（/etc，macOS 上 realpath 为 /private/etc，同样是白名单外
      // 真目录）：先过 exists 与 isDirectory 判定，拒绝真正来自白名单分支。
      // （此前传 /etc/passwd 文件，拒绝来自 not-a-directory 分支，白名单检查从未被触达）
      await expect(service.installLocalDirectory('/etc'))
        .rejects.toThrow(/Source path must be under home directory or \/tmp/)
    })

    it('accepts valid extension directory under $HOME (whitelist passthrough)', async () => {
      // 正向探测白名单检查通过路径：HOME 指向 fakeHome，fakeHome 下的合法 pi 扩展目录
      // 必须通过 exists → isDirectory → 白名单三段检查并成功返回候选。
      // （原「rejects non-directory paths under home」的拒绝实际来自 not-a-directory
      // 分支，白名单判定从未被触达；非目录拒绝语义由「throws for non-directory path」
      // 用例覆盖，此处不再重复。）
      // 边界说明：fakeHome 位于 os.tmpdir() 树内（fs-guard 约束），即使 homedir() 回归为
      // 不读 $HOME，该路径仍在 tmp 白名单内通过——本用例钉住「$HOME 指向目录下的合法扩展
      // 可通过白名单检查」，不区分白名单命中来自 home 分支还是 tmp 分支。
      const realHome = process.env.HOME
      const fakeHome = mkdtempSync(join(tmpdir(), 'extsvc-home-'))
      process.env.HOME = fakeHome
      try {
        const extDir = join(fakeHome, 'my-home-ext')
        mkdirSync(extDir, { recursive: true })
        writeFileSync(join(extDir, 'package.json'), JSON.stringify({
          name: 'pi-home-ext',
          version: '1.0.0',
          description: 'ext under fake home',
          keywords: ['pi-package'],
        }), 'utf-8')

        const result = await service.installLocalDirectory(extDir)
        try {
          expect(result.candidates).toHaveLength(1)
          expect(result.candidates[0]!.name).toBe('pi-home-ext')
        } finally {
          rmSync(result.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
        }
      } finally {
        process.env.HOME = realHome
        rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })

  // ── Phase 4: migrateBuiltinExtensions（清理旧版 mandatory npm install 遗留）──

  describe('migrateBuiltinExtensions', () => {
    /** 9 个 builtin 包名（与 shared/mandatory-extensions.json SSOT 对齐） */
    const builtinNames = [
      '@zhushanwen/pi-ask-user',
      '@zhushanwen/pi-goal',
      '@zhushanwen/pi-todo',
      '@zhushanwen/pi-pending-notifications',
      '@zhushanwen/pi-subagent-workflow',
      '@zhushanwen/pi-structured-output',
      '@zhushanwen/pi-permission',
      '@zhushanwen/pi-scheduler',
      '@zhushanwen/pi-rename-session',
    ]
    /** 一个不属于 builtin 的 user 包（迁移后必须保留） */
    const userPkg = 'npm:user-installed-pkg'
    /** infrastructure 级 builtin（不可禁，disabled 记录属残留，迁移清除） */
    const infraNames = ['@zhushanwen/pi-pending-notifications', '@zhushanwen/pi-structured-output']
    /** feature 级 builtin（可禁，disabled 记录是用户合法状态，迁移必须保留，M6a-02） */
    const featureNames = builtinNames.filter(n => !infraNames.includes(n))

    it('清理 3 个数据文件中的 builtin 包记录，user 记录保留', async () => {
      // settings.json packages[]：builtin + user
      const settingsPath = join(testSettingsDir, 'settings.json')
      writeFileSync(settingsPath, JSON.stringify({
        packages: [...builtinNames.map(n => `npm:${n}`), userPkg],
      }), 'utf-8')

      // auto-upgrade-packages.json：builtin + user
      writeFileSync(join(testSettingsDir, 'auto-upgrade-packages.json'), JSON.stringify({
        autoUpgrade: [...builtinNames.map(n => `npm:${n}`), userPkg],
      }), 'utf-8')

      // disabled-packages.json：builtin（infra + feature）+ user
      writeFileSync(join(testSettingsDir, 'disabled-packages.json'), JSON.stringify({
        disabled: [...builtinNames.map(n => `npm:${n}`), userPkg],
      }), 'utf-8')

      await service.migrateBuiltinExtensions()

      // settings.json：builtin 清除，user 保留
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      for (const n of builtinNames) {
        expect(settings.packages).not.toContain(`npm:${n}`)
      }
      expect(settings.packages).toContain(userPkg)

      // auto-upgrade-packages.json：builtin 清除，user 保留
      const autoRaw = readFileSync(join(testSettingsDir, 'auto-upgrade-packages.json'), 'utf-8')
      const auto = JSON.parse(autoRaw) as { autoUpgrade: string[] }
      for (const n of builtinNames) {
        expect(auto.autoUpgrade).not.toContain(`npm:${n}`)
      }
      expect(auto.autoUpgrade).toContain(userPkg)

      // disabled-packages.json（M6a-02）：infrastructure builtin 清除（残留），
      // feature builtin 保留（用户合法禁用状态），user 保留
      const disabledRaw = readFileSync(join(testSettingsDir, 'disabled-packages.json'), 'utf-8')
      const disabled = JSON.parse(disabledRaw) as { disabled: string[] }
      for (const n of infraNames) {
        expect(disabled.disabled).not.toContain(`npm:${n}`)
      }
      for (const n of featureNames) {
        expect(disabled.disabled).toContain(`npm:${n}`)
      }
      expect(disabled.disabled).toContain(userPkg)
    })

    it('禁用 feature builtin 后迁移保留 disabled（模拟 boot，M6a-02）', async () => {
      // 用户禁用 feature builtin（toggleExtension 落盘 npm:<name>）
      const disabledPath = join(testSettingsDir, 'disabled-packages.json')
      writeFileSync(disabledPath, JSON.stringify({
        disabled: ['npm:@zhushanwen/pi-goal', 'npm:@zhushanwen/pi-subagent-workflow'],
      }), 'utf-8')
      // 旧机制遗留：settings.json packages[] 有同包 npm 记录（迁移应清除）
      writeFileSync(join(testSettingsDir, 'settings.json'), JSON.stringify({
        packages: ['npm:@zhushanwen/pi-goal'],
      }), 'utf-8')

      // 模拟 boot 迁移
      await service.migrateBuiltinExtensions()

      // disabled 保留：feature builtin 禁用状态跨重启持久
      const disabled = JSON.parse(readFileSync(disabledPath, 'utf-8')) as { disabled: string[] }
      expect(disabled.disabled).toContain('npm:@zhushanwen/pi-goal')
      expect(disabled.disabled).toContain('npm:@zhushanwen/pi-subagent-workflow')
      // packages[] 仍清理（builtin 不可安装，该记录永远不该存在）
      const settings = JSON.parse(readFileSync(join(testSettingsDir, 'settings.json'), 'utf-8'))
      expect(settings.packages).not.toContain('npm:@zhushanwen/pi-goal')
    })

    it('迁移清除 infrastructure builtin 的 disabled 残留（M6a-02）', async () => {
      // 旧 mandatory 机制/手动编辑残留的 infrastructure disabled 记录应被清除
      writeFileSync(join(testSettingsDir, 'disabled-packages.json'), JSON.stringify({
        disabled: ['npm:@zhushanwen/pi-pending-notifications', 'npm:@zhushanwen/pi-structured-output'],
      }), 'utf-8')

      await service.migrateBuiltinExtensions()

      // infrastructure disabled 全清后 disabled-packages.json 被 JsonStore 删除（空数组删文件行为）
      expect(existsSync(join(testSettingsDir, 'disabled-packages.json'))).toBe(false)
    })

    it('幂等：无 builtin 记录时不报错且数据不变', async () => {
      // 3 个文件只含 user 记录（无 builtin）
      const settingsPath = join(testSettingsDir, 'settings.json')
      writeFileSync(settingsPath, JSON.stringify({ packages: [userPkg] }), 'utf-8')
      writeFileSync(join(testSettingsDir, 'auto-upgrade-packages.json'), JSON.stringify({
        autoUpgrade: [userPkg],
      }), 'utf-8')
      writeFileSync(join(testSettingsDir, 'disabled-packages.json'), JSON.stringify({
        disabled: [userPkg],
      }), 'utf-8')

      await expect(service.migrateBuiltinExtensions()).resolves.toBeUndefined()

      // user 记录完整保留
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      expect(settings.packages).toEqual([userPkg])
      const auto = JSON.parse(readFileSync(join(testSettingsDir, 'auto-upgrade-packages.json'), 'utf-8')) as { autoUpgrade: string[] }
      expect(auto.autoUpgrade).toEqual([userPkg])
      const disabled = JSON.parse(readFileSync(join(testSettingsDir, 'disabled-packages.json'), 'utf-8')) as { disabled: string[] }
      expect(disabled.disabled).toEqual([userPkg])
    })

    it('幂等：3 个文件均不存在时不报错', async () => {
      // 删除 beforeEach 造的 settings.json，模拟全新安装（无任何历史文件）
      rmSync(join(testSettingsDir, 'settings.json'), { force: true })
      rmSync(join(testSettingsDir, 'disabled-packages.json'), { force: true })
      rmSync(join(testSettingsDir, 'auto-upgrade-packages.json'), { force: true })

      await expect(service.migrateBuiltinExtensions()).resolves.toBeUndefined()
    })
  })
})
});
// ======================================================================
// ← SEC-U2 WS transport hardening 节
// ======================================================================

// 集成门控（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）：本节每条用例
// 真端口 listen + 真 WebSocket 握手（connectAndAuth 4000ms 超时窗），负载下拉长无稳定上界，
// 移出默认单测层——门关时整节 skip，门开真跑。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `ws-listen-hardening${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
describe('SEC-U2 WS transport hardening (loopback + maxPayload + auth handshake)', () => {
  let cleanup: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanup) await fn()
    cleanup = []
  })

  it('SEC-U2 listen 显式绑 127.0.0.1（不对局域网开放）', async () => {
    const { conn, port } = await startManager(TEST_TOKEN)
    cleanup.push(() => conn.stop())
    // 绑定地址经 OS 视角断言（address() 返回实际绑定的地址族）
    const addr = (conn as unknown as { httpServer: { address(): { address: string; port: number } } }).httpServer.address()
    expect(addr.address).toBe('127.0.0.1')
    expect(addr.port).toBe(port)
  })

  it('SEC-U2 maxPayload 常量生效——超限消息连接被关闭', async () => {
    const { conn, port } = await startManager(TEST_TOKEN)
    cleanup.push(() => conn.stop())
    const { ws, authResult } = await connectAndAuth(port, TEST_TOKEN)
    expect(authResult.ok).toBe(true)

    // 发送超限消息（MAX_WS_PAYLOAD_BYTES + 1 字节的 JSON payload）——ws 库收到超限帧
    // 以 close 1009 (Message Too Big) 关闭连接
    const closed = waitClose(ws)
    const oversized = 'x'.repeat(MAX_WS_PAYLOAD_BYTES + 1024)
    ws.send(JSON.stringify({ type: 'ping', payload: { pad: oversized } }))
    const { code } = await closed
    expect([1009, 1006, 1005]).toContain(code)
  })

  it('SEC-U2 无 auth 的客户端被拒——pre-auth 业务消息被丢弃，auth 超时断开', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { conn, port } = await startManager(TEST_TOKEN)
      cleanup.push(() => conn.stop())
      const onMessage = (conn as unknown as { callbacks: { onMessage: (msg: ClientMessage) => void } }).callbacks.onMessage

      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      await new Promise<void>((resolve) => ws.once('open', () => resolve()))
      // auth 前发业务消息：静默丢弃（不进 handleMessage、不断开——等 auth 超时再断）
      ws.send(JSON.stringify({ type: 'plugin.toggle', id: 'evil-1', payload: { pluginId: 'x', enabled: false } }))
      // 丢弃路径的确定性完成信号 = 首条 pre-auth 必打的 warn（服务端逐条同步处理，
      // warn 已发生即该消息已按丢弃路径处理完毕）——替代固定 300ms 盲等
      await vi.waitFor(() => {
        expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('dropping pre-auth'))).toBe(true)
      }, { interval: 1 })
      expect(onMessage).not.toHaveBeenCalled()
      ws.close()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('SEC-U2 pre-auth 丢弃告警连接级频控——同一连接第二条非 auth 消息不再 warn', async () => {
    // code-harden P2：10s 握手窗口内逐条 warn 可刷屏，改为每连接只 warn 首条。
    // 断言按消息内容过滤计数（连接建立/停止的其它 warn 不计入）。
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { conn, port } = await startManager(TEST_TOKEN)
      cleanup.push(() => conn.stop())
      const droppingCalls = () => warnSpy.mock.calls.filter((c) => String(c[0]).includes('dropping pre-auth'))

      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      await new Promise<void>((resolve) => ws.once('open', () => resolve()))
      // 首条非 auth 消息：warn 一次（含消息 type）——warn 是丢弃路径的确定性产物，
      // 等它出现即该消息已处理完毕（替代固定 200ms 盲等）
      ws.send(JSON.stringify({ type: 'plugin.toggle', id: 'evil-1', payload: { pluginId: 'x', enabled: false } }))
      await vi.waitFor(() => {
        expect(droppingCalls().length).toBe(1)
      }, { interval: 1 })
      expect(String(droppingCalls()[0]?.[0])).toContain('type=plugin.toggle')
      // 第二条：静默丢弃，不再 warn。其处理完毕的确定性信号 = 随后的错误 token auth
      // 走完拒绝链（close 1008 到达）——WS 消息按序处理，close 到达即前一条已处理完
      const closed = waitClose(ws)
      ws.send(JSON.stringify({ type: 'plugin.toggle', id: 'evil-2', payload: { pluginId: 'x', enabled: false } }))
      ws.send(JSON.stringify({ type: 'auth', payload: { token: 'forged-after-drop' } }))
      const { code } = await closed
      expect(code).toBe(1008)
      expect(droppingCalls().length).toBe(1)
      ws.close()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('SEC-U2 错误 token 被拒（auth.result ok=false + close 1008）', async () => {
    const { conn, port } = await startManager(TEST_TOKEN)
    cleanup.push(() => conn.stop())

    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const closed = waitClose(ws)
    const authReply = new Promise<{ ok: boolean; reason?: string }>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data))
        if (msg.type === 'auth.result') resolve(msg.payload)
      })
    })
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    ws.send(JSON.stringify({ type: 'auth', payload: { token: 'forged-token-attempt' } }))

    const reply = await authReply
    expect(reply.ok).toBe(false)
    expect(reply.reason).toBe('bad_token')
    const { code } = await closed
    expect(code).toBe(1008)
  })

  it('SEC-U2 正确 token auth 后消息正常受理（onConnect + onMessage 触发）', async () => {
    const { conn, port, onMessage, onConnect } = await startManager(TEST_TOKEN)
    cleanup.push(() => conn.stop())

    const { ws, authResult } = await connectAndAuth(port, TEST_TOKEN)
    expect(authResult.ok).toBe(true)
    // auth 成功 → 连接入池 + initial state 通道打开
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(conn.clients.size).toBe(1)

    // auth 后业务消息正常路由
    const seen = new Promise<void>((resolve) => {
      const iv = setInterval(() => { if (onMessage.mock.calls.length > 0) { clearInterval(iv); resolve() } }, 20)
    })
    ws.send(JSON.stringify({ type: 'plugin.toggle', id: 'legit-1', payload: { pluginId: 'x', enabled: true } }))
    await seen
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'plugin.toggle', id: 'legit-1' }),
      expect.anything(),
    )
    ws.close()
  })

  it('SEC-U2 fail-closed——token 未配置（null）时拒绝全部连接（close 1008）', async () => {
    const { conn, port } = await startManager(null)
    cleanup.push(() => conn.stop())

    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const closed = waitClose(ws)
    const authReply = new Promise<{ ok: boolean; reason?: string }>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data))
        if (msg.type === 'auth.result') resolve(msg.payload)
      })
    })
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    ws.send(JSON.stringify({ type: 'auth', payload: { token: 'anything' } }))

    const reply = await authReply
    expect(reply.ok).toBe(false)
    expect(reply.reason).toBe('no_token_configured')
    const { code } = await closed
    expect(code).toBe(1008)
  })

  it('SEC-U2 EADDRINUSE → reject（非 process.exit）+ 可操作文案', async () => {
    // 先用真实 http server 占住一个端口，再让 ConnectionManager 对同端口 listen。
    // 旧实现对 EADDRINUSE 直接 process.exit(1)——测试 worker 会被整个杀掉（本用例
    // 以 crash/超时的可观察方式失败）。新语义（对齐 callback-server.ts 先例）：reject
    // 保留 code=EADDRINUSE + 可操作排查文案，进程生死由调用方（组合根）决定。
    const occupied = createServer()
    const port = await new Promise<number>((resolve, reject) => {
      occupied.once('error', reject)
      occupied.listen(0, '127.0.0.1', () => {
        const addr = occupied.address()
        if (addr && typeof addr === 'object') resolve(addr.port)
        else reject(new Error('occupied server address() returned non-object'))
      })
    })
    cleanup.push(() => new Promise<void>((resolve) => occupied.close(() => resolve())))

    const conn = new ConnectionManager(port, {
      onConnect: vi.fn(),
      onMessage: vi.fn().mockResolvedValue(undefined),
      sendError: vi.fn(),
    }, TEST_TOKEN)
    cleanup.push(() => conn.stop())

    await expect(conn.start()).rejects.toMatchObject({
      code: 'EADDRINUSE',
      message: expect.stringMatching(/端口 \d+ 被占用.*lsof -i :\d+/s),
    })
  })
})
});
});
