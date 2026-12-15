/**
 * b37-lib.mjs — B3..B7 探针共用装配（b3..b7 与 b18-* 探针消费；禁动 t1/t2、b1、b2 与 _lib.mjs）。
 *
 * 两类真机形态：
 * - 引擎真机台架（real Worker + 真单文件 journal + mkdtemp 隔离）：Node 24 strip-only
 *   直接 import workflow2 引擎/存储 TS；dispatchStep 走探针编排的 fake 端口（真机形态
 *   的真 = worker 线程 / journal 落盘 / 状态机 / 文件锁全真，fake 只在宿主端口边界）。
 * - pi-rpc 真机（B7）：复用 _lib.mjs 的 spawnPi/mock LLM rig（只读消费，不改动它），
 *   另提供探针 mini 扩展生成器（gate/nav/reload 驱动命令，运行时写进 mkdtemp tmp）。
 *
 * 纪律：mkdtempSync 自建自清、绝不触碰 ~/.taiji；等待一律条件轮询（禁盲 sleep）。
 */
import { register } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
export const repo = resolve(here, '..', '..', '..')
export const PI_BIN = join(repo, 'apps', 'electron', 'resources', 'pi', 'pi-darwin-arm64')
const requireLib = createRequire(import.meta.url)

// ── TS resolve 钩子（data: URL 注入；仅补 extensionless 相对 import 的 .ts）────
const HOOK_SRC = `
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[a-z]+$/.test(specifier)) {
    const parentPath = context.parentURL ? fileURLToPath(context.parentURL) : undefined;
    if (parentPath !== undefined) {
      const candidate = fileURLToPath(new URL(specifier, context.parentURL)) + '.ts';
      if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
    }
  }
  return nextResolve(specifier, context);
}
`
export function registerTsHook() {
  register('data:text/javascript,' + encodeURIComponent(HOOK_SRC), import.meta.url)
}

// ── 断言记账（与 _lib.mjs 同款观测面：obs / finish / fact）──────────────────────
const results = []
export function obs(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'FAIL'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
export function finish(label) {
  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
  if (results.length === 0) return 1
  return failed.length > 0 ? 1 : 0
}
export function fact(id, detail) {
  process.stdout.write(`FACT ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

/** 条件轮询（禁盲等）：fn 返回非 undefined/非 false 值即返回；超时返回 undefined。 */
export async function waitFor(fn, timeoutMs = 30000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = fn()
    if (v !== undefined && v !== false) return v
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return undefined
}

// ── 引擎真机台架 ────────────────────────────────────────────────────────────────

/** mkdtemp 隔离 rig（env 数据根指向临时目录；绝不触碰 ~/.taiji）。 */
export function createEngineRig(label) {
  const tmp = mkdtempSync(join(tmpdir(), `wf2-${label}-`))
  const dataDir = join(tmp, 'data')
  const projectDir = join(tmp, 'project')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  const rootSessionId = 'wf2-probe-root-session'
  return { tmp, dataDir, projectDir, rootSessionId, cleanup: () => rmSync(tmp, { recursive: true, force: true }) }
}

export const WF2 = join(repo, 'packages', 'subagent-core', 'src', 'workflow2')

/** import workflow2 引擎族（调用方先 registerTsHook）。 */
export async function importEngine() {
  const { Workflow2Engine, Workflow2Error, isWorkflow2Error } = await import(join(WF2, 'engine', 'engine.ts'))
  const { generateWorkflowRunId, isWorkflowRunId } = await import(join(WF2, 'domain', 'ids.ts'))
  const { reduce, applyEvent } = await import(join(WF2, 'domain', 'reduce.ts'))
  const { JournalWriter, readJournalEvents } = await import(join(WF2, 'storage', 'journal-store.ts'))
  const { acquireLock, acquireLockSync } = await import(join(repo, 'packages', 'subagent-core', 'src', 'shared', 'file-lock.ts'))
  return { Workflow2Engine, Workflow2Error, isWorkflow2Error, generateWorkflowRunId, isWorkflowRunId, reduce, applyEvent, JournalWriter, readJournalEvents, acquireLock, acquireLockSync }
}

/**
 * fake 引擎端口（宿主边界 fake；派发行为按 opts.name 脚本化）。
 *
 * behaviors: { [name]: (call) => StepDispatchResult | Promise<StepDispatchResult> }
 *   call = { runId, stepIndex, opts, signal }
 *   未命中 name → 缺省 ok 结果。dispatchLog 记录每次真实派发（互斥断言用）。
 */
export function makeFakePorts({ behaviors = {}, modelAvailable = true } = {}) {
  const pendingRegisters = []
  const unregisters = []
  const settlements = []
  const dispatchLog = []
  const ports = {
    workspace: '/display-only-workspace',
    log() {},
    assertModelAvailable(model) {
      if (model !== undefined && modelAvailable === false) {
        const err = new Error(`model_not_available: ${model} not in catalog`)
        err.code = 'model_not_available'
        throw err
      }
    },
    registerPending(input) {
      pendingRegisters.push(input)
    },
    unregisterPending(id, reason) {
      unregisters.push({ id, reason })
    },
    deliverSettlement(input) {
      settlements.push(input)
    },
    async dispatchStep(call) {
      dispatchLog.push({ name: call.opts.name, stepIndex: call.stepIndex, prompt: call.opts.prompt, reuse: call.opts.reuse === true })
      const behavior = behaviors[call.opts.name]
      if (behavior === undefined) {
        return { ok: true, value: `ok:${call.opts.name}`, rawText: `ok:${call.opts.name}`, durationMs: 5 }
      }
      return behavior(call)
    },
  }
  return { ports, pendingRegisters, unregisters, settlements, dispatchLog }
}

/** 手控 deferred（Promise.all 时序编排用）。 */
export function deferred() {
  let resolveFn
  let rejectFn
  const promise = new Promise((res, rej) => {
    resolveFn = res
    rejectFn = rej
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

/** journal 绝对路径（rig + runId）。 */
export function journalPathOf(rig, runId) {
  return join(rig.dataDir, 'ext-sessions', rig.rootSessionId, 'workflow', 'runs', `${runId}.jsonl`)
}

export function runsDirOf(rig) {
  return join(rig.dataDir, 'ext-sessions', rig.rootSessionId, 'workflow', 'runs')
}

/** 严格读 journal 事件（文件不存在返回 undefined）。 */
export function readEvents(path) {
  if (!existsSync(path)) return undefined
  return readFileSync(path, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l))
}

/** 条件等待 journal 出现谓词命中的事件，返回命中事件。 */
export function waitForEvent(path, predicate, timeoutMs = 30000) {
  return waitFor(() => {
    const events = readEvents(path)
    if (events === undefined) return undefined
    return events.find(predicate)
  }, timeoutMs)
}

/** 条件等待 journal 折叠视图满足谓词（reduce 单源折叠）。 */
export function waitForView(path, reduce, predicate, timeoutMs = 30000) {
  return waitFor(() => {
    const events = readEvents(path)
    if (events === undefined) return undefined
    let view
    try {
      view = reduce(events)
    } catch {
      return undefined
    }
    return predicate(view) ? view : undefined
  }, timeoutMs)
}

/** 写一个最小 @pi-meta workflow 脚本（kind: workflow；parameters 可选）。 */
export function writeWorkflowScript(dir, name, body) {
  const path = join(dir, `${name}.js`)
  writeFileSync(path, `/* @pi-meta
name: ${name}
description: probe workflow ${name}
phases:
  - run
*/
${body}
`)
  return path
}

// ── B6 真 Node 子进程驱动 ────────────────────────────────────────────────────────

/** TS resolve 钩子文件内容（子进程与探针进程同一形态）。 */
export function tsHookFileSource() {
  return HOOK_SRC
}

/**
 * 子进程 resume 驱动脚本内容（写进 rig tmp；Node 24 strip-only + resolve 钩子）。
 * 行为：resumeRun(rootSid, runId[, model]) → 成功打印 RESUMED 并随 run 终局退出；
 * 失败打印 FAILED {code} 后 exit 1。--lock-only 形态：只获取文件锁并长驻
 * （SIGKILL 残锁场景制造者，被杀后锁目录残留）。
 */
export function childDriverSource() {
  return `#!/usr/bin/env node
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
const spec = JSON.parse(process.argv[2])
process.env.TAIJI_AGENT_DATA_DIR = spec.dataDir
register(pathToFileURL(spec.hookPath).href, import.meta.url)

const REPO = ${JSON.stringify(repo)}
if (spec.mode === 'lock-only') {
  const { acquireLock } = await import(REPO + '/packages/subagent-core/src/shared/file-lock.ts')
  await acquireLock(spec.lockPath)
  process.stdout.write('LOCKED\\n')
  setInterval(() => {}, 1000)
} else {
  // Ready gate: after the heavyweight engine import completes, report READY; the parent process creates the
  // gate file only when it sees double READY -- the two child processes then enter resumeRun nearly simultaneously, and the lock race window
  // overlaps deterministically (file existence polling = conditional waiting, not blind sleep).
  const { Workflow2Engine } = await import(REPO + '/packages/subagent-core/src/workflow2/engine/engine.ts')
  const { readJournalEvents } = await import(REPO + '/packages/subagent-core/src/workflow2/storage/journal-store.ts')
  // READY 门（stdin 事件驱动）：引擎 import 完成后上报 READY；父进程见双 READY 才
  // 向两子进程 stdin 写 'go'——pipe data 事件亚毫秒级同时唤醒双子进程，锁竞争窗口
  // 确定性覆盖临界区。（文件轮询门的 5ms 粒度 ≈ 临界区长度，竞争偶发名存实亡；
  // import 前放 READY 则被 import 耗时方差完全淹没。）
  if (spec.gate === 'stdin') {
    process.stdout.write('READY\\n')
    await new Promise((resolveGate) => {
      process.stdin.on('data', (chunk) => {
        if (String(chunk).includes('go')) resolveGate(undefined)
      })
    })
  }
  const ports = {
    workspace: '/display-only-workspace',
    log() {},
    assertModelAvailable() {},
    registerPending() {},
    unregisterPending() {},
    deliverSettlement() {},
    async dispatchStep(call) {
      return { ok: true, value: 'ok:' + call.opts.name, rawText: 'ok', durationMs: 3 }
    },
  }
  const engine = new Workflow2Engine(ports)
  try {
    await engine.resumeRun({
      rootSessionId: spec.rootSessionId,
      runId: spec.runId,
      ...(spec.model !== undefined ? { model: spec.model } : {}),
    })
    process.stdout.write('RESUMED\\n')
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      try {
        const events = readJournalEvents(spec.journalPath)
        if (events.some((e) => e.type === 'run.settled')) {
          process.stdout.write('SETTLED\\n')
          process.exit(0)
        }
      } catch { /* torn tail etc: keep polling */ }
      await new Promise((r) => setTimeout(r, 25))
    }
    process.stdout.write('SETTLE_TIMEOUT\\n')
    process.exit(0)
  } catch (err) {
    process.stdout.write('FAILED ' + JSON.stringify({ code: err && err.code, name: err && err.name, message: String(err && err.message).slice(0, 220) }) + '\\n')
    process.exit(1)
  }
}
`
}

/** spawn 真 Node 子进程执行驱动（返回 done promise + kill + outNow）。 */
export function spawnChild(driverPath, hookPath, spec) {
  const { spawn } = requireLib('node:child_process')
  const child = spawn(process.execPath, [driverPath, JSON.stringify({ ...spec, hookPath })], { stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  let stderr = ''
  child.stdout.on('data', (c) => {
    out += c.toString('utf8')
  })
  child.stderr.on('data', (c) => {
    stderr += c.toString('utf8')
  })
  child.stdin.on('error', () => {})
  const done = new Promise((res) => child.on('exit', (code) => res({ code, out, stderr })))
  return {
    child,
    done,
    outNow: () => out,
    stderrNow: () => stderr,
    /** stdin 事件驱动放行（亚毫秒同时唤醒；pipe 断开时静默）。 */
    release: () => { try { child.stdin.write('go\n') } catch { /* exited */ } },
    kill: () => { try { child.kill('SIGKILL') } catch { /* already dead */ } },
  }
}

// ── B7 pi-rpc rig（复用 _lib.mjs，只读消费）────────────────────────────────────

export { WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT } from './_lib.mjs'
export {
  createRigDirs,
  startRig,
  spawnPi as spawnPiBase,
  waitReady,
  rootSessionId,
  runsDirOf as piRunsDirOf,
  waitIdle,
  cleanup,
  readJournal as readPiJournal,
  sessionJsonlText,
} from './_lib.mjs'
