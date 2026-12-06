#!/usr/bin/env node
/**
 * run-arm.mjs —— /quota-wait 命令真机探针（T2/T3/T4/T5；真实 pi 进程 + 真实扩展 +
 * 本地 mock 额度服务，零外网零 token）。场景：
 *   recover          T2：第二次查询返回恢复信号 → 免模型起守望，结束后唤醒消息进会话
 *   deadline         T3：显式截止时刻到点退出并唤醒会话
 *   files            T4：状态/结果/日志三件落 session 树 quota-watch 目录，schema 核验
 *   deadline-default T5：不带截止时刻，守到窗口重置 + 缓冲退出
 * 断言面：进程退出码、文件系统状态（watch.json / result.json / watch.log）、会话文件
 * 里的消息条目（customType quota-watch:finished）。路由相关场景（route-*）由 B-route
 * 枝补齐；单参数缺省守望对象解析依赖 ctx.model，本探针全部显式给 provider。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  assertContains,
  ensureStagedCli,
  REPO_ROOT,
  setupWatchDataDir,
  startMockQuotaServer,
  watchEnv,
  waitFor,
  windowBody,
} from './lib/harness.mjs'

const EXT = join(REPO_ROOT, 'extensions/universal/provider-aggregation')
const PI_BIN = join(REPO_ROOT, 'node_modules/.bin/pi')
const scenario = process.argv[2] ?? 'recover'

const scenarios = {
  recover: {
    args: '/quota-wait e2e-quota-provider +8s',
    responses: [{ body: windowBody(90, 600_000) }, { body: windowBody(10, 500_000) }],
    expectReason: 'recovered',
    expectSessionMessage: true,
  },
  deadline: {
    args: '/quota-wait e2e-quota-provider +8s',
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    expectSessionMessage: true,
  },
  files: {
    args: '/quota-wait e2e-quota-provider +5s',
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    schemaCheck: true,
  },
  'deadline-default': {
    // 不带截止时刻：缺省守到首查重置点 + 缓冲（resetMs 3000 + buffer 300 → 约 3.3s 到点）
    args: '/quota-wait e2e-quota-provider',
    responses: [{ body: windowBody(95, 3_000) }],
    expectReason: 'deadline',
    expectSessionMessage: true,
  },
}
const config = scenarios[scenario]
if (config === undefined) {
  console.error(`unknown scenario: ${scenario}（trunk: recover / deadline / files / deadline-default；route-*/duplicate/stop-* 由后续枝补齐）`)
  process.exit(1)
}

await ensureStagedCli()
const mock = await startMockQuotaServer(config.responses)
const { dataDir } = setupWatchDataDir(mock.port)
const sessionDir = mkdtempSync(join(tmpdir(), 'quota-watch-arm-sessions-'))
const log = (...a) => console.log('[e2e]', ...a)
const createdPids = []

const child = spawn(PI_BIN, [
  '-ne', '--mode', 'rpc',
  '--session-dir', sessionDir,
  '--approve',
  '--extension', EXT,
], {
  cwd: REPO_ROOT,
  env: { ...process.env, ...watchEnv(dataDir) },
  stdio: ['pipe', 'pipe', 'pipe'],
})
createdPids.push(child.pid)
let stderrBuf = ''
child.stderr.on('data', (d) => { stderrBuf += String(d) })

const pending = new Map()
let seq = 0
let outBuf = ''
child.stdout.on('data', (d) => {
  outBuf += String(d)
  let idx
  while ((idx = outBuf.indexOf('\n')) >= 0) {
    const line = outBuf.slice(0, idx); outBuf = outBuf.slice(idx + 1)
    const t = line.trim(); if (!t) continue
    let msg
    try { msg = JSON.parse(t) } catch { continue }
    if (msg.type === 'response' && msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg); pending.delete(msg.id)
    }
  }
})

function rpc(type, params = {}, timeoutMs = 30000) {
  const id = `c${++seq}`
  return new Promise((resolveP, rejectP) => {
    const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`timeout: ${type}`)) }, timeoutMs)
    pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg) })
    child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n')
  })
}

function cleanup(code) {
  try { child.kill('SIGKILL') } catch {}
  mock.close()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(sessionDir, { recursive: true, force: true })
  process.exit(code)
}

try {
  // pi rpc 无启动横幅（stdout 只在 RPC 应答时出帧）——直接发命令，按回执定序

  // 起守望（prompt 回执 = 扩展命令 handler 已返回——scheduler 探针同款定序）
  const res = await rpc('prompt', { message: config.args }, 30000)
  if (res.success === false) throw new Error(`quota-wait command failed: ${res.error}`)

  // watch.json 出现 = CLI 已起（session 树 quota-watch 域）
  const extSessionsRoot = join(dataDir, 'ext-sessions')
  await waitFor(() => existsSync(extSessionsRoot) && readdirSync(extSessionsRoot).length > 0, 15000, 'watch dir created')
  const sessionId = readdirSync(extSessionsRoot)[0]
  const watchDir = join(extSessionsRoot, sessionId, 'quota-watch')
  await waitFor(() => existsSync(join(watchDir, 'watch.json')), 10000, 'watch.json created')
  const state = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
  if (state.status !== 'running') throw new Error(`watch state after arm: ${state.status}`)

  // 结果落定
  await waitFor(() => existsSync(join(watchDir, 'result.json')), 60000, 'result.json written')
  await waitFor(() => {
    const s = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
    return s.status !== 'running'
  }, 20000, 'watch state terminal')
  const finalState = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
  const result = JSON.parse(readFileSync(join(watchDir, 'result.json'), 'utf8'))

  // 会话文件里的唤醒消息条目
  let sessionHasMessage = false
  let sessionText = ''
  await waitFor(() => {
    const files = readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'))
    sessionText = files.map((f) => readFileSync(join(sessionDir, f), 'utf8')).join('\n')
    sessionHasMessage = sessionText.includes('quota-watch:finished')
    return sessionHasMessage || finalState.status === 'failed'
  }, 20000, 'session wake message')
  sessionHasMessage = sessionText.includes('quota-watch:finished')

  let output = `scenario=${scenario} reason=${result.reason} status=${finalState.status} delivered=${finalState.delivered} `
  output += `ext-sessions=${watchDir.includes('ext-sessions')} `
  output += sessionHasMessage ? 'quota-watch:finished=1 ' : 'quota-watch:finished=0 '
  if (result.expectedResetAt !== null) output += `expected-reset=${result.expectedResetAt} `
  output += `polled-rounds=${result.polledRounds}`
  console.log(output)

  if (result.reason !== config.expectReason) {
    console.error(`[e2e] FAIL reason ${result.reason} != ${config.expectReason}\nstderr=${stderrBuf.slice(0, 2000)}`)
    cleanup(1)
  }
  if (config.expectSessionMessage === true && !sessionHasMessage) {
    console.error('[e2e] FAIL: wake message (quota-watch:finished) not found in session file')
    cleanup(1)
  }

  if (config.schemaCheck === true) {
    const stateFields = ['version', 'sessionId', 'status', 'providerId', 'target', 'pid', 'startedAtMs', 'untilMs', 'delivered', 'updatedAtMs']
    const resultFields = ['version', 'sessionId', 'providerId', 'pid', 'startedAtMs', 'finishedAtMs', 'exitCode', 'reason', 'untilMs', 'expectedResetAt', 'firstQuery', 'lastQuery', 'polledRounds']
    const missingState = stateFields.filter((f) => finalState[f] === undefined)
    const missingResult = resultFields.filter((f) => result[f] === undefined)
    const logExists = existsSync(join(watchDir, 'watch.log')) && readFileSync(join(watchDir, 'watch.log'), 'utf8').length > 0
    const residue = readdirSync(watchDir).filter((f) => f.endsWith('.tmp'))
    const targetKindOk = finalState.target.kind === 'explicit'
    const ok = missingState.length === 0 && missingResult.length === 0 && logExists && residue.length === 0 && targetKindOk
      && finalState.version === 1 && result.version === 1
    if (!ok) {
      console.error(`[e2e] FAIL schema: missingState=${missingState} missingResult=${missingResult} logExists=${logExists} residue=${residue} target=${JSON.stringify(finalState.target)}`)
      cleanup(1)
    }
    console.log('schema-ok=1')
  }

  console.log(`[e2e] run-arm ${scenario}: PASS`)
  cleanup(0)
} catch (err) {
  console.error(`[e2e] FAIL: ${err.message}\nstderr=${stderrBuf.slice(0, 2000)}`)
  cleanup(1)
}
