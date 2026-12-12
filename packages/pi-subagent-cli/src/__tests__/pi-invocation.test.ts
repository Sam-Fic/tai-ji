// pi-invocation 决策链单测（mock 型逻辑：进程全局 mock + tmpdir 磁盘探测）。
//
// 锁定四层决策链的资格判据（默认拒绝白名单）：
//   分支 0：TAIJI_AGENT_PI_EXECUTABLE env 锚定（basename ∈ pi 二进制白名单 + 磁盘存在
//           双判据；2026-12-07 undici 劫持事故治本——锚定失效时必须回落 PATH 兜底）
//   分支 1：argv[1] ∈ pi 发行入口白名单 + 真实磁盘文件 + 非 bun 虚拟路径
//   分支 2：execPath 自身即 pi 二进制命名（npm bin / standalone 形态）
//   分支 3：兜底 "pi"（PATH）——引擎 CLI 进程 / 测试进程的常态落点
//
// 判据对照（TEST-STRATEGY「新写测试判据」）：全部用例为同步函数进出；tmpdir 内 mkdtemp
// 真实文件探测（existsSync 只读、ms 级、无共享路径）命中 fs 协作判据 → 按登记入
// test-guard/integration-fs-pool.json（门控开启档真跑，coverage-gate 并集口径计入）。
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getPiInvocation } from '../pi-invocation'

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'pi-invocation-test-'))
  delete process.env.TAIJI_AGENT_PI_EXECUTABLE
})

afterEach(() => {
  delete process.env.TAIJI_AGENT_PI_EXECUTABLE
})

/** 建一个真实磁盘文件（分支资格判据的 existsSync 探测目标）。 */
function realFile(name: string): string {
  const p = join(tmpDir, name)
  writeFileSync(p, '')
  return p
}

/** 临时替换进程全局（argv / execPath），用后恢复。 */
function withProcess<T>(overrides: { argv1?: string; execPath?: string }, fn: () => T): T {
  const prevArgv = process.argv
  const prevExecPath = process.execPath
  if (overrides.argv1 !== undefined) process.argv = [process.argv[0], overrides.argv1]
  if (overrides.execPath !== undefined) process.execPath = overrides.execPath
  try {
    return fn()
  } finally {
    process.argv = prevArgv
    process.execPath = prevExecPath
  }
}

describe('getPiInvocation 分支 0：env 锚定（TAIJI_AGENT_PI_EXECUTABLE）', () => {
  it('锚定命中：pi 二进制命名 + 真实存在 → command=锚定值，args=userArgs 原样透传', () => {
    const anchored = realFile('pi-darwin-arm64')
    process.env.TAIJI_AGENT_PI_EXECUTABLE = anchored
    expect(getPiInvocation(['--mode', 'rpc'])).toEqual({ command: anchored, args: ['--mode', 'rpc'] })
  })

  it('锚定命中 npm bin 形态（pi.exe/pi.cmd 同属白名单）', () => {
    const anchored = realFile('pi.cmd')
    process.env.TAIJI_AGENT_PI_EXECUTABLE = anchored
    expect(getPiInvocation(['--version'])).toEqual({ command: anchored, args: ['--version'] })
  })

  it('env 缺省 → 行为不变（无锚定，落兜底 PATH）', () => {
    withProcess({ argv1: undefined, execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({ command: 'pi', args: ['--mode', 'rpc'] })
    })
  })

  it('env 空串 → 不采纳（等价缺省）', () => {
    process.env.TAIJI_AGENT_PI_EXECUTABLE = ''
    withProcess({ execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({ command: 'pi', args: ['--mode', 'rpc'] })
    })
  })

  it('锚定 basename 非 pi 二进制命名（如 node）→ 不采纳（防 env 指向任意可执行被盲信）', () => {
    const notPi = realFile('node')
    process.env.TAIJI_AGENT_PI_EXECUTABLE = notPi
    withProcess({ execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({ command: 'pi', args: ['--mode', 'rpc'] })
    })
  })

  it('锚定文件不存在（env 残留失效）→ 不劫持，回落 PATH 兜底', () => {
    process.env.TAIJI_AGENT_PI_EXECUTABLE = join(tmpDir, 'pi-gone-darwin-arm64')
    withProcess({ execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({ command: 'pi', args: ['--mode', 'rpc'] })
    })
  })
})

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

  it('argv[1] 非 pi 入口白名单（staged 引擎 index.js）→ 不复现（防自 spawn）', () => {
    const script = realFile('index.js')
    withProcess({ argv1: script, execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })

  it('argv[1] 为 bun 虚拟路径（/$bunfs/root/）→ 不复现，走分支 2/3', () => {
    withProcess({ argv1: '/$bunfs/root/pi', execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })

  it('argv[1] 入口名命中但磁盘不存在 → 不复现', () => {
    withProcess({ argv1: join(tmpDir, 'cli.js-gone'), execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })
})

describe('getPiInvocation 分支 2：execPath 自身即 pi 二进制', () => {
  it('execPath 为 standalone 发行形态（pi-<plat>-<arch>）→ 直接执行', () => {
    withProcess({ argv1: undefined, execPath: '/opt/pi/pi-darwin-arm64' }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({
        command: '/opt/pi/pi-darwin-arm64',
        args: ['--mode', 'rpc'],
      })
    })
  })

  it('execPath 为 Electron 执行器（非 node/bun 非 pi 命名）→ 不直 spawn（防 bad option exit 9），落 PATH', () => {
    withProcess({ argv1: undefined, execPath: '/Applications/TaiJi.app/Contents/MacOS/Electron' }, () => {
      expect(getPiInvocation(['--mode', 'rpc'])).toEqual({ command: 'pi', args: ['--mode', 'rpc'] })
    })
  })
})

describe('getPiInvocation 分支 3：通用运行时兜底', () => {
  it('node 宿主 + 无脚本上下文 → "pi"（依赖 PATH；引擎 env 注入 piDir 前缀即为此存在）', () => {
    withProcess({ argv1: undefined, execPath: '/usr/local/bin/node' }, () => {
      expect(getPiInvocation(['-p', 'hi'])).toEqual({ command: 'pi', args: ['-p', 'hi'] })
    })
  })

  it('bun 宿主 + bun 虚拟脚本 → 不复现启动方式，落 PATH 兜底', () => {
    withProcess({ argv1: '/$bunfs/root/cli.js', execPath: '/usr/local/bin/bun' }, () => {
      expect(getPiInvocation(['run'])).toEqual({ command: 'pi', args: ['run'] })
    })
  })
})
