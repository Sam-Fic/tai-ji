#!/usr/bin/env node
/**
 * run-gui.mjs —— T1 真机全链探针（taiji 界面）：verify-taiji 同款隔离 dev 实例启动
 * （dev-instance.mjs --data-dir），经 CDP 在输入框敲 `/quota-wait <provider> +8s`，
 * 断言：命令当轮没有模型回复（armed-without-model-turn）+ 守望结束后唤醒消息出现在
 * 会话（quota-watch:finished）。独占资源 case（dev 实例），空载串行。
 *
 * dev 实例装配要点（首跑三红的修复落点，根因链见各节注释）：
 *  1. dev 前置链（prepare-builtin-plugins + bundle-extensions + electron-ensure +
 *     build:main/preload）在 dev-instance 内同步跑完才有 runtime——就绪预算必须盖住
 *     全链（首跑 120s 不够，runtime 实际晚到被误判「从未 spawn」），本探针给 300s
 *     （= acceptance T1 超时预算）。
 *  2. 数据目录不预创建：dev-instance ensureInstanceDir 对已存在目录跳过模板种子
 *     （agent/settings 默认模型等配置整体缺失）；探针只传不存在的目录路径，等种子
 *     落地后再写入守望面文件（providers.json / secrets key / remote-config mock）。
 *  3. remote-config mock 写标准缓存信封形态（{version, checkedAt, source, etags, data}，
 *     与生产写方 runtime persistCache 逐字面一致）：带新鲜 checkedAt 的合法信封命中
 *     4h 节流（refreshRemoteConfig 无 force 不重拉）→ runtime 不覆盖 mock；fetcher-view
 *     按信封 data 段取覆盖表（fixture 不偏离生产磁盘形态）。
 *  4. dev-instance 以 detached（自成一个进程组）spawn，统一清理出口按进程组终止：
 *     SIGTERM（Electron before-quit 优雅链：runtime stop → pi 收尾）→ 宽限后 SIGKILL；
 *     组外散兵（watch CLI 是 detached 孙进程）按命令行 pgrep 兜底。首跑只 kill 了
 *     非组长 wrapper pid → vite/Electron 残留 → 占住派生端口，二次装配被拦。
 *  5. 装配前端口自检：派生 vite 端口被占时，若是本探针同名实例的残留（同名数据目录
 *     在场）→ 按监听进程组清理后再装配；否则换实例名重派（dev-instance 恢复动作语义）。
 *
 * 就绪判据（verify-taiji 三条）：runtime.port 文件 + CDP 页面 URL 属本实例 Vite +
 * runtime 输出出现扩展装载行。清理按进程组与自建数据目录。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  ensureStagedCli,
  REPO_ROOT,
  startMockQuotaServer,
  windowBody,
  WATCH_PROVIDER_ID,
  WATCH_FETCHER_ID,
} from './lib/harness.mjs'

/** 探针专属实例名（决定派生端口段；确定性命名 = 残留判定与端口自检的锚）。 */
const INSTANCE_NAME = 'quota-watch-gui'
/** dev-instance 数据目录（--data-dir 值域 = ~/.taiji-dev 树内）。 */
const DATA_DIR = join(homedir(), '.taiji-dev', INSTANCE_NAME)
/** 就绪总预算（盖住 dev 前置链全量：bundle 等在负载下可达数分钟）。 */
const READY_TIMEOUT_MS = 300_000
/** 优雅退出宽限（SIGTERM → SIGKILL 升级窗）。 */
const KILL_GRACE_MS = 10_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function log(...a) {
  console.log('[e2e]', ...a)
}

/** 端口监听者 pid 清单（只取 LISTEN 态——`-i :p` 裸形态会把「连到该口的客户端连接」
 * 一并列入：探针自己的 CDP WebSocket 连接正是其一，误列为占用者 = 清理自毒）。 */
function portListenerPids(port) {
  const r = spawnSync('lsof', ['-t', '-i', `:${port}`, '-P', '-s', 'TCP:LISTEN'], { encoding: 'utf8' })
  if (r.status !== 0 || !r.stdout) return []
  return [...new Set(r.stdout.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)))]
}

/** pid 的进程组 id（读不到 = null）。 */
function pgidOf(pid) {
  const r = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' })
  const pgid = Number.parseInt((r.stdout ?? '').trim(), 10)
  return Number.isInteger(pgid) && pgid > 1 ? pgid : null
}

/** 守望 CLI 散兵进程（detached 孙进程，不在 concurrently 组内）的 pid 清单。 */
function watchCliPids() {
  const r = spawnSync('pgrep', ['-f', 'quota-watch-cli\\.js'], { encoding: 'utf8' })
  if (r.status !== 0 || !r.stdout) return []
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s))
}

/** 本探针自己所在的进程组（工具 shell 组）——组杀永不对准它（首跑静默形态的根因：
 * 清理竞态里 pgidOf 对已退出 pid 读空，旧兜底把裸 pid 当组号 kill(-pid)，撞上活组
 * （含工具 shell 组）即把执行环境一起杀，输出管道随之全丢）。 */
const OWN_PGID = (() => {
  const r = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' })
  const pgid = Number.parseInt((r.stdout ?? '').trim(), 10)
  return Number.isInteger(pgid) && pgid > 1 ? pgid : null
})()

/**
 * 按进程组终止一批 pid 所在组（先 soft 后 hard 由调用方编排）。
 * 纪律：只杀 ps 当场核实到的组（组员竞态退出的 pid 直接跳过，不做裸 pid→组号兜底）；
 * 本探针自身组永不在目标集（杀自己 = 执行环境与输出管道同归于尽）。
 */
function killGroupsOf(pids, signal) {
  const killed = []
  for (const pid of pids) {
    const pgid = pgidOf(pid)
    if (pgid === null) continue // pid 已退出（lsof→ps 竞态窗口）——无可杀，跳过
    if (pgid === OWN_PGID) {
      console.error(`[e2e] cleanup REFUSED to kill own process group (pid ${pid} resolved to own pgid ${pgid})`)
      continue
    }
    try {
      process.kill(-pgid, signal)
      killed.push(pgid)
    } catch { /* 组已不存在 */ }
  }
  return [...new Set(killed)]
}

/** 本地 mock LLM（OpenAI chat-completions SSE 最简流；单轮固定回复，零 token 零外网）。 */
async function startMockLlmServer() {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      if (!req.url?.includes('/chat/completions')) { res.writeHead(404).end('{}'); return }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'mock-llm-1', object: 'chat.completion.chunk', created: 0, model: 'e2e-llm-1', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      res.write(chunk({ role: 'assistant', content: '' }))
      res.write(chunk({ content: 'ok' }))
      res.write(chunk({}, 'stop'))
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) }
}

// ── 统一清理出口（成功 / 超时 / 异常 / 外部信号共用） ────────────────────

let mockServer = null
let llmServer = null
let instanceChild = null
let derivedPorts = { vitePort: 0, cdpPort: 0 }
let cleanupDone = false
/** dev 实例合并输出（stdout+stderr；就绪判据与失败取证读）。 */
let instanceOutput = ''

function collectTargetPids() {
  const pids = new Set()
  for (const pid of portListenerPids(derivedPorts.vitePort)) pids.add(pid)
  for (const pid of portListenerPids(derivedPorts.cdpPort)) pids.add(pid)
  for (const pid of watchCliPids()) pids.add(pid)
  if (instanceChild?.pid !== undefined) pids.add(String(instanceChild.pid))
  return [...pids]
}

async function cleanup(code) {
  if (cleanupDone) return
  cleanupDone = true
  try {
    // 优雅段：SIGTERM 组（Electron before-quit 链：runtime stop → pi 收尾）
    const targets = collectTargetPids()
    if (targets.length > 0) {
      const groups = killGroupsOf(targets, 'SIGTERM')
      log(`cleanup: SIGTERM groups [${groups.join(',')}]`)
      await sleep(KILL_GRACE_MS)
      // 升级段：SIGKILL 残留组
      const remain = collectTargetPids()
      if (remain.length > 0) {
        const killed = killGroupsOf(remain, 'SIGKILL')
        log(`cleanup: SIGKILL groups [${killed.join(',')}]`)
        await sleep(1000)
      }
    }
  } catch (err) {
    log(`cleanup kill error: ${err.message}`)
  }
  try { mockServer?.close() } catch {}
  try { llmServer?.close() } catch {}
  try { rmSync(DATA_DIR, { recursive: true, force: true }) } catch {}
  process.exit(code)
}

// 外部信号 / 未捕获异常同走清理出口（防首跑形态的残留复发）
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log(`received ${sig} — cleanup`); void cleanup(1) })
}
process.on('unhandledRejection', (err) => {
  console.error('[e2e] FAIL (unhandled rejection):', err instanceof Error ? err.message : String(err))
  void cleanup(1)
})

// ── 装配 ────────────────────────────────────────────────────────────────

/** 占用者是否本仓进程（命令行含仓库根路径）——残留判定锚（--print 会种子数据目录，
 * 目录存在性不能当「自己的残留」判据）。 */
function occupantIsOurs(pids) {
  for (const pid of pids) {
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
    if ((r.stdout ?? '').includes(REPO_ROOT)) return true
  }
  return false
}

/** dev-instance --print 派生参数解析（探测不启动）。 */
function derivePorts(name) {
  const r = spawnSync(process.execPath, [join(REPO_ROOT, 'apps/electron/scripts/dev-instance.mjs'), '--print', '--name', name], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
  const out = r.stdout ?? ''
  const vitePort = Number(/Vite:\s+http:\/\/localhost:(\d+)/.exec(out)?.[1])
  const cdpPort = Number(/CDP:\s+http:\/\/localhost:(\d+)/.exec(out)?.[1])
  if (!Number.isFinite(vitePort) || !Number.isFinite(cdpPort)) {
    throw new Error(`cannot derive ports from --print output:\n${out}`)
  }
  return { vitePort, cdpPort }
}

/** CDP Runtime.evaluate 的页面求值句柄（attachCdpPage 产物）。 */
function makeEvaluate(ws) {
  let evaluateId = 0
  return (expression) => new Promise((resolveP, rejectP) => {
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
}

/** 装配前端口自检（vite + CDP 双口）：被占 → 占用者含本仓路径 = 本探针链路的残留
 * （Electron 可能在其 vite 已死后单独存活并继续占 CDP 口——跨次投毒的实证形态），
 * 按组清扫后复用；否则换实例名重派（dev-instance 恢复动作语义）。 */
async function ensureFreePorts() {
  let instanceName = INSTANCE_NAME
  derivedPorts = derivePorts(instanceName)
  for (let round = 0; ; round++) {
    const { vitePort, cdpPort } = derivedPorts
    const occupants = [...portListenerPids(vitePort), ...portListenerPids(cdpPort)]
    if (occupants.length === 0) {
      log(`ports free (vite ${vitePort} / cdp ${cdpPort})`)
      return instanceName
    }
    if (occupantIsOurs(occupants)) {
      log(`ports ${vitePort}/${cdpPort} occupied by repo processes — own leftover, cleaning first`)
      killGroupsOf(occupants, 'SIGKILL')
      for (let i = 0; i < 20 && (portListenerPids(vitePort).length > 0 || portListenerPids(cdpPort).length > 0); i++) await sleep(500)
      continue
    }
    if (round === 0) {
      instanceName = `${INSTANCE_NAME}-${Date.now()}`
      derivedPorts = derivePorts(instanceName)
      log(`ports occupied by foreign process — re-derived instance ${instanceName} (vite ${derivedPorts.vitePort} / cdp ${derivedPorts.cdpPort})`)
      continue
    }
    throw new Error(`foreign processes still hold ports ${vitePort}/${cdpPort} after re-derive: ${occupants.join(',')}`)
  }
}

/** dev 实例派生（detached 自成进程组 = 统一清理出口可整组终止；输出缓冲供就绪判据）。 */
function spawnDevInstance(instanceName) {
  instanceChild = spawn(process.execPath, [
    join(REPO_ROOT, 'apps/electron/scripts/dev-instance.mjs'),
    '--name', instanceName,
    '--data-dir', DATA_DIR,
  ], {
    cwd: REPO_ROOT,
    detached: true, // 自成进程组 = 统一清理出口可整组终止（首跑根因 ② 的修复点）
    env: {
      ...process.env,
      TAIJI_DEV_BACKGROUND: '1',
      TAIJI_DEV_INSTANCE_NAME: instanceName,
      TAIJI_AGENT_EXT_LOG: '1',
      TAIJI_QUOTA_WATCH_POLL_INTERVAL_MS: '250',
      TAIJI_QUOTA_WATCH_RESET_BUFFER_MS: '300',
      TAIJI_QUOTA_WATCH_MIN_LEAD_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  instanceOutput = ''
  instanceChild.stdout.on('data', (d) => { instanceOutput += String(d) })
  instanceChild.stderr.on('data', (d) => { instanceOutput += String(d) })
  instanceChild.on('exit', (code) => {
    if (!cleanupDone) {
      console.error(`[e2e] FAIL: dev-instance exited early (code=${code})\n${instanceOutput.slice(-3000)}`)
      void cleanup(1)
    }
  })
}

/** 数据目录种子落地等待 + 守望面文件写入（providers/secrets/模型面/remote-config）。
 * 数据目录不预创建（模板种子义务在 dev-instance）；providers/secrets/remote-config
 * 均在模板目录清单之外或其子路径，与种子无竞争。 */
async function seedWatchSurface(mockPort, llmPort) {
  // 数据目录种子落地（ensureInstanceDir 在前置链之前，秒级出现）→ 立即写守望面文件。
  // 不写 settings.json（模板默认模型预置不被覆盖）；providers/secrets/remote-config 均
  // 在模板目录清单之外或其子路径，与种子无竞争。
  const writeStart = Date.now()
  while (!existsSync(DATA_DIR)) {
    if (Date.now() - writeStart > 30_000) throw new Error(`instance data dir not created: ${DATA_DIR}`)
    await sleep(200)
  }
  const agentDir = join(DATA_DIR, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  mkdirSync(join(DATA_DIR, 'secrets'), { recursive: true })
  mkdirSync(join(DATA_DIR, 'remote-config'), { recursive: true })
  writeFileSync(join(agentDir, 'config', 'providers.json'), JSON.stringify({
    version: 1,
    providers: { [WATCH_PROVIDER_ID]: { quota: { enabled: true, fetcher: WATCH_FETCHER_ID, credentialSource: 'exclusive', apiKeySet: true } } },
  }, null, 2))
  writeFileSync(join(DATA_DIR, 'secrets', `${WATCH_PROVIDER_ID}-apikey.txt`), 'e2e-mock-key\n')
  // 会话模型面（种子后写，覆写模板预置的 MiMo 默认——外网不可达）
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      'e2e-llm': {
        name: 'E2E LLM Provider',
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        models: [{ id: 'e2e-llm-1', name: 'E2E LLM One' }],
      },
    },
  }, null, 2))
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ 'e2e-llm': { type: 'api_key', key: 'sk-e2e-llm' } }, null, 2))
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'e2e-llm', defaultModel: 'e2e-llm-1' }, null, 2))
  // runtime 缓存信封形态（checkedAt + data）命中 4h 节流 → runtime 启动拉取被节流，
  // mock 存活；顶层 fetchers 字段 = 扩展 fetcher-view 直读面（首跑根因 ③ 的修复点）。
  const mockFetcher = {
    label: 'E2E Mock Quota', auth: ['api-key'], credential: 'bearer',
    requests: [{ name: 'main', url: `http://127.0.0.1:${mockPort}/quota` }],
    windows: [{ slot: 'fiveHour', pct: { path: 'data.pct', via: 'direct' }, resetSec: { path: 'data.resetMs', mode: 'relativeMs' } }],
  }
  writeFileSync(join(DATA_DIR, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
    version: 1,
    checkedAt: Date.now(),
    source: 'e2e-mock',
    etags: {},
    data: { version: 1, fetchers: { [WATCH_FETCHER_ID]: mockFetcher } },
  }, null, 2))
  log(`watch surface files written into ${DATA_DIR}`)
  return join(DATA_DIR, 'agent')
}

/** 就绪判据三连：runtime.port → listen-ready → 扩展装载行（预算 300s，盖住 dev 前置
 * 链全量——首跑根因 ① 的修复点）。 */
async function waitForInstanceReady() {
  const portFile = join(DATA_DIR, 'runtime.port')
  const started = Date.now()
  let lastHeartbeat = 0
  while (!existsSync(portFile)) {
    const elapsed = Date.now() - started
    if (elapsed > READY_TIMEOUT_MS) {
      throw new Error(`runtime.port timeout after ${READY_TIMEOUT_MS}ms — instance output tail:\n${instanceOutput.slice(-3000)}`)
    }
    if (elapsed - lastHeartbeat > 15000) {
      lastHeartbeat = elapsed
      log(`waiting runtime.port... ${Math.round(elapsed / 1000)}s (instance alive=${!instanceChild.killed}, output ${instanceOutput.length}b)`)
    }
    await sleep(500)
  }
  log(`runtime.port appeared after ${Math.round((Date.now() - started) / 1000)}s`)

  // 就绪判据 2：runtime listen-ready（renderer 可连）
  for (;;) {
    if (instanceOutput.includes('listen-ready on port')) break
    if (Date.now() - started > READY_TIMEOUT_MS) throw new Error('listen-ready line timeout')
    await sleep(300)
  }

  // 就绪判据 3：扩展装载行（runtime 输出通道）
  for (;;) {
    if (/resolved \d+ extensions from \d+ sources/.test(instanceOutput)) break
    if (Date.now() - started > READY_TIMEOUT_MS) throw new Error('extension loading line timeout')
    await sleep(300)
  }
  log(`instance ready (total ${Math.round((Date.now() - started) / 1000)}s)`)
  return started
}

/** CDP 接入（页面 URL 属本实例 Vite——防连错实例看旧代码）→ evaluate 句柄。 */
async function attachCdpPage(started) {
  let wsUrl = null
  while (wsUrl === null) {
    if (Date.now() - started > READY_TIMEOUT_MS) throw new Error('CDP page timeout')
    try {
      const list = await (await fetch(`http://127.0.0.1:${derivedPorts.cdpPort}/json/list`)).json()
      const page = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.url.includes(`localhost:${derivedPorts.vitePort}`))
      if (page?.webSocketDebuggerUrl !== undefined) wsUrl = page.webSocketDebuggerUrl
    } catch { /* CDP 未起，继续等 */ }
    if (wsUrl === null) await sleep(500)
  }
  log('CDP page attached')
  const WebSocket = globalThis.WebSocket
  const ws = new WebSocket(wsUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  return makeEvaluate(ws)
}

/** composer 注入命令 + send 按钮点击（contenteditable 输入面 + btn.click 提交）。 */
async function injectAndSendCommand(evaluate) {
  // 等 Landing composer 出现（app 引导约 10s：vite 按需编译 + bootstrap 五步——
  // bootstrap 完成前 querySelector 恒空，探针必须轮询而非一次性注入）。
  // composer 输入面是 contenteditable（非 textarea——textarea 轮询恒落空，run5 实证），
  // 提交 = composer-send-btn 点击（新建任务剧本：首发提交即创建 session）。
  const composerWaitStart = Date.now()
  for (;;) {
    const present = await evaluate(`Boolean(document.querySelector('[data-testid="composer-box"]'))`)
    if (present === true) break
    if (Date.now() - composerWaitStart > 120000) throw new Error('landing composer never rendered (120s)')
    await sleep(1000)
  }
  log(`landing composer visible after ${Math.round((Date.now() - composerWaitStart) / 1000)}s`)
  const command = `/quota-wait ${WATCH_PROVIDER_ID} +8s`
  const injected = await evaluate(`(() => {
    const editable = document.querySelector('[data-testid="composer-box"] [role="textbox"]')
      ?? document.querySelector('[role="textbox"]');
    if (!editable) return 'no-editable';
    editable.focus();
    document.execCommand('insertText', false, ${JSON.stringify(command)});
    return 'ok:' + (editable.textContent ?? '').slice(0, 60);
  })()`)
  if (typeof injected !== 'string' || !injected.startsWith('ok:') || !injected.includes('/quota-wait')) {
    throw new Error(`composer injection failed: ${injected}`)
  }
  log(`command injected: ${injected.slice(3)}`)
  await sleep(500)
  const sendState = await evaluate(`(() => {
    const btn = document.querySelector('[data-testid="composer-send-btn"]');
    if (!btn) return 'no-send-btn';
    btn.click();
    return 'clicked';
  })()`)
  if (sendState !== 'clicked') throw new Error(`send button click failed: ${sendState}`)
  log('send clicked')
}

/** toast 实时捕获（回执 toast 自动消失——30s 后再读恒空，run7 实证；error/info 回执
 * 都落 toast-container，首次非空文本即命令回执）。返回首个 toast 的读取器。 */
function startToastWatcher(evaluate) {
  let firstToast = ''
  const toastWatcher = (async () => {
    for (;;) {
      if (cleanupDone) return
      try {
        const text = await evaluate(`(document.querySelector('[data-testid="toast-container"]')?.innerText ?? '').slice(0, 400)`)
        if (typeof text === 'string' && text !== '' && firstToast === '') {
          firstToast = text
          log(`toast captured: ${text.replace(/\n/g, ' | ')}`)
          return
        }
      } catch { /* ws 抖动忽略 */ }
      await sleep(400)
    }
  })()
  void toastWatcher
  return () => firstToast
}

/** 守望启动证据等待：session 树 quota-watch/watch.json（running）；等待期做失败取证。 */
async function waitForWatchArmed(evaluate, getFirstToast) {
  const extRoot = join(DATA_DIR, 'ext-sessions')
  let watchDir = null
  const armStart = Date.now()
  while (watchDir === null) {
    if (Date.now() - armStart > 30000) throw new Error(`watch dir timeout — output tail:\n${instanceOutput.slice(-1500)}`)
    if (existsSync(extRoot)) {
      for (const first of readdirSync(extRoot)) {
        const candidate = join(extRoot, first, 'quota-watch')
        if (existsSync(join(candidate, 'watch.json'))) { watchDir = candidate; break }
      }
    }
    if (watchDir === null) {
      // 失败取证：捕获到的 toast 回执 + composer 残文（未提交形态）+ 会话条目痕迹
      const firstToast = getFirstToast()
      log(`toast captured: ${firstToast === '' ? '(none within window)' : firstToast.replace(/\n/g, ' | ')}`)
      const composerText = await evaluate(`(document.querySelector('[data-testid="composer-box"]')?.textContent ?? '').slice(0, 200)`)
      log(`composer text now: ${composerText === '' ? '(empty)' : composerText}`)
      const sessionGrep = collectSessionText(join(DATA_DIR, 'agent'))
      log(`session mentions quota-wait: ${sessionGrep.includes('quota-wait')}`)
    }
    if (watchDir === null) await sleep(300)
  }
  const armedState = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
  if (armedState.status !== 'running') throw new Error(`armed state ${armedState.status}`)
  log('watch armed (watch.json running)')
  return watchDir
}

/** 守望结束等待 + 会话文件断言：唤醒消息在场 + 命令当轮无模型回复。 */
async function assertWakeOutcome(watchDir, agentDir) {
  const doneStart = Date.now()
  while (!existsSync(join(watchDir, 'result.json'))) {
    if (Date.now() - doneStart > 60000) throw new Error('result.json timeout')
    await sleep(300)
  }
  log('watch finished (result.json written)')

  let sessionText = ''
  const msgStart = Date.now()
  while (Date.now() - msgStart < 20000) {
    sessionText = collectSessionText(agentDir)
    if (sessionText.includes('quota-watch:finished')) break
    await sleep(300)
  }
  const wakeIndex = sessionText.indexOf('quota-watch:finished')
  if (wakeIndex < 0) throw new Error('wake message not found in session files')
  const beforeWake = sessionText.slice(0, wakeIndex)
  if (/"role":"assistant"/.test(beforeWake)) throw new Error('assistant reply found in command turn (expected none)')
}

async function main() {
  await ensureStagedCli()
  const instanceName = await ensureFreePorts()

  // 同名残留目录 = 本探针上次运行，先清
  rmSync(DATA_DIR, { recursive: true, force: true })

  mockServer = await startMockQuotaServer([{ body: windowBody(90, 600_000) }, { body: windowBody(10, 500_000) }])
  // mock LLM（会话模型真实可达——唤醒消息 triggerTurn 开新轮，模型不可达会挂轮/报错）：
  // OpenAI chat-completions SSE 最简流（verify-provider-live-sync 同款），零 token 零外网
  llmServer = await startMockLlmServer()

  spawnDevInstance(instanceName)
  const agentDir = await seedWatchSurface(mockServer.port, llmServer.port)
  const started = await waitForInstanceReady()
  const evaluate = await attachCdpPage(started)
  await injectAndSendCommand(evaluate)
  const getFirstToast = startToastWatcher(evaluate)
  const watchDir = await waitForWatchArmed(evaluate, getFirstToast)
  await assertWakeOutcome(watchDir, agentDir)

  console.log('quota-watch:finished=1 armed-without-model-turn=1')
  console.log('[e2e] run-gui: PASS')
  await cleanup(0)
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
  void cleanup(1)
})
