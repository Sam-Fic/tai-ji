/**
 * RpcClient holder 启动分支单测（TAIJI_PI_HOLDER_SOCKET 在场 → spawn 走 holder 通道）。
 *
 * 被测缺口：start() 的 holder 分支（spawnViaHolder / resumeViaHolder 选择）、holder 会话
 * 日志路径组装（holderSessionLogPath）、retargetSessionLog 的 holder relabel 转发此前零
 * 覆盖（既有 rpc-client 测试全部 mock 成 direct spawn 形态）。
 *
 * 形态：同进程 fake holder server（UDS 回环）承载完整 spawn → stdin RPC → 响应回注 → kill
 * 的端到端帧流，事件断言、无 sleep 盲等。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/rpc-client-holder.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RpcClient } from '../rpc-client.js'
import { getSessionStoreDir } from '@taiji/shared/paths'
import { startFakeHolder, waitFor, type FakeHolderServer } from './helpers/fake-holder-server.js'

let server: FakeHolderServer | null = null
let cwdDir: string | null = null

afterEach(async () => {
  await server?.close()
  server = null
  vi.unstubAllEnvs()
  if (cwdDir) {
    await rm(cwdDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    cwdDir = null
  }
})

async function holderModeClient(sessionId: string): Promise<RpcClient> {
  server = await startFakeHolder()
  vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', server.socketPath)
  cwdDir = await mkdtemp(join(tmpdir(), 'rpc-holder-cwd-'))
  const client = new RpcClient({ sessionId, cwd: cwdDir })
  await client.start()
  return client
}

describe('RpcClient.start() holder 分支', () => {
  it('spawn 请求走 holder 通道：spawn 帧携带 sessionId/cmd 与 holder 会话日志路径；start 正常完成', async () => {
    const client = await holderModeClient('temp-id-1')
    const spawnFrame = server!.allFrames().find((f) => f.type === 'spawn')
    expect(spawnFrame).toMatchObject({ type: 'spawn', sessionId: 'temp-id-1', cmd: 'pi', cwd: cwdDir })
    // holder 会话日志路径：session 树 ext-sessions/<sessionId>/logs/pi-<当日>.jsonl
    const expectedDate = new Date().toISOString().slice(0, 10)
    expect(String(spawnFrame!.sessionLogPath)).toBe(`${getSessionStoreDir()}/temp-id-1/logs/pi-${expectedDate}.jsonl`)
    // start 已完成进程事件接线：出站 RPC 写入 holder stdin 通道
    const rpc = client.sendCommand('get_state')
    await waitFor(() => server!.allFrames().some((f) => f.type === 'stdin' && String((f as { data?: string }).data).includes('"type":"get_state"')))
    const stdinFrame = server!.allFrames().find((f) => f.type === 'stdin') as { data: string }
    const rpcId = (JSON.parse(stdinFrame.data) as { id: number }).id
    // holder 侧回注 RPC 响应（frames 帧承载 stdout 行）→ sendCommand 结对 resolve
    server!.push(0, { type: 'frames', instanceId: 1, from: 0, to: 33, lines: [JSON.stringify({ type: 'response', id: rpcId, success: true, data: { ok: true } }), ''] })
    expect(await rpc).toMatchObject({ type: 'response', success: true, data: { ok: true } })
    await client.kill()
    await waitFor(() => server!.allFrames().some((f) => f.type === 'kill'))
  })

  it('retargetSessionLog：holder 实例键 relabel 转发（tempId → pi 真实 id），帧携带新 tee 落点', async () => {
    const client = await holderModeClient('temp-id-2')
    client.retargetSessionLog('real-id-2')
    await waitFor(() => server!.allFrames().some((f) => f.type === 'relabel'))
    // relabel 帧携带真实 id 树新 tee 落点：holder 据此同步 rename tee 树（dmg-r1-4），
    // 否则卡死诊断证据永久滞留 tempId 树（holder 模式 runtime 侧 piSessionLog 恒 null，
    // direct 模式的 migratePiSessionLogTree 迁移通道在 holder 模式不可达）。
    const expectedDate = new Date().toISOString().slice(0, 10)
    expect(server!.allFrames().find((f) => f.type === 'relabel')).toEqual({
      type: 'relabel',
      instanceId: 1,
      sessionId: 'real-id-2',
      sessionLogPath: `${getSessionStoreDir()}/real-id-2/logs/pi-${expectedDate}.jsonl`,
    })
    await client.kill()
    await waitFor(() => server!.allFrames().some((f) => f.type === 'kill'))
  })
})
