import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 本文件是外部进程黑盒自测：bash 用例毫秒级；pwsh 段首条用例承担完整进程冷启动
// （.NET 运行时 + 程序集加载），CI 实测 4.7-5.0s，贴着 vitest 默认 5s 上限抖动翻红
// （run 47679223778 = 4675ms 过 / 47680161738 = 5022ms 超时）。上限放宽到 20s——
// 进程冷启动预算，不是等待逻辑；断言零改动。
vi.setConfig({ testTimeout: 20_000 })

// install.sh / install.ps1 离线工具模式的黑盒自测（沿用 scripts/__tests__ 检查器
// 黑盒自测先例：spawn 毫秒级确定性返回，无网络、无安装、不触碰 ~/.taiji 与 ~/.pi，
// 临时文件只落 os.tmpdir() 自建自删）。
// 夹具 = 真实 v0.13.10 发布清单的精简样例，期望值 = 夹具内的真实采集值。

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..', '..')
const INSTALL_SH = join(REPO_ROOT, 'install.sh')
const INSTALL_PS1 = join(REPO_ROOT, 'install.ps1')
const FIXTURE = join(HERE, 'fixtures', 'release-manifest.sample.json')
const GC_API_FIXTURE = join(HERE, 'fixtures', 'gitcode-release-latest.sample.json')

function runSh(...args) {
  return spawnSync('bash', [INSTALL_SH, ...args], { encoding: 'utf8' })
}

// 把 `key=value` 多行输出还原成对象（sha256/hex 不含 '='，首个 '=' 切分足够）。
function parseKv(stdout) {
  const kv = {}
  for (const line of stdout.trim().split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1)
  }
  return kv
}

// 临时文件只写 tmpdir 白名单（fs-guard 允许域），唯一名自建自删；
// 刻意不用 mkdtempSync——命中 fs-pool 闭包判据需登记 test-guard/integration-fs-pool.json。
let tempPaths = []
function makeTempFile(content) {
  const p = join(tmpdir(), `taiji-install-scripts-test-${process.pid}-${Date.now()}-${tempPaths.length}`)
  writeFileSync(p, content)
  tempPaths.push(p)
  return p
}

function makeTempDir() {
  const p = join(tmpdir(), `taiji-install-scripts-test-dir-${process.pid}-${Date.now()}-${tempPaths.length}`)
  mkdirSync(p, { recursive: true })
  tempPaths.push(p)
  return p
}

function writeBytes(dir, rel, size) {
  const p = join(dir, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, Buffer.alloc(size))
  return p
}

afterEach(() => {
  for (const p of tempPaths) rmSync(p, { force: true, recursive: true, maxRetries: 5, retryDelay: 20 })
  tempPaths = []
})

describe('install.sh --resolve（离线夹具）', () => {
  it('darwin/arm64 选 mac-arm64.dmg 并取对 sha256 与 size', () => {
    const r = runSh('--resolve', FIXTURE, 'darwin', 'arm64')
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout)).toEqual({
      version: '0.13.10',
      asset: 'TaiJi-0.13.10-mac-arm64.dmg',
      sha256: 'e76c3778171b833145bf9d8c5f0ffd4b233d3fe35d0faecdb458f86bd493692a',
      size: '118923955',
    })
  })

  it('darwin/x64 选 mac-x64.dmg', () => {
    const r = runSh('--resolve', FIXTURE, 'darwin', 'x64')
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout)).toEqual({
      version: '0.13.10',
      asset: 'TaiJi-0.13.10-mac-x64.dmg',
      sha256: 'f785c39c73f65b7c4a81f1cc6c5a32763ccd209a9cf17492328e7aeebb719fed',
      size: '120834770',
    })
  })

  it('linux/x64 选 x86_64.AppImage', () => {
    const r = runSh('--resolve', FIXTURE, 'linux', 'x64')
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout)).toEqual({
      version: '0.13.10',
      asset: 'TaiJi-0.13.10-x86_64.AppImage',
      sha256: '6c121b16867fe3d8bd0144fe9f159df315e2d8d728f73d2be584389cccd568c1',
      size: '101859983',
    })
  })

  it('linux/arm64 无包 → 退出非零并提示平台', () => {
    const r = runSh('--resolve', FIXTURE, 'linux', 'arm64')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('No TaiJi package for this platform')
  })

  it('win32/arm64 无包 → 退出非零', () => {
    const r = runSh('--resolve', FIXTURE, 'win32', 'arm64')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('No TaiJi package for this platform')
  })

  it('清单顶层 version 非法 → 解析失败退出非零', () => {
    const bad = makeTempFile('{\n  "version": "not-a-version",\n  "assets": {}\n}\n')
    const r = runSh('--resolve', bad, 'darwin', 'arm64')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Manifest parse failed')
  })

  it('参数个数不对 → usage 退出 2', () => {
    const r = runSh('--resolve', FIXTURE, 'darwin')
    expect(r.status).toBe(2)
  })
})

describe('install.sh --verify-sha256（临时文件）', () => {
  it('正确哈希 → 退出 0', () => {
    const content = 'taiji install script self-test payload\n'
    const f = makeTempFile(content)
    const sha = createHash('sha256').update(content, 'utf8').digest('hex')
    const r = runSh('--verify-sha256', f, sha)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('OK: sha256 matches')
  })

  it('错误哈希 → 退出 1', () => {
    const f = makeTempFile('taiji install script self-test payload\n')
    const wrong = createHash('sha256').update('different payload', 'utf8').digest('hex')
    const r = runSh('--verify-sha256', f, wrong)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('MISMATCH')
  })
})

describe('install.sh --latest-tag（GitCode 接口 JSON 离线解析）', () => {
  it('正常解析顶层 tag_name → version=0.13.10（去前导 v；夹具 body 内含假 tag_name 字样不干扰）', () => {
    const r = runSh('--latest-tag', GC_API_FIXTURE)
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('version=0.13.10')
  })

  it('无顶层 tag_name、只有 body 里的假 tag_name 字样 → 退出非零', () => {
    const f = makeTempFile(JSON.stringify({ name: 'n', body: 'see "tag_name":"v9.9.9" in prose' }))
    const r = runSh('--latest-tag', f)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('parse failed')
  })

  it('紧凑单行 JSON（真实接口形态）也取第一个顶层 tag_name', () => {
    const f = makeTempFile(
      '{"tag_name":"v0.13.10","target_commitish":"abc","prerelease":false,' +
        '"name":"n","body":"x \\"tag_name\\":\\"v9.9.9\\" y","author":{}}',
    )
    const r = runSh('--latest-tag', f)
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('version=0.13.10')
  })

  it('tag_name 非法（缺 patch 段）→ 退出非零', () => {
    const f = makeTempFile(JSON.stringify({ tag_name: 'v1.2' }))
    const r = runSh('--latest-tag', f)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('parse failed')
  })

  it('tag_name 无前导 v 也接受', () => {
    const f = makeTempFile(JSON.stringify({ tag_name: '0.13.11' }))
    const r = runSh('--latest-tag', f)
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('version=0.13.11')
  })

  it('参数缺失 → usage 退出 2', () => {
    expect(runSh('--latest-tag').status).toBe(2)
  })
})

const GC_BASE = 'https://gitcode.com/qq_18433817/tai-ji/releases'
const GH_BASE = 'https://github.com/zhushanwen321/tai-ji/releases'

describe('install.sh --plan（安装流程的镜像选择，离线）', () => {
  const badManifest = () => makeTempFile('{\n  "version": "not-a-version",\n  "assets": {}\n}\n')

  it('auto：两个镜像都可用 → 选 gitcode，资产字段与 --resolve 一致', () => {
    const r = runSh('--plan', FIXTURE, FIXTURE)
    expect(r.status).toBe(0)
    // --plan 不收平台实参，资产按脚本内 uname 解析宿主；期望值随运行宿主取夹具对应行
    // （本机 darwin/arm64、Linux CI linux/x64），三个平台的解析输出已由 --resolve 段逐一固定。
    const hostAsset = {
      'darwin-arm64': {
        asset: 'TaiJi-0.13.10-mac-arm64.dmg',
        sha256: 'e76c3778171b833145bf9d8c5f0ffd4b233d3fe35d0faecdb458f86bd493692a',
        size: '118923955',
      },
      'darwin-x64': {
        asset: 'TaiJi-0.13.10-mac-x64.dmg',
        sha256: 'f785c39c73f65b7c4a81f1cc6c5a32763ccd209a9cf17492328e7aeebb719fed',
        size: '120834770',
      },
      'linux-x64': {
        asset: 'TaiJi-0.13.10-x86_64.AppImage',
        sha256: '6c121b16867fe3d8bd0144fe9f159df315e2d8d728f73d2be584389cccd568c1',
        size: '101859983',
      },
    }[`${process.platform}-${process.arch}`]
    expect(hostAsset).toBeDefined()
    expect(parseKv(r.stdout)).toEqual({
      base: GC_BASE,
      version: '0.13.10',
      ...hostAsset,
    })
  })

  it('auto：gitcode 不可达 → 换 github', () => {
    const r = runSh('--plan', 'down', FIXTURE)
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout).base).toBe(GH_BASE)
    expect(r.stderr).toContain('Falling back to next mirror')
  })

  it('auto：gitcode 清单损坏 → 同样换 github', () => {
    const r = runSh('--plan', badManifest(), FIXTURE)
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout).base).toBe(GH_BASE)
    expect(r.stderr).toContain('Manifest parse failed')
  })

  it('auto：两个镜像都不可达 → 退出 1，最后一个失败后不再提示换源', () => {
    const r = runSh('--plan', 'down', 'down')
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr.match(/Falling back to next mirror/g)).toHaveLength(1)
  })

  it('指定 github：gitcode 不可达也不影响', () => {
    const r = runSh('--mirror', 'github', '--plan', 'down', FIXTURE)
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout).base).toBe(GH_BASE)
  })

  it('指定 gitcode：不可达 → 退出非零，不换源', () => {
    const r = runSh('--mirror', 'gitcode', '--plan', 'down', FIXTURE)
    expect(r.status).not.toBe(0)
    expect(r.stderr).not.toContain('Falling back')
  })

  it('该平台暂无安装包 → 退出 2，直接失败不换源', () => {
    const r = runSh('--plan', FIXTURE, FIXTURE, 'linux', 'arm64')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('No TaiJi package for this platform')
    expect(r.stderr).not.toContain('Falling back')
  })

  it('清单文件不存在 → 退出非零；参数不足 → 退出 2', () => {
    const missing = join(tmpdir(), 'taiji-install-scripts-test-missing-manifest.json')
    expect(runSh('--plan', missing, FIXTURE).status).not.toBe(0)
    expect(runSh('--plan', FIXTURE).status).toBe(2)
  })
})

// --largest-file 与 Linux 安装流程的图标提取共用 largest_file_in（install.sh 内
// 同一段 find|wc -c|grep -v total|sort|head|awk 管道），这组用例黑盒锁定该管道：
// 历史事故形态是 wc -c 的 total 聚合行被 sort 选中，Icon= 写成不存在的 "total"。
describe('install.sh --largest-file（Linux 图标提取管道，离线）', () => {
  it('多 png 不同大小（含子目录）→ 递归选出最大单文件，不命中 wc total 聚合行', () => {
    const dir = makeTempDir()
    writeBytes(dir, 'a.png', 200)
    const biggest = writeBytes(dir, 'big.png', 9000)
    writeBytes(dir, 'sub/mid.png', 5000)
    const r = runSh('--largest-file', dir)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`file=${biggest}\n`)
    expect(r.stdout).not.toContain('total')
  })

  it('空目录 → file= 空值且退出 0（grep 无匹配触发 pipefail，兜底不中断）', () => {
    const dir = makeTempDir()
    const r = runSh('--largest-file', dir)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('file=\n')
    expect(r.stderr).toBe('')
  })

  it('单文件 → 正常输出该文件路径', () => {
    const dir = makeTempDir()
    const only = writeBytes(dir, 'only.png', 300)
    const r = runSh('--largest-file', dir)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`file=${only}\n`)
  })

  it('默认 pattern 为 *.png：更大的非 png 文件不干扰', () => {
    const dir = makeTempDir()
    const png = writeBytes(dir, 'icon.png', 400)
    writeBytes(dir, 'bigger.txt', 20000)
    const r = runSh('--largest-file', dir)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`file=${png}\n`)
  })

  it('自定义 pattern 透传给 find：*.txt 无匹配 → file= 退出 0', () => {
    const dir = makeTempDir()
    writeBytes(dir, 'icon.png', 400)
    const r = runSh('--largest-file', dir, '*.txt')
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('file=\n')
  })

  it('目录不存在 → 退出非零；参数缺失 → usage 退出 2', () => {
    const missing = join(tmpdir(), 'taiji-install-scripts-test-missing-dir')
    const r = runSh('--largest-file', missing)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Directory not found')
    expect(runSh('--largest-file').status).toBe(2)
  })
})

describe('夹具结构（防夹具自身漂移）', () => {
  it('保留真实顶层结构：version/piVersion/assets/commit/compat', () => {
    const manifest = JSON.parse(readFileSync(FIXTURE, 'utf8'))
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(typeof manifest.piVersion).toBe('string')
    expect(Object.keys(manifest.assets)).toHaveLength(4)
    expect(typeof manifest.commit).toBe('string')
    expect(Array.isArray(manifest.compat.entries)).toBe(true)
    expect(manifest.compat.entries).toHaveLength(2)
  })
})

// ---- install.ps1（本机有 pwsh / powershell 才跑，否则 skip）----

function detectPowerShell() {
  if (process.platform === 'win32') return 'powershell'
  const probe = spawnSync('/bin/sh', ['-c', 'command -v pwsh || command -v powershell'], { encoding: 'utf8' })
  if (probe.status !== 0) return null
  return probe.stdout.trim().split('\n')[0] || null
}

const psBin = detectPowerShell()

const PS_ARGS = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1]

function runPs(...args) {
  return spawnSync(psBin, [...PS_ARGS, ...args], {
    encoding: 'utf8',
  })
}

describe.skipIf(!psBin)(`install.ps1 工具模式（via ${psBin ?? 'n/a'}）`, () => {
  it('-ResolveOnly win32/x64 输出四行', () => {
    const r = runPs('-ResolveOnly', '-ManifestPath', FIXTURE, '-Os', 'win32', '-Arch', 'x64')
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout)).toEqual({
      version: '0.13.10',
      asset: 'TaiJi-0.13.10-setup-x64.exe',
      sha256: '9b88e79bccd9465be9c0a3102e0d53fb1cf5e2c246596d226623f11aad8eec6f',
      size: '113672590',
    })
  })

  it('-ResolveOnly linux/x64 无包 → 退出非零', () => {
    const r = runPs('-ResolveOnly', '-ManifestPath', FIXTURE, '-Os', 'linux', '-Arch', 'x64')
    expect(r.status).not.toBe(0)
    expect(`${r.stdout}\n${r.stderr}`).toContain('No TaiJi package for this platform')
  })

  it('-VerifyOnly 正确哈希 → 0；错误哈希 → 1', () => {
    const content = 'taiji install script ps1 self-test payload\n'
    const f = makeTempFile(content)
    const sha = createHash('sha256').update(content, 'utf8').digest('hex')
    expect(runPs('-VerifyOnly', '-Path', f, '-Sha256', sha).status).toBe(0)
    const wrong = createHash('sha256').update('other payload', 'utf8').digest('hex')
    expect(runPs('-VerifyOnly', '-Path', f, '-Sha256', wrong).status).toBe(1)
  })

  it('-LatestTagOnly 解析接口夹具 → version=0.13.10', () => {
    const r = runPs('-LatestTagOnly', '-ApiJsonPath', GC_API_FIXTURE)
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('version=0.13.10')
  })

  it('-LatestTagOnly tag_name 非法 → 退出非零', () => {
    const f = makeTempFile(JSON.stringify({ tag_name: 'v1.2' }))
    const r = runPs('-LatestTagOnly', '-ApiJsonPath', f)
    expect(r.status).not.toBe(0)
    expect(`${r.stdout}\n${r.stderr}`).toContain('parse failed')
  })

  // -PlanOnly 与安装流程共用 Resolve-FromMirrors：镜像选择、资产解析（资产名 / sha256 / size）、
  // 换源规则与「平台无包不换源」都由这组用例守护。
  it('-PlanOnly auto：两个镜像都可用 → 选 gitcode 并给出 win32/x64 安装包', () => {
    const r = runPs('-PlanOnly', '-Arch', 'x64', '-GitCodeManifest', FIXTURE, '-GitHubManifest', FIXTURE)
    expect(`${r.stdout}\n${r.stderr}`).not.toContain('ERROR')
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout)).toEqual({
      base: GC_BASE,
      version: '0.13.10',
      asset: 'TaiJi-0.13.10-setup-x64.exe',
      sha256: '9b88e79bccd9465be9c0a3102e0d53fb1cf5e2c246596d226623f11aad8eec6f',
      size: '113672590',
    })
  })

  it('-PlanOnly auto：gitcode 不可达 → 换 github', () => {
    const r = runPs('-PlanOnly', '-Arch', 'x64', '-GitCodeManifest', 'down', '-GitHubManifest', FIXTURE)
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout).base).toBe(GH_BASE)
    expect(r.stdout).toContain('Falling back to next mirror')
  })

  it('-PlanOnly auto：gitcode 清单损坏 → 换 github', () => {
    const bad = makeTempFile('{\n  "version": "not-a-version",\n  "assets": {}\n}\n')
    const r = runPs('-PlanOnly', '-Arch', 'x64', '-GitCodeManifest', bad, '-GitHubManifest', FIXTURE)
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout).base).toBe(GH_BASE)
  })

  it('-PlanOnly auto：两个镜像都不可达 → 退出 1', () => {
    const r = runPs('-PlanOnly', '-Arch', 'x64', '-GitCodeManifest', 'down', '-GitHubManifest', 'down')
    expect(r.status).toBe(1)
    expect(r.stdout).not.toContain('base=')
    expect(r.stdout.match(/Falling back to next mirror/g)).toHaveLength(1)
  })

  it('-PlanOnly 指定 github：gitcode 不可达也不影响', () => {
    const r = runPs('-Mirror', 'github', '-PlanOnly', '-Arch', 'x64', '-GitCodeManifest', 'down', '-GitHubManifest', FIXTURE)
    expect(r.status).toBe(0)
    expect(parseKv(r.stdout).base).toBe(GH_BASE)
  })

  it('-PlanOnly 指定 gitcode：不可达 → 退出非零，不换源', () => {
    const r = runPs('-Mirror', 'gitcode', '-PlanOnly', '-Arch', 'x64', '-GitCodeManifest', 'down', '-GitHubManifest', FIXTURE)
    expect(r.status).not.toBe(0)
    expect(r.stdout).not.toContain('Falling back')
  })

  it('-PlanOnly 主机架构无安装包（arm64）→ 退出 2，不换源', () => {
    const r = runPs('-Arch', 'arm64', '-PlanOnly', '-GitCodeManifest', FIXTURE, '-GitHubManifest', FIXTURE)
    expect(r.status).toBe(2)
    expect(`${r.stdout}\n${r.stderr}`).toContain('No TaiJi package for this platform')
    expect(r.stdout).not.toContain('Falling back')
  })

  it('未传 -Arch 时按 Windows 环境变量识别架构：AMD64 → x64，ARM64 → 无安装包', () => {
    const run = (arch) => spawnSync(psBin, [...PS_ARGS, '-PlanOnly', '-GitCodeManifest', FIXTURE, '-GitHubManifest', FIXTURE], {
      encoding: 'utf8',
      env: { ...process.env, PROCESSOR_ARCHITECTURE: arch, PROCESSOR_ARCHITEW6432: '' },
    })
    const x64 = run('AMD64')
    expect(x64.status).toBe(0)
    expect(parseKv(x64.stdout).asset).toBe('TaiJi-0.13.10-setup-x64.exe')
    const arm64 = run('ARM64')
    expect(arm64.status).toBe(2)
    expect(`${arm64.stdout}\n${arm64.stderr}`).toContain('No TaiJi package for this platform')
  })
})
