#!/usr/bin/env node
/**
 * run-gui.mjs —— T1 真机全链探针（taiji 界面）：verify-taiji 同款隔离 dev 实例启动
 * （dev-instance.mjs --data-dir），经 CDP 在输入框敲 `/quota-wait <provider> +8s`，
 * 断言：命令当轮没有模型回复（armed-without-model-turn）+ 守望结束后唤醒消息出现在
 * 会话（quota-watch:finished）。独占资源 case（dev 实例），空载串行。
 *
 * 就绪判据（verify-taiji 三条）：runtime.port 文件出现 + CDP 页面 URL 属本实例 Vite +
 * runtime 日志出现扩展装载行。清理按记录 PID 与自建数据目录。
 *
 * 依赖：dev 工具链在位（vite / electron dist symlink——worktree 经 git-cwt 初始化即有）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ensureStagedCli,
  REPO_ROOT,
  startMockQuotaServer,
  windowBody,
  WATCH_PROVIDER_ID,
  WATCH_FETCHER_ID,
} from './lib/harness.mjs'

const scenarioArgs = process.argv.slice(2)
const UNTIL = ' +8s'

async function main() {
  await ensureStagedCli()
  const mock = await startMockQuotaServer([{ body: windowBody(90, 600_000) }, { body: windowBody(10, 500_000) }])

  // 隔离数据目录（dev-instance 值域 = ~/.taiji-dev/ 树内）
  const devRoot = join(homedir(), '.taiji-dev')
  mkdirSync(devRoot, { recursive: true })
  const dataDir = mkdtempSync(join(devRoot, 'quota-watch-gui-'))
  const agentDir = join(dataDir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  mkdirSync(join(dataDir, 'secrets'), { recursive: true })
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  writeFileSync(join(agentDir, 'config', 'providers.json'), JSON.stringify({
    version: 1,
    providers: { [WATCH_PROVIDER_ID]: { quota: { enabled: true, fetcher: WATCH_FETCHER_ID, credentialSource: 'exclusive', apiKeySet: true } } },
  }, null, 2))
  writeFileSync(join(dataDir, 'secrets', `${WATCH_PROVIDER_ID}-apikey.txt`), 'e2e-mock-key\n')
  writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
    version: 1,
    fetchers: { [WATCH_FETCHER_ID]: {
      label: 'E2E Mock Quota', auth: ['api-key'], credential: 'bearer',
      requests: [{ name: 'main', url: `http://127.0.0.1:${mock.port}/quota` }],
      windows: [{ slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } }],
    } },
  }, null, 2))
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultMode: 'rpc' }))

  // 派生端口（--print 只探测不启动）
  const printOut = await new Promise((resolveP) => {
    const p = spawn(process.execPath, [join(REPO_ROOT, 'apps/electron/scripts/dev-instance.mjs'), '--print'], { cwd: REPO_ROOT })
    let out = ''
    p.stdout.on('data', (d) => { out += String(d) })
    p.on('exit', () => resolveP(out))
  })
  const vitePort = Number(/Vite:\s+http:\/\/localhost:(\d+)/.exec(printOut)?.[1])
  const cdpPort = Number(/CDP:\s+http:\/\/localhost:(\d+)/.exec(printOut)?.[1])
  if (!Number.isFinite(vitePort) || !Number.isFinite(cdpPort)) throw new Error(`cannot derive ports from --print output:\n${printOut}`)

  const instance = spawn(process.execPath, [
    join(REPO_ROOT, 'apps/electron/scripts/dev-instance.mjs'),
    '--data-dir', dataDir,
  ], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TAIJI_DEV_BACKGROUND: '1',
      TAIJI_QUOTA_WATCH_POLL_INTERVAL_MS: '250',
      TAIJI_QUOTA_WATCH_RESET_BUFFER_MS: '300',
      TAIJI_QUOTA_WATCH_MIN_LEAD_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let instanceOut = ''
  instance.stdout.on('data', (d) => { instanceOut += String(d) })
  instance.stderr.on('data', (d) => { instanceOut += String(d) })
  const cleanup = (code) => {
    try { process.kill(-instance.pid, 'SIGKILL') } catch { try { instance.kill('SIGKILL') } catch {} }
    mock.close()
    rmSync(dataDir, { recursive: true, force: true })
    process.exit(code)
  }

  try {
    // 就绪判据 1：runtime.port 文件
    const started = Date.now()
    while (!existsSync(join(dataDir, 'runtime.port'))) {
      if (Date.now() - started > 120000) throw new Error(`runtime.port timeout\n${instanceOut.slice(-2000)}`)
      await new Promise((r) => setTimeout(r, 500))
    }
    // 就绪判据 2：CDP 页面属本实例
    let wsUrl = null
    while (wsUrl === null) {
      if (Date.now() - started > 120000) throw new Error(`CDP page timeout\n${instanceOut.slice(-2000)}`)
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
        const page = list.find((t) => t.type === 'page' && t.url.includes(`localhost:${vitePort}`))
        if (page?.webSocketDebuggerUrl !== undefined) wsUrl = page.webSocketDebuggerUrl
      } catch { /* CDP 未起，继续等 */ }
      if (wsUrl === null) await new Promise((r) => setTimeout(r, 500))
    }
    // 就绪判据 3：扩展装载日志
    const logsDir = join(dataDir, 'logs')
    while (true) {
      const logs = existsSync(logsDir) ? readdirSync(logsDir).filter((f) => f.startsWith('runtime-')) : []
      const loaded = logs.some((f) => /resolved \d+ extensions from \d+ sources/.test(readFileSync(join(logsDir, f), 'utf8')))
      if (loaded) break
      if (Date.now() - started > 120000) throw new Error('extension loading timeout')
      await new Promise((r) => setTimeout(r, 500))
    }

    // CDP 驱动：composer 注入命令 + Enter
    const WebSocket = globalThis.WebSocket
    const ws = new WebSocket(wsUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    let evaluateId = 0
    const evaluate = (expression) => new Promise((resolveP, rejectP) => {
      const id = ++evaluateId
      const onMessage = (event) => {
        const msg = JSON.parse(String(event.data))
        if (msg.id === id) {
          ws.removeEventListener('message', onMessage)
          if (msg.error !== undefined) rejectP(new Error(msg.error.message))
          else resolveP(msg.result?.result?.value)
        }
      }
      ws.addEventListener('message', onMessage)
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    })
    const command = `/quota-wait ${WATCH_PROVIDER_ID}${UNTIL}`
    const injected = await evaluate(`(() => {
      const ta = document.querySelector('textarea[data-testid="composer-box"]')
        || document.querySelector('[data-testid="composer-box"] textarea')
        || document.querySelector('textarea');
      if (!ta) return 'no-composer';
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(command)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      return 'ok';
    })()`)
    if (injected !== 'ok') throw new Error(`composer injection failed: ${injected}`)

    // 守望启动证据：session 树 quota-watch/watch.json（running）
    const extRoot = join(dataDir, 'ext-sessions')
    let sessionId = null
    const armStart = Date.now()
    while (sessionId === null) {
      if (Date.now() - armStart > 30000) throw new Error(`watch dir timeout\n${instanceOut.slice(-1500)}`)
      if (existsSync(extRoot)) {
        const first = readdirSync(extRoot)[0]
        if (first !== undefined && existsSync(join(extRoot, first, 'quota-watch', 'watch.json'))) sessionId = first
      }
      if (sessionId === null) await new Promise((r) => setTimeout(r, 300))
    }
    const watchDir = join(extRoot, sessionId, 'quota-watch')
    const armedState = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
    if (armedState.status !== 'running') throw new Error(`armed state ${armedState.status}`)

    // 守望结束
    const doneStart = Date.now()
    while (!existsSync(join(watchDir, 'result.json'))) {
      if (Date.now() - doneStart > 60000) throw new Error('result.json timeout')
      await new Promise((r) => setTimeout(r, 300))
    }

    // 会话文件断言：唤醒消息在场 + 命令当轮无模型回复
    let sessionText = ''
    const msgStart = Date.now()
    while (Date.now() - msgStart < 20000) {
      sessionText = collectSessionText(agentDir)
      if (sessionText.includes('quota-watch:finished')) break
      await new Promise((r) => setTimeout(r, 300))
    }
    if (!sessionText.includes('quota-watch:finished')) throw new Error('wake message not found in session files')
    if (/"role":"assistant"/.test(sessionText)) throw new Error('assistant reply found in command turn (expected none)')

    console.log('quota-watch:finished=1 armed-without-model-turn=1')
    console.log('[e2e] run-gui: PASS')
    cleanup(0)
  } catch (err) {
    console.error(`[e2e] FAIL: ${err.message}`)
    console.error(instanceOut.slice(-3000))
    cleanup(1)
  }
}

/** 递归收集 pi 会话 jsonl 文本（agent 目录树；不存在 = 空串）。 */
function collectSessionText(agentDir) {
  const out = []
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.jsonl')) { try { out.push(readFileSync(p, 'utf8')) } catch {} }
    }
  }
  walk(agentDir)
  return out.join('\n')
}

main().catch((err) => {
  console.error(`[e2e] FAIL: ${err.message}`)
  process.exit(1)
})
