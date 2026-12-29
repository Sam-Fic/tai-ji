import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, checkEq, finish } from './_assert.mjs'
import { UPDATE_PHASES, UPDATE_STATUS_FRAME_TYPE, isUpdateStatusSnapshot } from '../../packages/shared/src/update-domain.ts'
import {
  DEV_DATA_PARENT,
  EXT_READY_MIN_COUNT,
  canConnect,
  cdpPages,
  resolvedExtensionCount,
} from '../../.agents/skills/verify-taiji/scripts/lib/instance.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const doctorPath = path.join(repoRoot, '.agents', 'skills', 'verify-taiji', 'scripts', 'doctor.mjs')
const launcherPath = path.join(repoRoot, 'apps', 'electron', 'scripts', 'dev-instance.mjs')
const runId = `l7-${Date.now().toString(36)}-${process.pid}`
const dataDir = path.join(DEV_DATA_PARENT, `verify-${runId}`)
const reqId = `l7-trunk-${runId}`

const POLL_INTERVAL_MS = 1000
const DOCTOR_TIMEOUT_MS = 90_000
const READY_BUDGET_MS = 90_000
const REPLY_BUDGET_MS = 30_000
const EXIT_BUDGET_MS = 30_000
const PORT_RELEASE_BUDGET_MS = 60_000

function poll() {
  return new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
}

const EXECUTOR_IDENTITY_ENV_PREFIX = 'PI_SUBAGENT_'
const EXECUTOR_IDENTITY_ENV_KEYS = [
  'PI_SESSION_ID',
  'PI_SESSION_FILE',
  'PI_MODEL',
  'PI_PROVIDER',
  'PI_REASONING_LEVEL',
  'PI_CODING_AGENT_DIR',
  'PI_WORKFLOW_SCHEMA',
  'TAIJI_AGENT_SUBAGENT',
  'TAIJI_SUBAGENT_CONTROL_SOCKET',
  'TAIJI_SUBAGENT_CONTROL_ROOT_SESSION_ID',
  'TAIJI_AGENT_PACKAGED',
  'TAIJI_RUNTIME_ID',
  'TAIJI_RUNTIME_TOKEN',
  'TAIJI_AGENT_ENGINE_NODE',
  'TAIJI_AGENT_ENGINE_ROOTS',
  'TAIJI_AGENT_DATA_DIR',
]

function withoutExecutorIdentity(source) {
  const env = { ...source }
  for (const key of Object.keys(env)) {
    if (key.startsWith(EXECUTOR_IDENTITY_ENV_PREFIX)) delete env[key]
  }
  for (const key of EXECUTOR_IDENTITY_ENV_KEYS) delete env[key]
  return env
}

function runDoctor() {
  const r = spawnSync('node', [doctorPath, repoRoot, '--data-dir', dataDir, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: DOCTOR_TIMEOUT_MS,
  })
  if (r.status !== 0 || !r.stdout) return null
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
  }
}

function readRuntimePort() {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'runtime.port'), 'utf8').trim()
    return /^\d+$/.test(raw) ? Number(raw) : null
  } catch {
    return null
  }
}

function cdpOnVite(pages, vitePort) {
  return Array.isArray(pages) && pages.some((p) => typeof p.url === 'string' && p.url.startsWith(`http://localhost:${vitePort}`))
}

function lsofPids(port) {
  const r = spawnSync('lsof', ['-ti', `:${port}`], { encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0 || !r.stdout) return []
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
}

async function waitPortFree(port) {
  const deadline = Date.now() + PORT_RELEASE_BUDGET_MS
  while (Date.now() < deadline) {
    if (lsofPids(port).length === 0) return true
    await poll()
  }
  return false
}

function preview(value) {
  try {
    return JSON.stringify(value)?.slice(0, 200) ?? String(value)
  } catch {
    return String(value)
  }
}

function wsRoundtrip(runtimePort, token) {
  return new Promise((resolve) => {
    let ws = null
    let settled = false
    let budget = null
    const done = (value) => {
      if (settled) return
      settled = true
      if (budget) clearTimeout(budget)
      try {
        ws?.close()
      } catch {}
      resolve(value)
    }
    budget = setTimeout(() => {
      done({ ok: false, reason: `update.status reply 未在 ${REPLY_BUDGET_MS}ms 断言预算内到达` })
    }, REPLY_BUDGET_MS)
    try {
      ws = new WebSocket(`ws://127.0.0.1:${runtimePort}`)
    } catch (err) {
      done({ ok: false, reason: `WebSocket 构造失败: ${err?.message ?? err}` })
      return
    }
    ws.onerror = (ev) => {
      done({ ok: false, reason: `WS error: ${ev?.error?.message ?? ev?.message ?? 'unknown'}` })
    }
    ws.onclose = (ev) => {
      if (!settled) done({ ok: false, reason: `WS 提前关闭 code=${ev?.code}` })
    }
    let authed = false
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', payload: { token } }))
    }
    ws.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (!authed) {
        if (msg.type === 'auth.result') {
          if (msg.payload?.ok === true) {
            authed = true
            ws.send(JSON.stringify({ type: UPDATE_STATUS_FRAME_TYPE, id: reqId, payload: {} }))
          } else {
            done({ ok: false, reason: `auth 被拒: ${preview(msg.payload)}` })
          }
        }
        return
      }
      if (msg.type === UPDATE_STATUS_FRAME_TYPE && msg.id === reqId) {
        done({ ok: true, snapshot: msg.payload })
        return
      }
      if (msg.type === 'error' && msg.id === reqId) {
        done({ ok: false, reason: `runtime error 帧: ${msg.payload?.code} ${msg.payload?.message}`.slice(0, 300) })
      }
    }
  })
}

let instanceOutTail = ''
let instanceErrTail = ''
function collectTail(sink) {
  return (chunk) => {
    sink.value += String(chunk)
    if (sink.value.length > 8000) sink.value = sink.value.slice(-8000)
  }
}
const outSink = { get value() { return instanceOutTail }, set value(v) { instanceOutTail = v } }
const errSink = { get value() { return instanceErrTail }, set value(v) { instanceErrTail = v } }

let instance = null
let vitePort = 0
let cdpPort = 0
let runtimePort = 0
let mainPathOk = false

async function cleanup() {
  if (instance && instance.exitCode === null) {
    try {
      instance.kill('SIGTERM')
    } catch {}
    const exitDeadline = Date.now() + EXIT_BUDGET_MS
    while (Date.now() < exitDeadline && instance.exitCode === null) await poll()
    if (instance.exitCode === null) {
      try {
        instance.kill('SIGKILL')
      } catch {}
    }
  }
  for (const port of [vitePort, cdpPort, runtimePort].filter((p) => p > 0)) {
    const freed = await waitPortFree(port)
    check(`端口 ${port} 已释放`, freed, `残留占用 PID: ${lsofPids(port).join(', ')}`)
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {}
  check('探针数据目录已清理', !fs.existsSync(dataDir), dataDir)
}

try {
  const pre = runDoctor()
  checkEq('doctor 预检 verdict GREEN（端口空闲 + 实例未启动）', pre?.verdict ?? 'NO_JSON', 'GREEN')
  checkEq('doctor 预检 running=false（dev-instance 资源键独占）', pre?.running ?? 'missing', false)
  vitePort = typeof pre?.vitePort === 'number' ? pre.vitePort : 0
  cdpPort = typeof pre?.cdpPort === 'number' ? pre.cdpPort : 0
  check('doctor 预检产出 vite/cdp 端口（不背数字）', vitePort > 0 && cdpPort > 0, `vitePort=${vitePort} cdpPort=${cdpPort}`)

  if (pre?.verdict === 'GREEN' && vitePort > 0 && cdpPort > 0) {
    instance = spawn('node', [launcherPath, '--data-dir', dataDir], {
      cwd: repoRoot,
      env: { ...withoutExecutorIdentity(process.env), TAIJI_DEV_BACKGROUND: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    instance.stdout.on('data', collectTail(outSink))
    instance.stderr.on('data', collectTail(errSink))

    let ready = false
    let notReadyWhy = ''
    const readyDeadline = Date.now() + READY_BUDGET_MS
    while (Date.now() < readyDeadline) {
      if (instance.exitCode !== null) {
        notReadyWhy = `dev-instance 进程提前退出 code=${instance.exitCode}`
        break
      }
      runtimePort = readRuntimePort()
      if (!runtimePort) {
        await poll()
        continue
      }
      const pages = await cdpPages(cdpPort)
      if (!cdpOnVite(pages, vitePort)) {
        await poll()
        continue
      }
      const ext = resolvedExtensionCount(dataDir)
      if (!ext.seen || ext.count < EXT_READY_MIN_COUNT) {
        await poll()
        continue
      }
      if (!(await canConnect(runtimePort))) {
        await poll()
        continue
      }
      ready = true
      break
    }
    mainPathOk = ready && instance.exitCode === null
    if (!ready && !notReadyWhy) {
      notReadyWhy = `就绪预算 ${READY_BUDGET_MS}ms 内未集齐（runtimePort=${runtimePort} ext=${preview(resolvedExtensionCount(dataDir))}）`
    }
    check('就绪判据三条（runtime.port 文件 + CDP 页面属本实例 vite 端口 + extensions 装载 N≥8）', ready, notReadyWhy)

    if (ready) {
      const post = runDoctor()
      checkEq('就绪后 doctor 复检 verdict GREEN', post?.verdict ?? 'NO_JSON', 'GREEN')
      let token = ''
      try {
        token = fs.readFileSync(path.join(dataDir, 'runtime-token'), 'utf8').trim()
      } catch {}
      check('runtime-token 文件在（WS 凭据文件通道）', token.length > 0, path.join(dataDir, 'runtime-token'))

      if (token) {
        const rt = await wsRoundtrip(runtimePort, token)
        mainPathOk = rt.ok && isUpdateStatusSnapshot(rt.snapshot)
        check('WS auth 握手 + update.status RPC 往返', rt.ok, rt.reason)
        if (rt.ok) {
          check('reply payload 过 isUpdateStatusSnapshot（l0 守卫）', isUpdateStatusSnapshot(rt.snapshot), preview(rt.snapshot))
          if (isUpdateStatusSnapshot(rt.snapshot)) {
            const s = rt.snapshot
            check('currentVersion 非空字符串（当前版本在场）', typeof s.currentVersion === 'string' && s.currentVersion.length > 0, preview(s.currentVersion))
            check('phase ∈ UPDATE_PHASES（阶段字段）', UPDATE_PHASES.includes(s.phase), String(s.phase))
            check('latestRelease 结构合法（null = 离线如实；非 null 含 version）', s.latestRelease === null || (typeof s.latestRelease === 'object' && typeof s.latestRelease.version === 'string'), preview(s.latestRelease))
            check('preloadedVersion null|string（在场字段）', s.preloadedVersion === null || typeof s.preloadedVersion === 'string', preview(s.preloadedVersion))
            check('rateLimited 布尔（离线限流语义如实呈现）', typeof s.rateLimited === 'boolean', preview(s.rateLimited))
          }
        }
      }
    }
  }
} finally {
  await cleanup()
}

if (!mainPathOk && (instanceOutTail || instanceErrTail)) {
  console.error('[dev-instance stdout 尾部]')
  console.error(instanceOutTail.slice(-1500))
  console.error('[dev-instance stderr 尾部]')
  console.error(instanceErrTail.slice(-1500))
}

finish()
