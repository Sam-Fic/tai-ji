/**
 * OpenDesign 网关替身（B1 pinst-opendesign 的凭据注入取证面）。
 *
 * 本机 OpenAI chat-completions 兼容 HTTP 服务，顶替模板里的真实网关
 * （https://amr-link.open-design.ai/v1）：实例的 baseUrl 指向它，pi 进程的推理请求落在
 * 这里，请求头 authorization 与请求体 model 逐条留档。哨兵 key 不出本机。
 *
 * 回复 = 固定单 step（text + stop）的 SSE 帧序，与 verify-taiji lib/mock-llm.mjs 同形：
 * role 空帧 → content 帧 → finish(stop) 帧 → [DONE]。帧结构是 pi-ai openai-completions
 * 流式解析的消费面（缺 finish_reason 即「Stream ended without finish_reason」）。
 *
 * 不复用 mock-llm 的原因：它的 requests 留档不含请求头，而本 case 的判据正是
 * authorization 头（实例凭据注入的直接证据）。
 *
 * 零第三方依赖（仅 node:*）。close 必须真正断开 keep-alive 连接，否则 runner 进程不退出。
 */
import { createServer } from 'node:http'

/** 固定回复正文（scenario 经 session.history 核对回复经实例模型回流）。 */
export const GATEWAY_REPLY_TEXT = 'pinst-b1-opendesign-gateway-ok'

/** 单条 SSE 帧（OpenAI chat.completion.chunk 形态）。 */
const frame = (payload) => `data: ${JSON.stringify(payload)}\n\n`

/** 回复帧序。 */
function replyFrames(model) {
  const base = {
    id: `chatcmpl-pinst-${Date.now().toString(36)}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
  }
  const choice = (delta, finishReason = null) =>
    frame({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })
  return [choice({ role: 'assistant', content: '' }), choice({ content: GATEWAY_REPLY_TEXT }), choice({}, 'stop')]
}

/**
 * 起网关替身（端口由 OS 分配）。
 * @returns {Promise<{baseUrl:string, requests:Array<{at:number,model:string,authorization:string|null,messageCount:number}>, close:()=>Promise<void>}>}
 */
export async function startOpendesignGateway() {
  /** 每次推理请求的留档：model = 请求体 model（pi-ai 发裸模型 id）；authorization = 原始请求头。 */
  const requests = []
  const sockets = new Set()

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('error', () => {
      /* 客户端提前断开：不崩 */
    })
    req.on('end', () => {
      res.on('error', () => {
        /* keep-alive 关闭竞态下的 EPIPE 属正常 */
      })
      if (!url.includes('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'not_found', message: `opendesign-gateway: 未知路径 ${url}` } }))
        return
      }
      let body = {}
      try {
        body = raw ? JSON.parse(raw) : {}
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'invalid_json', message: 'opendesign-gateway: 请求体不是 JSON' } }))
        return
      }
      const model = typeof body.model === 'string' ? body.model : ''
      requests.push({
        at: Date.now(),
        model,
        authorization: req.headers.authorization ?? null,
        messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
      })
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const item of replyFrames(model)) res.write(item)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  // 启动期错误（端口占用等）reject 给调用方；listen 成功后摘掉，否则后续运行时错误
  // 会 reject 一个没人 await 的 promise。
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })
  const address = server.address()

  return {
    /** models baseUrl 形态（pi-ai 再拼 /chat/completions）。 */
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    /** 真正关掉 server 与所有 keep-alive 连接。 */
    close: async () => {
      for (const sock of sockets) {
        try {
          sock.destroy()
        } catch {
          /* 已断开 */
        }
      }
      sockets.clear()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
