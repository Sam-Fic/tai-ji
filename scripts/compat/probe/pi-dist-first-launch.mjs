import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { parse } from 'yaml'
import { serve, makeTarball, versionDocument, temp } from './pi-dist-lib.mjs'
import { preparePiInstaller } from '../../pi-dist/electron-before-pack.mjs'
import { ensurePiRuntime, resolvePiHostTarget } from '../../../apps/electron/main/update/pi-runtime-cache.ts'
import { hydratePiFromInstaller, onPiGuidance, readPiGuidance } from '../../../apps/electron/main/update/pi-guidance.ts'
import { PI_VERSION, piBinaryName, piPackageName } from '../../../packages/shared/src/pi-distribution.ts'

const root = resolve(process.cwd())
const fixture = temp()
process.env.TAIJI_AGENT_DATA_DIR = fixture
const projectDir = join(fixture, 'apps', 'electron')
const output = join(projectDir, 'resources', 'pi-installer')
const dataDir = join(fixture, 'data')
const resourcesPath = join(projectDir, 'resources')
// 形态对齐 electron-builder 真实 PackContext：projectDir 经 packager 携带，arch 是 Arch
// 数字枚举（builder-util/out/arch.js 26.x：x64=1 arm64=3，同 electron-before-pack 的
// ARCH_NAME_BY_ID）。平台取 resolvePiHostTarget 单源（与 validateExecutable 的水合槽位
// 校验同源）：硬编码 darwin 槽位会在 linux runner 上 prepare 装 darwin、水合找 linux
// 而 ENOENT（0.13.9 CI 实测），fixture 二进制名必须同源派生。
const { platform: hostPlatform, arch: hostArch } = resolvePiHostTarget()
const context = { packager: { projectDir }, electronPlatformName: hostPlatform, arch: { arm64: 3, x64: 1 }[hostArch] }
const version = PI_VERSION
const binary = `pi-${version}/${piBinaryName(hostPlatform, hostArch)}`
const fixtureTar = makeTarball(fixture, version, piBinaryName(hostPlatform, hostArch))
const originalFetch = globalThis.fetch
let networkRequests = 0

function localInstall(server, args) {
  return ensurePiRuntime({ ...args, order: ['npmjs'], registryBases: { npmjs: server.base } })
}

try {
  const readyServer = await serve((req, res) => {
    if (req.url === '/fixture.tgz') {
      res.end(fixtureTar.data)
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(versionDocument(fixtureTar.data, readyServer.base))
  })
  process.env.TAIJI_PI_PREDOWNLOAD = '1'
  const bundled = await preparePiInstaller(context, { install: (args) => localInstall(readyServer, args) })
  assert.deepEqual(bundled, { state: 'ready', version })
  assert.equal(existsSync(join(output, 'tmp')), false)
  assert.equal(JSON.parse(readFileSync(join(output, 'status.json'), 'utf8')).state, 'ready')
  // 首个元数据请求必须打在版本端点（/pkg/<version>）上，与真实 registry 查询形态一致。
  assert.ok(
    (readyServer.requests[0]?.url ?? '').endsWith(`/${piPackageName(hostPlatform, hostArch)}/${version}`),
    readyServer.requests[0]?.url,
  )

  const require = createRequire(import.meta.url)
  // app-builder-lib/out/ 深路径是 electron-builder 内部模块（非公开 API），探测目的就是
  // 验证生产打包链的真实 filter 语义，不能脚本内复刻；版本钉定见根 package.json
  // devDependencies——升级 electron-builder 时必须同步核对 app-builder-lib 同版本列车、
  // out/fileMatcher.js 深路径与 FileMatcher 构造签名漂移。
  const { FileMatcher } = require('app-builder-lib/out/fileMatcher.js')
  const config = parse(readFileSync(join(root, 'apps/electron/electron-builder.yml'), 'utf8'))
  const resource = config.extraResources.find((entry) => entry.to === 'pi-installer')
  assert.ok(resource)
  const matcher = new FileMatcher(join(projectDir, resource.from), resource.to, (pattern) => pattern, resource.filter)
  const filter = matcher.createFilter()
  assert.equal(filter(join(output, binary), statSync(join(output, binary))), true)
  assert.equal(filter(join(output, `pi-${version}/.pi-install.json`), statSync(join(output, `pi-${version}/.pi-install.json`))), true)
  assert.equal(filter(join(output, 'tmp/fragment'), statSync(join(output, binary))), false)
  console.log('builder-resource-filter=pass')

  globalThis.fetch = async () => { networkRequests += 1; throw new Error('network-forbidden-during-hydration') }
  const events = []
  const unsubscribe = onPiGuidance((guidance) => events.push(guidance))
  const hydrated = hydratePiFromInstaller(dataDir, resourcesPath)
  assert.deepEqual(hydrated, { ready: true, version, copied: true })
  assert.equal(networkRequests, 0)
  assert.equal(events.at(-1), null)
  const targetBinary = join(dataDir, 'runtime-cache', binary)
  const inode = statSync(targetBinary).ino
  rmSync(join(output, binary))
  const repeated = hydratePiFromInstaller(dataDir, resourcesPath)
  assert.deepEqual(repeated, { ready: true, version, copied: false })
  assert.equal(statSync(targetBinary).ino, inode)
  assert.equal(networkRequests, 0)
  unsubscribe()
  console.log('ready-hydrated=1\nhydration-network-requests=0\nrepeat-start-idempotent=1')

  // 在线 hook 失败只写 pending，单次流程不重试；重跑先清 staging/旧 payload。
  const failedServer = await serve((_req, res) => { res.statusCode = 500; res.end('fail') })
  const requestsBeforeFailure = readyServer.requests.length + failedServer.requests.length
  const failedHook = await preparePiInstaller(context, { install: (args) => localInstall(failedServer, args) })
  assert.equal(failedHook.state, 'pending')
  assert.match(failedHook.reason, /registry-metadata-failed:500/)
  assert.equal(failedServer.requests.length, 1)
  assert.equal(readyServer.requests.length + failedServer.requests.length, requestsBeforeFailure + 1)
  assert.equal(existsSync(join(output, 'tmp')), false)
  assert.equal(existsSync(join(output, `pi-${version}`)), false)

  const pendingGuidance = []
  const unsubscribePending = onPiGuidance((guidance) => pendingGuidance.push(guidance))
  const pending = hydratePiFromInstaller(join(fixture, 'pending-data'), resourcesPath)
  assert.equal(pending.ready, false)
  assert.match(pending.reason, /registry-metadata-failed:500/)
  assert.deepEqual(pendingGuidance.at(-1), { state: 'pending', reason: pending.reason, version })
  assert.equal(failedServer.requests.length, 1)
  assert.equal(networkRequests, 0)
  unsubscribePending()
  console.log('guidance-raised=1\nauto-retry-absent=1\nhook-failure-pending=1')

  // 用户重试复用幂等下载模块；成功后标记清除。
  const retried = await ensurePiRuntime({ dataDir: join(fixture, 'pending-data'), version, order: ['npmjs'], registryBases: { npmjs: readyServer.base } })
  assert.equal(retried.downloaded, true)
  const { clearPiSetupPending } = await import('../../../apps/electron/main/update/pi-guidance.ts')
  clearPiSetupPending(join(fixture, 'pending-data'))
  assert.equal(readPiGuidance(join(fixture, 'pending-data')), null)
  console.log('manual-retry-succeeds=1')

  delete process.env.TAIJI_PI_PREDOWNLOAD
  const offlineHook = await preparePiInstaller(context)
  assert.deepEqual(offlineHook, { state: 'not-bundled' })
  assert.equal(existsSync(join(output, `pi-${version}`)), false)
  assert.equal(existsSync(join(output, 'tmp')), false)
  const notBundled = hydratePiFromInstaller(join(fixture, 'offline-data'), resourcesPath)
  assert.deepEqual(notBundled, { ready: false, reason: 'pi-not-bundled' })
  assert.equal(readPiGuidance(join(fixture, 'offline-data')).reason, 'pi-not-bundled')
  rmSync(join(output, 'status.json'))
  assert.deepEqual(hydratePiFromInstaller(join(fixture, 'missing-data'), resourcesPath), { ready: false, reason: 'pi-not-bundled' })
  assert.equal(networkRequests, 0)
  console.log('not-bundled-guidance=1\nmissing-status-guidance=1\nhook-repeat-cleans-payload=1')

  for (const file of ['pi-runtime-cache.ts', 'pi-guidance.ts']) {
    assert.doesNotMatch(readFileSync(join(root, 'apps/electron/main/update', file), 'utf8'), /setTimeout|setInterval/)
  }
  assert.doesNotMatch(readFileSync(join(root, 'scripts/pi-dist/electron-before-pack.mjs'), 'utf8'), /setTimeout|setInterval/)
  // 构建 hook 由真实 electron-builder 文件加载形态执行，不能只在 tsx 探针里成立。
  execFileSync(process.execPath, ['--input-type=module', '-e', `const { default: hook } = await import(${JSON.stringify(join(root, 'scripts/pi-dist/electron-before-pack.mjs'))}); await hook(${JSON.stringify({ ...context, packager: { projectDir: join(fixture, 'plain-node') } })});`], { env: { ...process.env, TAIJI_PI_PREDOWNLOAD: '' } })
  assert.equal(JSON.parse(readFileSync(join(fixture, 'plain-node/resources/pi-installer/status.json'), 'utf8')).state, 'not-bundled')
  console.log('plain-node-hook-load=1')

  await readyServer.close()
  await failedServer.close()
} finally {
  globalThis.fetch = originalFetch
  delete process.env.TAIJI_PI_PREDOWNLOAD
  rmSync(fixture, { recursive: true, force: true })
}
