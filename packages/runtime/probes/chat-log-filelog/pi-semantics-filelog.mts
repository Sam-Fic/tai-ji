/**
 * F-R4：faux 驱动的真实 pi 进程语义探针。
 * 命令：cd packages/runtime && node --import tsx probes/chat-log-filelog/pi-semantics-filelog.mts
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const runtimeDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const repoDir = resolve(runtimeDir, '..', '..')
const root = mkdtempSync(join(tmpdir(), 'chatlog-f-r4-'))
const agentDir = join(root, 'agent')
const sessionDir = join(root, 'sessions')
const workspace = join(root, 'workspace')
const markerFile = join(root, 'markers.jsonl')
const scriptFile = join(root, 'faux-responses.json')
const probeExtension = join(root, 'semantics-probe.ts')
for (const dir of [agentDir, sessionDir, workspace]) mkdirSync(dir, { recursive: true })

writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
  defaultProvider: 'faux',
  defaultModel: 'faux-1',
  enabledModels: ['faux/faux-1'],
  retry: { enabled: false },
}))
writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
  providers: {
    faux: {
      name: 'faux',
      api: 'faux',
      apiKey: 'not-needed',
      models: [{
        id: 'faux-1',
        name: 'Faux 1',
        reasoning: false,
        input: ['text'],
        contextWindow: 128000,
        maxTokens: 16384,
      }],
    },
  },
}))
writeFileSync(scriptFile, JSON.stringify([{ text: 'PI_SEMANTICS_FAUX_OK', stopReason: 'stop' }]))
writeFileSync(probeExtension, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
export default function(pi) {
  const marker = process.env.TAIJI_PI_SEMANTICS_MARKER
  const fixtureDir = process.env.TAIJI_PI_SEMANTICS_FIXTURE_DIR
  const write = (value) => appendFileSync(marker, JSON.stringify(value) + '\\n')
  const diskRows = (ctx) => {
    const file = ctx.sessionManager.getSessionFile()
    if (!file || !existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\\n').filter(Boolean)
  }
  const diskEntries = (ctx) => diskRows(ctx).map((line) => JSON.parse(line)).filter((entry) => entry.type !== 'session')
  pi.on('message_start', (event, ctx) => {
    write({ kind: 'message_start', role: event.message?.role })
  })
  pi.on('message_end', (event, ctx) => {
    const rows = diskEntries(ctx)
    const message = event.message
    const diskHasMessage = rows.some((entry) => entry.type === 'message'
      && entry.message?.role === message?.role
      && entry.message?.timestamp === message?.timestamp)
    write({
      kind: 'message_end',
      role: message?.role,
      hasEntryId: 'entryId' in event || 'id' in event || 'entryId' in message || 'id' in message,
      diskHasMessage,
    })
    if (fixtureDir && message?.role === 'assistant') {
      writeFileSync(fixtureDir + '/message-end.json', JSON.stringify(event, null, 2) + '\\n')
    }
  })
  pi.on('agent_end', (_event, ctx) => {
    pi.appendEntry('probe:entry', { ok: true })
    const entries = ctx.sessionManager.getEntries()
    const rows = diskEntries(ctx)
    if (fixtureDir) {
      const assistant = entries.find((entry) => entry.type === 'message' && entry.message?.role === 'assistant')
      const raw = diskRows(ctx).find((line) => {
        const entry = JSON.parse(line)
        return entry.type === 'message' && entry.message?.role === 'assistant' && entry.message?.timestamp === assistant?.message?.timestamp
      })
      if (raw) writeFileSync(fixtureDir + '/session-line.json', raw + '\\n')
    }
    write({
      kind: 'agent_end',
      entryRoles: entries.filter((entry) => entry.type === 'message').map((entry) => entry.message.role),
      diskRoles: rows.filter((entry) => entry.type === 'message').map((entry) => entry.message.role),
      entryIds: entries.map((entry) => entry.id),
      diskIds: rows.map((entry) => entry.id),
    })
  })
}
`)

const cli = join(repoDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js')
const fauxExtension = join(repoDir, 'e2e', 'fixtures', 'faux-provider-ext', 'index.ts')
const fixtureDir = process.env.TAIJI_PI_SEMANTICS_FIXTURE_DIR
if (fixtureDir !== undefined) mkdirSync(fixtureDir, { recursive: true })
const child = spawn(process.execPath, [
  cli,
  '--mode', 'rpc',
  '--session-dir', sessionDir,
  '--model', 'faux/faux-1',
  '--no-extensions',
  '--extension', fauxExtension,
  '--extension', probeExtension,
  '--no-tools',
  '--no-skills',
  '--no-prompt-templates',
  '--no-context-files',
  '--no-themes',
  '--offline',
], {
  cwd: workspace,
  env: {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    TAIJI_FAUX_SCRIPT: scriptFile,
    TAIJI_FAUX_TPS: '1000',
    TAIJI_PI_SEMANTICS_MARKER: markerFile,
    ...(fixtureDir !== undefined ? { TAIJI_PI_SEMANTICS_FIXTURE_DIR: fixtureDir } : {}),
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})

let stdout = ''
let stderr = ''
const events: Array<Record<string, unknown>> = []
const finished = new Promise<void>((resolvePromise, reject) => {
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
    for (const line of stdout.split('\n').slice(0, -1)) {
      try {
        events.push(JSON.parse(line) as Record<string, unknown>)
      } catch {
        /* 非 JSON 启动行不作为语义证据 */
      }
    }
    stdout = stdout.split('\n').at(-1) ?? ''
    if (events.some((event) => event['type'] === 'agent_end')) resolvePromise()
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  child.on('error', reject)
  child.on('close', (code) => {
    if (!events.some((event) => event['type'] === 'agent_end')) {
      reject(new Error(`pi exited before agent_end: code=${code} stderr=${stderr}`))
    }
  })
})
child.stdin.write(`${JSON.stringify({ id: 'semantics-prompt', type: 'prompt', message: 'PI_SEMANTICS_PROMPT' })}\n`)

try {
  await finished
  const markers = readFileSync(markerFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
  const starts = markers.filter((marker) => marker['kind'] === 'message_start').map((marker) => marker['role'])
  const ends = markers.filter((marker) => marker['kind'] === 'message_end')
  const final = markers.find((marker) => marker['kind'] === 'agent_end')
  assert.ok(final !== undefined, 'agent_end marker missing')
  assert.ok(starts.includes('user') && starts.includes('assistant'), 'message event order lacks prompt roles')
  assert.deepEqual(final!['diskRoles'], starts, 'event order equals file append order')
  assert.ok(ends.length >= 2, 'message_end markers missing')
  assert.ok(ends.every((marker) => marker['hasEntryId'] === false), 'message_end must not carry entry id')
  assert.ok(ends.every((marker) => marker['diskHasMessage'] === false), 'message_end must precede file append')
  assert.deepEqual(final!['entryIds'], final!['diskIds'], 'agent_end observes synchronous file append')
  const entryAppended = events.filter((event) => event['type'] === 'entry_appended')
  assert.ok(entryAppended.length > 0, 'pi entry_appended must be observed at least once')
  assert.ok(entryAppended.every((event) => {
    const entry = event['entry']
    return typeof entry === 'object' && entry !== null
      && ['custom', 'custom_message', 'context_edit'].includes((entry as Record<string, unknown>)['type'] as string)
  }), 'pi entry_appended emits only non-message entry classes')
  assert.ok(entryAppended.every((event) => (event['entry'] as Record<string, unknown>)['type'] !== 'message'), 'ordinary messages must not emit entry_appended')

  const rpcMode = readFileSync(join(repoDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'modes', 'rpc', 'rpc-mode.js'), 'utf8')
  const extensionTypes = readFileSync(join(repoDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'core', 'extensions', 'types.d.ts'), 'utf8')
  assert.ok(!/case\s+["']navigate/.test(rpcMode), 'RPC commands must not expose tree navigation')
  assert.ok(rpcMode.includes('navigateTree: async'), 'RPC extension command context exposes tree navigation')
  assert.ok(extensionTypes.includes('navigateTree'), 'tree navigation belongs to extension context')
  assert.ok(events.some((event) => event['type'] === 'message_end'
    && JSON.stringify(event).includes('PI_SEMANTICS_FAUX_OK')), 'faux assistant response missing')
  const observedEntryTypes = entryAppended.map((event) => (event['entry'] as Record<string, unknown>)['type'])
  console.log(`PI_SEMANTICS_OK process=pi entry_appended=${observedEntryTypes.join(',')} navigation=extension-context`)
} finally {
  child.stdin.end()
  child.kill('SIGTERM')
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
