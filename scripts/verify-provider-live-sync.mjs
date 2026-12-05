/**
 * provider-live-sync 真机验收（e2e 资产 E2E-MODELS-02，L2.5 faux 层）。
 *
 * 触发范围（docs/testing/e2e-map.json）：`extensions/universal/provider-live-sync/**` +
 * 模型切换链（session-model-control / model-message-handler / composer 提示链）+
 * `packages/runtime/src/services/provider-config-helper.ts`（写侧）+ pi 版本 bump。
 * 运行：`node scripts/verify-provider-live-sync.mjs`（仓库根为 cwd，约 20s，零外网零 token）。
 *
 * 覆盖的语义（= 本扩展存在的理由）：
 * 运行中 pi 进程「新增 provider/模型/凭据」后能否直接切换、删除后是否同步生效且不塌陷。
 *
 * 手法：真实 pi CLI（`pi -ne --mode rpc`）+ 真实 provider-live-sync 扩展 + 隔离的
 * PI_CODING_AGENT_DIR（临时目录，不碰真实数据目录）。通过 stdin JSONL 发 RPC。
 *
 * 定序契约（本脚本的核心，与旧版最重要的差异）：
 * 刷新由**内部命令**触发并按**回执**定序，**不用 sleep 排时序**。pi 的 `prompt` RPC 响应由
 * `preflightResult` 在扩展命令 handler **返回之后**才发出，所以「`prompt` 收到成功响应」
 * 命令 handler 已返回（handler 内部失败被扩展 try/catch 收容仅落日志、不改回执），
 * 重试 `set_model` 即事后校验——这条正是 runtime 自愈链依赖的语义，也是本脚本要锁死的东西。
 *
 * 场景：
 *   1. 启动 pi（agent dir 里既无 models.json、也无该 provider 痕迹）→ 记基线：
 *      `set_model livetest/lt-1` 必失败（`Model not found`）——证明快照确实冻结；
 *   2. 运行中写盘 models.json + auth.json（新增 custom provider `livetest` + 模型 `lt-1` + apiKey）；
 *   3. 发刷新命令（`/__taiji_refresh_models__`）→ 收到 `prompt` 回执 → 立即 `set_model`
 *      → 断言成功且 `get_state.model.id === 'lt-1'`（这条同时验证「命令 handler await 刷新」
 *      与「运行时刷新把新模型放进 available」两个前提）；
 *   4. 生成中刷新：起一个长回复，流式期间发刷新命令 → 断言该轮正常收尾且内容完整
 *      （方案能否不重启的关键证据）；
 *   5. 反向：删除该 provider → 刷新 → 其模型不可切，且其它模型不受影响（无塌陷）。
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// 仓库根：优先 cwd（e2e-map 的 run 约定「仓库根为 cwd」），否则从脚本位置上溯（scripts/ 的父目录）
const ROOT = existsSync(join(process.cwd(), 'node_modules/.bin/pi'))
  ? process.cwd()
  : resolve(import.meta.dirname, '..')
const PI_BIN = join(ROOT, 'node_modules/.bin/pi')
const EXT = join(ROOT, 'extensions/universal/provider-live-sync')
const CUSTOM_PROVIDER = 'livetest'
const CUSTOM_MODEL = 'lt-1'
/** 流式轮的 mock 输出全文（用于断言「刷新没截断内容」）。 */
const STREAM_TEXT = 'stream-check-0123456789'
/**
 * 刷新命令名从**单源常量文件**读取（不用写字面量）：本脚本正是要验证「runtime 发的名字」与
 * 「扩展注册的名字」一致，写死字面量会把漂移从测试里抹掉。
 *
 * 为什么不用 `import('@zhushanwen/extension-protocol')`：该包 `main` 指向 TS 源码且内部
 * 用无扩展名相对导入，裸 node 的 ESM 解析器读不了（pi 侧走 jiti 可以）。这里直接解析常量
 * 定义文件——读不到就红，正好把「常量被删/改名」也当成失败信号。
 */
const REFRESH_CONST_SOURCE = join(
  ROOT, 'packages/extension-protocol/src/extensions/model-refresh.ts',
)
const REFRESH_MODELS_COMMAND = (() => {
  const src = readFileSync(REFRESH_CONST_SOURCE, 'utf-8')
  const matched = /export const REFRESH_MODELS_COMMAND\s*=\s*'([^']+)'/u.exec(src)
  if (!matched) throw new Error(`REFRESH_MODELS_COMMAND not found in ${REFRESH_CONST_SOURCE}`)
  return matched[1]
})()

/**
 * 本地 mock LLM（OpenAI chat-completions 流式最简形态）：只为让 pi 真正跑一个 turn——
 * pi 的 session 文件**延迟写入**（首条 assistant 消息前不存在），而 `model_change` entry
 * 需要一个已落盘的会话文件才能被观察到。全程无外网。
 */
const mockServer = createServer((req, res) => {
  req.on('data', () => {})
  req.on('end', () => {
    if (!req.url?.includes('/chat/completions')) { res.writeHead(404).end('{}'); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'mock-1', object: 'chat.completion.chunk', created: 0, model: 'lt-1', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    res.write(chunk({ role: 'assistant', content: '' }))
    const finish = () => {
      res.write(chunk({}, 'stop'))
      res.write('data: [DONE]\n\n')
      res.end()
    }
    // 长流式轮（生成中刷新用例）：逐块吐字，制造真实流式窗口。
    // 只对「非首个 turn」生效——第一个 turn（写 model_change 那个）保持瞬时返回，
    // 否则脚本耗时会翻倍且没有额外覆盖。
    if (longStreamArmed) {
      longStreamArmed = false
      const pieces = STREAM_TEXT.match(/.{1,4}/g) ?? []
      let i = 0
      const tick = () => {
        if (i >= pieces.length) { finish(); return }
        res.write(chunk({ content: pieces[i++] }))
        setTimeout(tick, 90)
      }
      setTimeout(tick, 120)
      return
    }
    res.write(chunk({ content: 'ok' }))
    finish()
  })
})
let longStreamArmed = false
await new Promise((r) => mockServer.listen(0, '127.0.0.1', r))
const mockPort = mockServer.address().port

const agentDir = mkdtempSync(join(tmpdir(), 'pi-live-e2e-'))
const sessionDir = mkdtempSync(join(tmpdir(), 'pi-live-e2e-sessions-'))
const modelsPath = join(agentDir, 'models.json')
const log = (...a) => console.log('[e2e]', ...a)

const customModelsJson = JSON.stringify({
  providers: {
    [CUSTOM_PROVIDER]: {
      name: 'Live Test Provider',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      models: [{ id: CUSTOM_MODEL, name: 'LT One' }],
    },
  },
}, null, 2)

// 起步凭据：给内置 catalog provider 一个假 key（离线，仅用于让 pi 有 base 可用模型）。
// 真实 taiji 场景里这等价于「用户此前已配置过一家 provider」。
writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
  deepseek: { type: 'api_key', key: 'sk-fake-base' },
}, null, 2))

const child = spawn(PI_BIN, [
  '-ne', '--mode', 'rpc',
  '--session-dir', sessionDir,
  '--approve',
  '--extension', EXT,
], {
  cwd: ROOT,
  env: {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    // debug 级日志只落文件（不写 stderr / 不进 appendEntry）：本脚本要断言「按需刷新通道
    // 被执行」，故显式开启扩展文件日志（taiji 托管环境 runtime 本就恒注入此变量）。
    TAIJI_AGENT_EXT_LOG: '1',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})

let stderrBuf = ''
child.stderr.on('data', (d) => { stderrBuf += String(d) })
/** 流式用例的事件收集器（null = 不收集）。 */
let streamCollector = null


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
    } else if (streamCollector) {
      // 非响应帧 = pi 事件流（message_start / message_update / agent_settled …）。
      // 只有流式用例注册收集器，其余场景零开销丢弃。
      streamCollector(msg)
    }
  }
})

function rpcRaw(command, timeoutMs = 20000) {
  const id = `c${++seq}`
  return new Promise((resolveP, rejectP) => {
    const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`timeout: ${command.type}`)) }, timeoutMs)
    pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg) })
    // wire 形态 = {id, type, ...params}（与 runtime rpc-client 的 sendCommand 同款：`{id, type, ...params}`）
    child.stdin.write(JSON.stringify({ id, ...command }) + '\n')
  })
}

const rpc = (type, params = {}, timeoutMs = 20000) => rpcRaw({ type, ...params }, timeoutMs)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 条件等待（轮询间隔 50ms，用于「等某事件到达」这类否定性信号——没有事件可订阅时必须轮询，
 * 属 ADR-0190 白名单内的测试基建断言超时，不是产品侧判死）。满足即返回，不满足超时抛错。
 */
async function waitFor(predicate, timeoutMs, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(50)
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`)
}
const results = []

/**
 * 触发一次模型快照刷新，并按**回执**确认其已完成（零 sleep、零轮询）。
 *
 * 为什么 await 的是 prompt 响应而不是「等一会儿再看」：pi 的 `case "prompt"` 把响应放在
 * `preflightResult` 回调里，而 `prompt()` 内部先 `await this._tryExecuteExtensionCommand(text)`
 * ——回调在扩展命令 handler 返回后才被调用。所以这条响应 = handler 已返回（内部失败被
 * 收容仅落日志、不改回执），重试 `set_model` 即事后校验。
 */
async function refreshSnapshot(timeoutMs = 30000) {
  const res = await rpc('prompt', { message: `/${REFRESH_MODELS_COMMAND}` }, timeoutMs)
  if (res.success === false) throw new Error(`refresh command failed: ${res.error}`)
  return res
}

/**
 * 断言「流式期间刷新不打断当前轮」（设计 1.5 节前置证据）。
 *
 * mock LLM 逐块吐字（有真实流式窗口），在流式进行中发刷新命令，然后断言：
 *  - 该轮最终到达 `agent_settled`（未被打断 / 未卡死）；
 *  - 收集到的文本等于 mock 计划输出的全文（无截断）。
 */
async function verifyRefreshDuringStream() {
  longStreamArmed = true
  const events = []
  streamCollector = (ev) => events.push(ev)

  const done = rpc('prompt', { message: 'stream once' }, 60000)
  // 等到真的开始流式（有 text_delta 到达）再刷新——用事件条件而非固定时长
  await waitFor(() => events.some((e) => e.type === 'message_update' || e.type === 'message_start'), 8000)
  await refreshSnapshot()
  await done
  await waitFor(() => events.some((e) => e.type === 'agent_settled'), 30000)
  streamCollector = null

  // pi 的 RPC 事件形态（dist/modes/json-event.js 的 toJsonEvent）：message_update 帧承载
  // `assistantMessageEvent`，文本增量在它的 `delta` 字段（assistantMessageEvent.type = 'text_delta'）。
  const streamed = events
    .filter((e) => e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta')
    .map((e) => e.assistantMessageEvent.delta ?? '')
    .join('')
  check('生成中刷新：该轮正常收尾（agent_settled 到达）', events.some((e) => e.type === 'agent_settled'), `events=${events.length}`)
  check('生成中刷新：回复内容完整（无截断）', streamed === STREAM_TEXT, `got=${JSON.stringify(streamed.slice(0, 80))}`)
}

/** 在扩展文件日志目录里查一行（debug 级只落文件，不写 stderr/appendEntry）。 */
function findInExtLogs(needle) {
  const dir = join(agentDir, 'logs')
  if (!existsSync(dir)) return false
  for (const f of readdirSync(dir)) {
    try {
      if (readFileSync(join(dir, f), 'utf-8').includes(needle)) return true
    } catch { /* 读不到就当没有（文件可能正在轮转） */ }
  }
  return false
}

function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ` :: ${detail}` : ''}`)
}

try {
  // 就绪：等 stderr 出现扩展加载 / 或直接发 get_state 探活
  let ready = false
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    try {
      const r = await rpc('get_state', {}, 3000)
      if (r && r.success !== false) { ready = true; break }
    } catch { /* 未就绪 */ }
  }
  check('pi 进程就绪（get_state 可响应）', ready, ready ? '' : stderrBuf.slice(-300))
  if (!ready) throw new Error('pi not ready')

  check('前置：agent dir 无 models.json（catalog-only 形态）', !existsSync(modelsPath), agentDir)

  // ① 基线：新 provider 的模型此时不可切（快照冻结的证据）
  const before = await rpc('set_model', { provider: CUSTOM_PROVIDER, modelId: CUSTOM_MODEL })
  const beforeFailed = before.success === false && String(before.error ?? '').includes('Model not found')
  check('基线：运行中新增前 set_model 失败（Model not found）', beforeFailed, String(before.error ?? JSON.stringify(before)).slice(0, 120))


  // ② 运行中写盘新增 provider/模型定义 + 凭据（taiji 的真实双写：models.json 定义 + auth.json 凭据）
  writeFileSync(modelsPath, customModelsJson)
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    deepseek: { type: 'api_key', key: 'sk-fake-base' },
    [CUSTOM_PROVIDER]: { type: 'api_key', key: 'sk-fake-live-test' },
  }, null, 2))
  log('已写入 models.json（provider livetest + 模型 lt-1）与 auth.json（api_key）')

  // ③ 按需刷新（回执定序，零 sleep）：prompt 响应发出 ⇔ 扩展命令 handler 已返回
  //    ⇔ refresh() 已完成（ModelRuntime.refresh 内部 await 到 availability 落定）。
  await refreshSnapshot()

  // ④ 再切：应成功且 pi 侧真生效
  const after = await rpc('set_model', { provider: CUSTOM_PROVIDER, modelId: CUSTOM_MODEL })
  check('修复后：运行中新增 provider 的模型可直接切换', after.success !== false, String(after.error ?? '').slice(0, 160))
  const state = await rpc('get_state')
  const effective = state?.data?.model ?? state?.model
  check('pi 侧真生效（get_state.model.id = lt-1）', effective?.id === CUSTOM_MODEL, JSON.stringify(effective))

  // ④a 真实 turn（mock LLM，无外网）：让 pi 落盘会话文件并追加 model_change
  const promptRes = await rpc('prompt', { message: 'hi' }, 30000)
  log('prompt 结果:', promptRes.success !== false ? 'ok' : String(promptRes.error ?? '').slice(0, 120))
  await sleep(1200)

  // ④b 持久层证据：model_change 落 pi session JSONL（successCriteria #3 的「落 JSONL」半边）
  const sessionFiles = readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'))
  const jsonlText = sessionFiles.map((f) => readFileSync(join(sessionDir, f), 'utf-8')).join('\n')
  const hasModelChange = jsonlText.includes('"model_change"')
  check('pi 侧落 model_change entry 到 session JSONL', hasModelChange, `files=${sessionFiles.length}`)

  // ④c 生成中刷新（方案前置证据）：刷新不得打断正在进行的流式轮次
  await verifyRefreshDuringStream()

  // ⑤ 反向：运行中删除该 provider 定义 → 其模型退出可用集合，同时其它模型不受影响（无塌陷）
  const preDelete = await rpc('get_available_models')
  const otherModel = (preDelete?.data?.models ?? []).find((m) => m.provider !== CUSTOM_PROVIDER)
  // 先切到 base 模型（删掉自定义 provider 后不能停在已消失的模型上）
  if (otherModel) await rpc('set_model', { provider: otherModel.provider, modelId: otherModel.id })
  writeFileSync(modelsPath, JSON.stringify({ providers: {} }, null, 2))
  log('已清空 models.json 的 providers（等价运行中删除该 provider）')
  await refreshSnapshot()
  const gone = await rpc('set_model', { provider: CUSTOM_PROVIDER, modelId: CUSTOM_MODEL })
  check('运行中删除 provider 后其模型不可切（删除生效）', gone.success === false, String(gone.error ?? '').slice(0, 100))
  if (otherModel) {
    const again = await rpc('set_model', { provider: otherModel.provider, modelId: otherModel.id })
    check('删 provider 后其它模型仍可切（无塌陷）', again.success !== false, `${otherModel.provider}/${otherModel.id}`)
  } else {
    check('删 provider 后其它模型仍可切（无塌陷）', false, '无其它可用模型（前置凭据未生效）')
  }

  // 扩展日志证据（刷新通道确实跑了命令而非只靠 session_start）。
  // debug 级只落文件日志（TAIJI_AGENT_EXT_LOG=1），所以查 <agentDir>/logs/ 而不是 stderr。
  const sawHostRefresh = findInExtLogs('host-triggered refresh')
  check('扩展日志：按需刷新通道被执行（host-triggered refresh）', sawHostRefresh, sawHostRefresh ? '' : 'no log line')
} catch (e) {
  check('执行未抛异常', false, e instanceof Error ? e.message : String(e))
} finally {
  child.kill('SIGTERM')
  mockServer.close()
  await sleep(300)
  rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  const failed = results.filter((r) => !r.ok)
  log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) { log('失败项：', JSON.stringify(failed, null, 1)); process.exitCode = 1 }
}
