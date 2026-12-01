/**
 * 攻击探针共用：真 pi 1.0.0（rpc 模式）+ mock LLM 驱动器。数据目录全部落在 mkdtempSync
 * 临时目录（PI_CODING_AGENT_DIR / --session-dir / TAIJI_AGENT_DATA_DIR），不触真实 ~/.pi 与
 * ~/.taiji；进程内探针，不需要 taiji dev 实例锁。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const repo = resolve(here, '..', '..', '..')
const PI_BIN = join(repo, 'apps', 'electron', 'resources', 'pi', 'pi-darwin-arm64')
const { createMockLlm } = await import(join(repo, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'mock-llm.mjs'))

/** ok=true → 系统安全（攻击未得手）；ok=false → VULN。纯事实行用 fact()。
 *  观测结果随记账（obsResults）供 finish() 汇总退出码——断言红必须翻红退出码，否则
 *  删守卫行的机器变异体以 exit 0 存活（prune 变异段判定 = 变异后 repro 非零退出）。 */
const obsResults = []
export function obs(id, ok, detail) {
  obsResults.push({ id, ok: !!ok })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'VULN'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
/** 收尾判定：输出汇总行并返回退出码（0 = 全部 obs 通过；1 = 存在 VULN）。 */
export function finish(label) {
  const failed = obsResults.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${obsResults.length - failed.length}/${obsResults.length}\n`)
  return failed.length > 0 ? 1 : 0
}
export function fact(id, detail) {
  process.stdout.write(`FACT ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const textOf = (e) => {
  const c = e?.message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
  return ''
}
export const activeChain = (entries, leafId) => {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const ids = []
  let cur = leafId
  while (cur !== null && cur !== undefined) {
    if (!byId.has(cur)) { ids.push(`<missing:${cur}>`); break }
    ids.push(cur)
    cur = byId.get(cur).parentId
  }
  return ids.reverse()
}
export const summarize = (entries, leafId) => entries.map((e) => `${e.id}:${e.type}${e.message ? `/${e.message.role}` : ''}${e.type === 'label' ? `(${e.label}→${e.targetId})` : ''}(parent=${e.parentId})`).join(' > ') + ` || leaf=${leafId}`

export async function createRig({ script, replies = 6, extPath } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'edit-resend-attack-'))
  const agentDir = join(tmp, 'agent')
  const sessionsDir = join(tmp, 'sessions')
  const projectDir = join(tmp, 'project')
  const taijiDataDir = join(tmp, 'taiji-agent-data')
  for (const d of [agentDir, sessionsDir, projectDir, taijiDataDir]) mkdirSync(d, { recursive: true })
  const mock = await createMockLlm({
    script: script ?? Array.from({ length: replies }, (_, i) => ({ text: `REPLY-${i + 1}`, stopReason: 'stop' })),
    name: 'edit-resend-attack',
  })
  writeFileSync(join(agentDir, 'models.json'), `${JSON.stringify({
    providers: { mockllm: { name: 'Mock', api: 'openai-completions', baseUrl: mock.baseUrl, apiKey: 'k',
      models: [{ id: 'mock-1', name: 'mock-1', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } },
  }, null, 2)}\n`)
  writeFileSync(join(agentDir, 'settings.json'), `${JSON.stringify({ defaultProvider: 'mockllm', defaultModel: 'mock-1', retry: { enabled: false } }, null, 2)}\n`)
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionsDir, TAIJI_AGENT_DATA_DIR: taijiDataDir }
  const extension = extPath ?? join(repo, 'extensions', 'taiji', 'host-internals', 'index.ts')

  function startPi(extraArgs = []) {
    const stderrLog = []
    const child = spawn(PI_BIN, ['--mode', 'rpc', '--no-extensions', '--approve', '--extension', extension, '--session-dir', sessionsDir, '--model', 'mockllm/mock-1', '--no-skills', '--no-prompt-templates', ...extraArgs], { cwd: projectDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const lines = []
    let buf = ''
    let nextId = 1
    const pending = new Map()
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { lines.push({ type: '<non-json>', line }); continue }
        lines.push(msg)
        if (msg.type === 'response' && pending.has(msg.id)) { const { resolve: r } = pending.get(msg.id); pending.delete(msg.id); r(msg) }
      }
    })
    child.stderr.on('data', (c) => stderrLog.push(c.toString('utf8')))
    child.stdin.on('error', () => { /* EPIPE after pi exit: observed via exited */ })
    child.on('error', () => { /* spawn failure surfaced via exited */ })
    const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })))
    return {
      child, lines, stderrLog, exited,
      mark: () => lines.length,
      call(type, payload = {}, timeoutMs = 30000) {
        const id = String(nextId++)
        return new Promise((resolveP, rejectP) => {
          const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`rpc timeout: ${type}`)) }, timeoutMs)
          pending.set(id, { resolve: (m) => { clearTimeout(timer); resolveP(m) } })
          child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`)
        })
      },
      async waitSettled(fromIndex, timeoutMs = 30000) {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (lines.slice(fromIndex).some((l) => l.type === 'agent_settled')) return true
          if (child.exitCode !== null) return false
          await sleep(25)
        }
        return false
      },
      kill() { try { child.kill('SIGTERM') } catch { /* exited */ } },
    }
  }
  async function start(extraArgs = []) {
    const pi = startPi(extraArgs)
    let ready = false
    for (let i = 0; i < 200 && !ready; i++) {
      try { const r = await pi.call('get_state', {}, 2000); ready = !!r.success } catch { /* not ready */ }
      if (!ready) await sleep(50)
      if (pi.child.exitCode !== null) break
    }
    if (!ready) { const err = new Error(`pi not ready (exit=${pi.child.exitCode}) stderr=${pi.stderrLog.join('').slice(0, 600)}`); pi.kill(); throw err }
    return pi
  }
  async function stop(pi) {
    if (!pi) return
    pi.kill()
    await Promise.race([pi.exited, sleep(5000)])
  }
  const sessionFiles = () => (existsSync(sessionsDir) ? readdirSync(sessionsDir, { recursive: true }).filter((f) => f.endsWith('.jsonl')).map((f) => join(sessionsDir, f)) : [])
  async function getEntries(pi) {
    const r = await pi.call('get_entries')
    if (!r.success) throw new Error(`get_entries failed: ${r.error}`)
    return r.data
  }
  async function dispose() {
    await mock.close().catch(() => {})
    rmSync(tmp, { recursive: true, force: true })
  }
  return { tmp, agentDir, sessionsDir, projectDir, taijiDataDir, mock, start, stop, sessionFiles, getEntries, dispose }
}
