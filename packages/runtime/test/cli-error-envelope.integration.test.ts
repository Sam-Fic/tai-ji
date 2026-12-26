/** @real-impl src/cli/index.ts */
/**
 * RT-8#1 CLI 不判 error 回包修复验证（code-harden 审计批次 2，验收①）：
 * ws-client `msg.id===id` 即 resolve(payload)，而 broker sendError 的 error envelope
 * 复用同 id（payload 只有 code/message）→ set-provider / delete-provider 失败仍打印
 * configured/deleted 且 exit 0，读命令显示空列表。修复 = 按 msg.type==='error' reject，
 * 经 index.ts 统一落 stderr + exit 1。
 *
 * 集成形态：真实 ws WebSocketServer 模拟 runtime 信令面（auth.result → error/success
 * envelope，wire 形状对齐 message-broker.sendError + server.ts 全局 catch），spawn 真实
 * CLI 子进程（tsx 直跑 src/cli/index.ts），断言退出码 / stdout / stderr 三面。
 *
 * 运行：cd packages/runtime && npx vitest run test/cli-error-envelope.integration.test.ts
 */
import { describe, it, expect } from 'vitest'
import { INTEGRATION_TESTS_ENABLED } from '../../../test-guard/integration-gate.ts'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI_ENTRY = resolve(__dirname, '../src/cli/index.ts')

/** 服务端对业务命令的回包模式（每个用例的 fixture 独占一个模式） */
type ServerMode =
  | { kind: 'error'; code: string; message: string }
  | { kind: 'success' }

/** spawn 真实 CLI 子进程，收集退出码与 stdout/stderr */
function runCliChild(args: string[], dataDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TAIJI_AGENT_DATA_DIR: dataDir },
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', rejectP)
    child.on('close', (code) => { resolveP({ code, stdout, stderr }) })
  })
}

/**
 * 每个用例自建桩 WebSocketServer + 临时数据目录（runtime.port/runtime-token），
 * 回包模式随 fixture 封闭不跨用例共享——用例间零共享可变状态，4 个 spawn 可并发。
 */
async function runCli(args: string[], mode: ServerMode): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // 临时数据目录：runtime.port + runtime-token（CLI 的端口/token 发现通道）
  const dataDir = mkdtempSync(join(tmpdir(), 'taiji-cli-integration.'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  try {
    // port 0 = 随机端口，须等 listening 后才能取真实端口
    await new Promise<void>((resolveListening) => { server.once('listening', resolveListening) })
    const port = (server.address() as { port: number }).port
    writeFileSync(join(dataDir, 'runtime.port'), String(port), 'utf-8')
    writeFileSync(join(dataDir, 'runtime-token'), 'integration-test-token', 'utf-8')

    server.on('connection', (ws: WebSocket) => {
      ws.on('message', (raw: Buffer) => {
        const msg = JSON.parse(raw.toString()) as { type: string; id?: string }
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: true } }))
          return
        }
        // 业务命令回包：error envelope 复用请求 id（对齐 message-broker.sendError 的
        // wire 形状 { type:'error', id, payload:{ code, message } }）
        if (mode.kind === 'error') {
          ws.send(JSON.stringify({ type: 'error', id: msg.id, payload: { code: mode.code, message: mode.message } }))
        } else {
          ws.send(JSON.stringify({ type: 'config.providerUpdated', id: msg.id, payload: { providerId: 'cli-test' } }))
        }
      })
    })

    return await runCliChild(args, dataDir)
  } finally {
    // 子进程已退出；兜底 terminate 残留连接，保证 server.close 回调必定触发
    for (const client of server.clients) client.terminate()
    await new Promise<void>((resolveClose) => { server.close(() => { resolveClose() }) })
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

// 子进程 spawn + tsx 注册链，CI 满并行下冷启可达数秒（对齐 plugin-sandbox fork 用例的
// 显式超时登记口径）；本地实测 <1s/条
const TEST_TIMEOUT_MS = 20_000

// 文件级集成组成员（packages/runtime/vitest.config.ts INTEGRATION_TESTS，e2e-map E2E-INTEG 登记）：
// 门控关闭时本文件不被收集（main exclude + integration include 条件化），下方 skipIf 是
// 防配置漂移的二道防线。2026-10-27 测试范围收缩（真 WS server / 真 CLI spawn / 真 PTY 迁出无门控默认档）：
// 单跑本文件须带 TAIJI_TEST_INTEGRATION=1（run 命令见 e2e-map 对应 E2E-INTEG 规则）。
// 两个 describe 都标 concurrent（options 形态保留 describe.skipIf(...)( 调用形状，供
// check-integration-carriers 静态识别门控区间）：4 个用例各自独立 fixture，可并行。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)('RT-8#1: CLI error envelope → 非 0 退出（写命令）', { concurrent: true }, () => {
  it('delete-provider 对不存在的 provider（runtime 回 PROVIDER_NOT_FOUND）→ exit ≠ 0，stdout 无 "deleted"，stderr 含 code/消息/恢复动作', async () => {
    const result = await runCli(['delete-provider', '--name', 'ghost'], { kind: 'error', code: 'PROVIDER_NOT_FOUND', message: 'Provider "ghost" not found' })
    expect(result.code).not.toBe(0)
    expect(result.code).not.toBe(null)
    expect(result.stdout).not.toContain('deleted')
    expect(result.stderr).toContain('PROVIDER_NOT_FOUND')
    expect(result.stderr).toContain('Provider "ghost" not found')
    expect(result.stderr).toMatch(/retry|logs/)
  }, TEST_TIMEOUT_MS)

  it('set-provider 失败（runtime 回 invalid_provider_type）→ exit ≠ 0，stdout 无 "configured"，stderr 含 code/消息', async () => {
    const result = await runCli(['set-provider', '--name', 'my-id', '--provider', 'bogus'], { kind: 'error', code: 'invalid_provider_type', message: 'Unknown provider type "bogus"' })
    expect(result.code).not.toBe(0)
    expect(result.code).not.toBe(null)
    expect(result.stdout).not.toContain('configured')
    expect(result.stderr).toContain('invalid_provider_type')
    expect(result.stderr).toContain('Unknown provider type "bogus"')
  }, TEST_TIMEOUT_MS)

  it('list-providers（读命令）失败 → exit ≠ 0（不得显示空列表假成功）', async () => {
    const result = await runCli(['list-providers'], { kind: 'error', code: 'handler_error', message: 'config store unavailable' })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('handler_error')
  }, TEST_TIMEOUT_MS)
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)('RT-8#1: 成功路径输出不变（回归保护）', { concurrent: true }, () => {
  it('delete-provider 成功回包 → exit 0 + stdout "provider ghost deleted"', async () => {
    const result = await runCli(['delete-provider', '--name', 'ghost'], { kind: 'success' })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('provider ghost deleted')
  }, TEST_TIMEOUT_MS)
})
