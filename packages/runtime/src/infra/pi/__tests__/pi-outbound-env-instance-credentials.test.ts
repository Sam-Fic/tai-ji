/**
 * pi 出站 env 的实例凭据 `$ENV` 引用名放行（provider-instances 设计；修剪轮
 * provider-instances-r2 发现 08-1）。
 *
 * 断链形态：runtime 侧凭据 resolver 用 runtime 进程的全量环境判实例「已配置」并展开，
 * pi 子进程的 env 却经白名单过滤——模板引用的 provider 密钥变量（非白名单前缀）到不了
 * pi，pi 鉴权失败（设置页显示已配置、会话不可用）。修复 = 出站 choke point
 * （buildPiOutboundEnv）读托管数据目录的 provider-instances.json，按引用名从 parentEnv 放行。
 *
 * 落盘路径用 @zhushanwen/extension-protocol 的路径公式模块计算（runtime 写侧同源），
 * 读回经 buildPiOutboundEnv——pi-rpc 包零生产依赖、文件名是字面镜像，等值由本用例锁定。
 *
 * 真文件系统协作（mkdtemp）：入真文件系统协作测试池（TAIJI_TEST_INTEGRATION=1 真跑）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getProviderInstancesPath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { buildPiOutboundEnv, readInstanceCredentialEnvNames } from '@zhushanwen/pi-rpc'
import { buildOutboundChildEnv } from '../../spawn-env.js'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pi-outbound-env-instances-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function writeInstances(instances: unknown[]): void {
  writeFileSync(getProviderInstancesPath(dataDir), JSON.stringify({ version: 1, instances }), 'utf8')
}

function outbound(parentEnv: NodeJS.ProcessEnv, extras: Record<string, string | undefined>): Record<string, string> {
  return buildPiOutboundEnv({
    parentEnv,
    extras,
    buildChildEnv: buildOutboundChildEnv,
    piAgentDir: join(dataDir, 'agent'),
  }) as Record<string, string>
}

const PARENT_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/bin',
  ANTHROPIC_API_KEY: 'sk-ant-from-login-shell',
  MINIMAX_CN_API_KEY: 'mm-not-whitelisted',
  TAIJI_G3_KEY: 'taiji-whitelisted-prefix',
  UNREFERENCED_SECRET: 'never-referenced',
  TAIJI_RUNTIME_TOKEN: 'deny-listed',
}

describe('buildPiOutboundEnv：实例凭据 $ENV 引用名按名单放行', () => {
  it('公式路径落盘 → 被引用的非白名单变量进 pi 子进程 env；未被引用的不进', () => {
    writeInstances([
      { id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' },
      { id: 'minimax-cn-2', instanceOf: 'minimax-cn', apiKey: 'sk-${MINIMAX_CN_API_KEY}' },
    ])
    const env = outbound(PARENT_ENV, { TAIJI_AGENT_DATA_DIR: dataDir })
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-from-login-shell')
    expect(env.MINIMAX_CN_API_KEY).toBe('mm-not-whitelisted')
    expect(env.TAIJI_G3_KEY).toBe('taiji-whitelisted-prefix')
    expect(env).not.toHaveProperty('UNREFERENCED_SECRET')
    // deny 清单键在 extras 合入之后仍被剥除：实例引用了也拿不到
    expect(env).not.toHaveProperty('TAIJI_RUNTIME_TOKEN')
    expect(readInstanceCredentialEnvNames(dataDir)).toEqual(new Set(['ANTHROPIC_API_KEY', 'MINIMAX_CN_API_KEY']))
  })

  it('引用的变量在 runtime 进程里未设置 → 不注入（pi 侧同样展开失败，与 runtime 侧判据同向）', () => {
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ABSENT_PROVIDER_KEY' }])
    const env = outbound(PARENT_ENV, { TAIJI_AGENT_DATA_DIR: dataDir })
    expect(env).not.toHaveProperty('ABSENT_PROVIDER_KEY')
  })

  it('headers 值的 $ENV 引用同样放行；停用实例与 command 形态凭据不产生引用', () => {
    writeInstances([
      { id: 'a-2', instanceOf: 'anthropic', apiKey: 'k', headers: { 'X-Team': '$TEAM_ID', 'X-Static': 'v1' } },
      { id: 'a-3', instanceOf: 'anthropic', apiKey: '$DISABLED_KEY', enabled: false },
      { id: 'a-4', instanceOf: 'anthropic', apiKey: '!cat $HOME/.secret' },
    ])
    const names = readInstanceCredentialEnvNames(dataDir)
    expect([...names]).toEqual(['TEAM_ID'])
  })

  it('非托管环境（extras 无 TAIJI_AGENT_DATA_DIR）与实例文件缺失：零放行', () => {
    writeInstances([{ id: 'anthropic', instanceOf: 'anthropic', apiKey: '$ANTHROPIC_API_KEY' }])
    expect(outbound(PARENT_ENV, {})).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(readInstanceCredentialEnvNames(join(dataDir, 'no-such-dir'))).toEqual(new Set())
  })

  it('实例文件损坏 / 不可解析：零放行、不抛错（可见信号归 runtime instancesCorrupted）', () => {
    writeFileSync(getProviderInstancesPath(dataDir), '{ not json', 'utf8')
    expect(readInstanceCredentialEnvNames(dataDir)).toEqual(new Set())
    expect(() => outbound(PARENT_ENV, { TAIJI_AGENT_DATA_DIR: dataDir })).not.toThrow()
  })
})
