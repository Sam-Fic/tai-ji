/**
 * 探针用最小 OpenAI 兼容 mock LLM 服务（零依赖：node:http）。
 *
 * 为什么 T14 需要它：虚拟分区 LRU 的触发点 = `applySubagentEntries` / stream chunk 写入
 * （设计 E6「自动路径 = 流式帧与事件帧到达」）。历史记录（idle）经抽屉 `fetchAndInject`
 * 只走 `setMessages`，不触发 touch → 打开 N 个历史抽屉不会驱逐，无法验证上限。要产生
 * entry 帧必须有真实孙进程跑一轮：faux 扩展不装进 `--no-extensions` 的孙进程
 * （verify-taiji §1.1），孙进程可达的零 token 通道 = 本文件（provider 写进 models.json，
 * 孙进程按 PI_CODING_AGENT_DIR 读同一份）。
 *
 * 协议形状逐字对齐 verify-taiji `scripts/lib/mock-llm.mjs` 的 planFrames（SSE chunk +
 * finish_reason + [DONE]）：pi 的 openai-completions 客户端只认这套。
 *
 * 用法：
 *   const mock = await createMockLlm({ script: { 'mock-sub-a': [{ text: 'OK' }] } })
 *   mock.baseUrl // → 写进 models.json provider 的 baseUrl
 *   await mock.close()
 */
import http from 'node:http'

/**
 * 单步骤 → SSE 帧序列（对齐 verify-taiji planFrames 的 stop / toolUse 两态；探针只消费
 * text 步，工具调用分支保留以免协议缺口）。
 */
function planFrames (step, { id, model }) {
  const out = []
  const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
  const push = (delta, finish = null) => out.push(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  push({ role: 'assistant', content: '' })
  if (typeof step.text === 'string' && step.text.length > 0) push({ content: step.text })
  const toolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : []
  toolCalls.forEach((tc, i) => {
    push({ tool_calls: [{ index: i, id: tc.id ?? `call_mock_${Date.now().toString(36)}_${i}`, type: 'function', function: { name: String(tc.name ?? ''), arguments: '' } }] })
    push({ tool_calls: [{ index: i, function: { arguments: JSON.stringify(tc.args ?? {}) } }] })
  })
  const stopReason = step.stopReason ?? (toolCalls.length > 0 ? 'toolUse' : 'stop')
  push({}, stopReason === 'toolUse' ? 'tool_calls' : 'stop')
  out.push('data: [DONE]\n\n')
  return out
}

/** 坏 JSON 按空 body 处理（body 保持 {}，与原 try/catch 语义一致）。 */
function parseRequestBody (raw) {
  try { return raw ? JSON.parse(raw) : {} } catch { return {} }
}

function sendJson (res, status, error) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error }))
}

function resolveScriptQueue (script, name, model) {
  return Array.isArray(script) ? script : (script?.[model] ?? script?.[`${name}/${model}`])
}

function stepDelayMs (step) {
  return Number.isFinite(step.delayMs) && step.delayMs > 0 ? step.delayMs : 0
}

function sendStreamFrames (res, frames, delayMs) {
  if (delayMs > 0) {
    for (const frame of frames.slice(0, -2)) res.write(frame)
    setTimeout(() => {
      res.write(frames[frames.length - 2])
      res.write(frames[frames.length - 1])
      res.end()
    }, delayMs)
  } else {
    for (const frame of frames) res.write(frame)
    res.end()
  }
}

/** /chat/completions 请求处理：剧本查找 → 耗尽检查 → SSE 帧发送（错误文案/状态码逐字保留）。 */
function serveCompletion ({ res, raw, script, name, cursors, requests }) {
  const body = parseRequestBody(raw)
  const model = typeof body.model === 'string' ? body.model : ''
  const queue = resolveScriptQueue(script, name, model)
  if (!Array.isArray(queue)) {
    sendJson(res, 404, { type: 'mock_llm_no_script', message: `mock-llm: 模型 "${model}" 无剧本`, available: Array.isArray(script) ? '<array>' : Object.keys(script ?? {}) })
    return
  }
  const cursor = cursors.get(model) ?? 0
  if (cursor >= queue.length) {
    sendJson(res, 429, { type: 'mock_llm_script_exhausted', message: `mock-llm: 模型 "${model}" 剧本耗尽 ${cursor}/${queue.length}`, model })
    return
  }
  cursors.set(model, cursor + 1)
  const step = queue[cursor] ?? {}
  requests.push({ model, at: Date.now(), stepIndex: cursor, messageCount: Array.isArray(body.messages) ? body.messages.length : 0 })
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const frames = planFrames(step, { id: `chatcmpl-mock-${Date.now().toString(36)}-${cursor}`, model })
  // delayMs：把响应拖住一段时间（验收探针需要「孙进程仍在跑」的窗口去打开它的抽屉——
  // 抽屉未打开时 handleSubagentEntries 的懒建门会丢弃 entry 帧，见 useMessageEffects）。
  sendStreamFrames(res, frames, stepDelayMs(step))
}

/**
 * 起 mock 服务。script = model-keyed 对象（探针只需子代理演员一条队列）。
 * 返回 { port, baseUrl, requests, close }；requests 留档「孙进程真的打到 mock」的铁证。
 */
export async function createMockLlm ({ script = {}, name = 'perf-mock', port = 0 } = {}) {
  const cursors = new Map()
  const requests = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    const url = req.url ?? ''
    if (!url.includes('/chat/completions')) {
      sendJson(res, 404, { type: 'not_found', message: `mock-llm: 未知路径 ${url}` })
      return
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => { serveCompletion({ res, raw, script, name, cursors, requests }) })
    req.on('error', () => { /* 客户端提前断开：忽略 */ })
  })
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  const actualPort = server.address().port
  return {
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}/v1`,
    requests,
    cursors,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()) }),
  }
}
