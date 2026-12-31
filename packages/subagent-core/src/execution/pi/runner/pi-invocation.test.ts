// pi-invocation 决策链单测（mock 型逻辑：进程全局 mock + tmpdir 磁盘探测）。
//
// 锁定三层决策链的资格判据（默认拒绝白名单）：
//   分支 1：argv[1] ∈ pi 发行入口白名单 + 真实磁盘文件 + 非 bun 虚拟路径
//   分支 2：execPath 自身即 pi 二进制命名（npm bin / standalone 形态）
//   分支 3：事实探测选可执行文件（execPath 同目录 / PATH 的 pi-<plat>-<arch> →
//           PATH 的 "pi" → 全 miss 保底裸 "pi"）
//
// 判据对照（TEST-STRATEGY「新写测试判据」）：全部用例为同步函数进出；tmpdir 内 mkdtemp
// 真实文件探测（existsSync/accessSync 只读、ms 级、无共享路径）命中 fs 协作判据 → 按登记入
// test-guard/integration-fs-pool.json（门控开启档真跑，coverage-gate 并集口径计入）。
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { getPiInvocation } from './pi-invocation.ts'

// 发行二进制名与 getPiInvocation 的 platformPiBinaryName 同源派生（win32 形态
// 带 .exe、平台段为 windows）：硬编码单一平台名会在其它 CI 平台选不中。
const PLAT_ARCH = process.arch === 'x64' ? 'x64' : 'arm64'
const PLAT_BIN =
  process.platform === 'win32'
    ? `pi-windows-${PLAT_ARCH}.exe`
    : `pi-${process.platform === 'linux' ? 'linux' : 'darwin'}-${PLAT_ARCH}`

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'pi-invocation-test-'))
})

/** 建一个真实磁盘文件（分支资格判据的 existsSync 探测目标）。 */
function realFile(name: string): string {
  const p = join(tmpDir, name)
  writeFileSync(p, '')
  return p
}

/** 建一个可执行磁盘文件（分支 3 的 accessSync(X_OK) 探测目标）。 */
function realExecutable(name: string): string {
  const p = realFile(name)
  chmodSync(p, 0o755)
  return p
}

/** 临时替换进程全局（argv / execPath / PATH），用后恢复。 */
function withProcess<T>(
  overrides: { argv1?: string; execPath?: string; path?: string },
  fn: () => T,
): T {
  const prevArgv = process.argv
  const prevExecPath = process.execPath
  const prevPath = process.env.PATH
  if (overrides.argv1 !== undefined) process.argv = [process.argv[0], overrides.argv1]
  if (overrides.execPath !== undefined) process.execPath = overrides.execPath
  if (overrides.path !== undefined) process.env.PATH = overrides.path
  try {
    return fn()
  } finally {
    process.argv = prevArgv
    process.execPath = prevExecPath
    process.env.PATH = prevPath
  }
}

describe('getPiInvocation 分支 1：本进程从 pi 入口启动', () => {
  it('argv[1] 为 pi 发行入口（cli.js）且真实存在 → 复现启动方式 node <script> <args>', () => {
    const script = realFile('cli.js')
    withProcess({ argv1: script, execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({
        command: '/usr/local/bin/node',
        args: [script, '--mode', 'rpc'],
      })
    })
  })

  it('argv[1] 非 pi 入口白名单（staged 引擎 index.js）→ 不复现（防自 spawn），落分支 3', () => {
    const script = realFile('index.js')
    // execPath 同目录受控（tmpDir）+ PATH 受控空目录 → 全探测 miss → 保底裸 "pi"
    withProcess({ argv1: script, execPath: join(tmpDir, 'node'), path: tmpDir }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })

  it('argv[1] 为 bun 虚拟路径（/$bunfs/root/）→ 不复现，走分支 2/3', () => {
    withProcess({ argv1: '/$bunfs/root/pi', execPath: join(tmpDir, 'node'), path: tmpDir }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })

  it('argv[1] 入口名命中但磁盘不存在 → 不复现', () => {
    withProcess({ argv1: join(tmpDir, 'cli.js-gone'), execPath: join(tmpDir, 'node'), path: tmpDir }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })
})

describe('getPiInvocation 分支 2：execPath 自身即 pi 二进制', () => {
  it('execPath 为 standalone 发行形态（pi-<plat>-<arch>）→ 直接执行', () => {
    const target = `/opt/pi/${PLAT_BIN}`
    withProcess({ argv1: undefined, execPath: target }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({
        command: target,
        args: ['--mode', 'rpc'],
      })
    })
  })

  it('execPath 为 Electron 执行器（非 node/bun 非 pi 命名）→ 不直 spawn（防 bad option exit 9），落分支 3', () => {
    withProcess({ argv1: undefined, execPath: join(tmpDir, 'Electron'), path: tmpDir }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({ command: 'pi', args: ['--mode', 'rpc'] })
    })
  })
})

describe('getPiInvocation 分支 3：事实探测选可执行文件', () => {
  it('execPath 同目录有发行二进制（pi-<plat>-<arch>）→ 优先选中它', () => {
    // execPath mock 到受控 tmpDir 内的假 node（basename 须为 node 才命中通用运行时），
    // 同目录放发行形态二进制 → 同目录候选命中
    const exec = realExecutable('node')
    const released = realExecutable(PLAT_BIN)
    withProcess({ argv1: undefined, execPath: exec, path: tmpDir }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({
        command: released,
        args: ['--mode', 'rpc'],
      })
    })
  })

  it('PATH 只有发行二进制（pi-<plat>-<arch>）无 pi → 选中发行二进制（打包 pi 目录形态）', () => {
    const pathDir = mkdtempSync(join(tmpdir(), 'pi-invocation-path-'))
    const released = join(pathDir, PLAT_BIN)
    writeFileSync(released, '')
    chmodSync(released, 0o755)
    // execPath 同目录（tmpDir）无发行二进制 → 探测落到 PATH 扫描
    withProcess({ argv1: undefined, execPath: join(tmpDir, 'node'), path: pathDir }, () => {
      expect(getPiInvocation(['-p', 'hi'])).toEqual({ command: released, args: ['-p', 'hi'] })
    })
  })

  it('PATH 只有 "pi"（npm bin 形态）且无发行二进制 → 选中 "pi" 绝对路径', () => {
    const pi = realExecutable('pi')
    withProcess({ argv1: undefined, execPath: join(tmpDir, 'node'), path: tmpDir }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: pi, args: ['run'] })
    })
  })

  it('发行形态优先于 "pi"（PATH 同时有两者时选 pi-<plat>-<arch>）', () => {
    realExecutable('pi')
    const released = realExecutable(PLAT_BIN)
    withProcess({ argv1: undefined, execPath: join(tmpDir, 'node'), path: tmpDir }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: released, args: ['run'] })
    })
  })

  it('node 宿主 + 受控空 PATH + 全探测 miss → 保底裸 "pi"（spawn ENOENT 显式失败）', () => {
    withProcess({ argv1: undefined, execPath: join(tmpDir, 'node'), path: tmpDir }, () => {
      expect(getPiInvocation(['-p', 'hi'])).toEqual({ command: 'pi', args: ['-p', 'hi'] })
    })
  })

  it('bun 宿主 + bun 虚拟脚本 → 不复现启动方式，落分支 3', () => {
    withProcess({ argv1: '/$bunfs/root/cli.js', execPath: join(tmpDir, 'bun'), path: tmpDir }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })

  it('同目录候选存在但不可执行（X_OK 不过）→ 跳过继续探测', () => {
    // execPath 同目录放非可执行发行名文件 → 不选中，全 miss → 保底
    const exec = realFile('node')
    realFile(PLAT_BIN) // 无 chmod，X_OK 探测失败
    withProcess({ argv1: undefined, execPath: exec, path: tmpDir }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })
})
