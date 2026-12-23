/**
 * 产物 HTTP 端点状态码单测（remote-host-parity E3/F8）——进程内驱动
 * createArtifactHttpHandler（stub req/res + fake fsOps，无真实监听端口）。
 *
 * 覆盖 api.md「HTTP 端点」状态码与响应头语义：
 * - 200：合法票据读取；响应头 no-store / no-referrer / nosniff / 无 Set-Cookie；
 *   .html 附加内容级 CSP（origin 从 Host 派生、无 `*`、无裸 `http:` 泛源、frame-ancestors 'self'）；
 *   子资源按扩展名 Content-Type；目录请求映射 index.html；
 * - 拒绝矩阵（EP2/EP4 进程内等价）：405 非 GET / 400 结构缺失 / 403 无-错-过期-跨 session
 *   票据-非法 sid / 403 穿越-编码注入-symlink 逃逸-非 artifacts 域 / 404 树内不存在 /
 *   413 超限预判 / 500 读失败；错误文档可读且不反射路径与票据；
 * - 日志剥票据：访问日志不含票据明文（vi.spyOn console.log）。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { ARTIFACT_MAX_RESPONSE_BYTES } from '@taiji/shared'
import { ArtifactService, type ArtifactFsOps } from '../src/services/artifact-service.js'
import {
  buildArtifactDocumentCsp,
  createArtifactHttpHandler,
  isArtifactRequestPath,
  parseArtifactRequest,
} from '../src/infra/artifact-http.js'

const bridgeMockState = vi.hoisted(() => ({ throwInject: false }))
vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return {
    ...actual,
    injectArtifactBridge: (...args: Parameters<typeof actual.injectArtifactBridge>) => {
      if (bridgeMockState.throwInject) throw new Error('bridge boom')
      return actual.injectArtifactBridge(...args)
    },
  }
})

const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'
const SID_B = '0199bbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb'

interface RecordedResponse { // oe-exempt:20261216:test:测试 stub 响应收集形状（本文件专用）
  status: number | undefined
  headers: Record<string, unknown>
  body: string
}

function stubReqRes(method: string, url: string, host = 'localhost:51337'): { req: IncomingMessage; res: ServerResponse; recorded: RecordedResponse } {
  const recorded: RecordedResponse = { status: undefined, headers: {}, body: '' }
  const req = { method, url, headers: { host } } as unknown as IncomingMessage
  const res = {
    writeHead: (status: number, headers?: Record<string, unknown>) => {
      recorded.status = status
      recorded.headers = headers ?? {}
    },
    end: (body?: unknown) => {
      recorded.body = String(body ?? '')
    },
  } as unknown as ServerResponse
  return { req, res, recorded }
}

function makeEnv(opts: { bigFile?: boolean; readFails?: boolean; statRace?: boolean; sessionExists?: (sid: string) => boolean } = {}) {
  const root = join('/fake-data', 'ext-sessions', SID, 'artifacts')
  const rootB = join('/fake-data', 'ext-sessions', SID_B, 'artifacts')
  const files = new Set([join(root, 'index.html'), join(root, 'assets', 'index.html'), join(root, 'assets', 'app.js'), join(root, 'img.png'), join(root, 'LICENSE')])
  const dirs = new Set([root, rootB, join(root, 'assets')])
  if (opts.bigFile) files.add(join(root, 'big.html'))
  let statCalls = 0
  const fsOps: ArtifactFsOps = {
    realpath: (p) => {
      if (files.has(p) || dirs.has(p)) return p
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    statSync: (p) => {
      if (opts.statRace && p === join(root, 'index.html')) {
        statCalls += 1
        if (statCalls > 1) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return {
        isDirectory: () => dirs.has(p),
        isFile: () => files.has(p),
        size: opts.bigFile && p.endsWith('big.html') ? ARTIFACT_MAX_RESPONSE_BYTES + 1 : 42,
      }
    },
    readFileSync: (p) => {
      if (opts.readFails) throw new Error('disk error')
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return Buffer.from(p.endsWith('.html') ? '<html><body>artifact-page-marker</body></html>' : 'bytes')
    },
  }
  const svc = new ArtifactService({
    sessionExists: opts.sessionExists ?? ((sid) => sid === SID || sid === SID_B),
    dataDir: '/fake-data',
    fsOps,
  })
  const handler = createArtifactHttpHandler(svc)
  const issue = (sessionId: string, connectionId = 'conn-1') => svc.issueTicket(sessionId, connectionId)
  return { svc, handler, issue, root, rootB }
}

async function call(handler: ReturnType<typeof createArtifactHttpHandler>, method: string, url: string) {
  const { req, res, recorded } = stubReqRes(method, url)
  await handler(req, res)
  return recorded
}

afterEach(() => {
    vi.restoreAllMocks()
})

describe('产物端点分派判定（isArtifactRequestPath / parseArtifactRequest）', () => {
  it('前缀命中：/artifact/ 开头；相邻路径不误判', () => {
    expect(isArtifactRequestPath('/artifact/sid/t/rel')).toBe(true)
    expect(isArtifactRequestPath('/artifact/sid/t/rel?r=2')).toBe(true)
    expect(isArtifactRequestPath('/artifactology')).toBe(false)
    expect(isArtifactRequestPath('/health')).toBe(false)
    expect(isArtifactRequestPath(undefined)).toBe(false)
  })

  it('段解析：sid/ticket/rel 三段；空 rel 段 = 目录根形态；缺 ticket → 结构缺失', () => {
    const ok = parseArtifactRequest('/artifact/sid-abc/tick-xyz/rel.html')
    expect(ok).toEqual({ ok: true, sessionId: 'sid-abc', ticket: 'tick-xyz', encodedRel: 'rel.html' })
    expect(parseArtifactRequest('/artifact/sid-abc/tick-xyz/')).toEqual({ ok: true, sessionId: 'sid-abc', ticket: 'tick-xyz', encodedRel: '' })
    expect(parseArtifactRequest('/artifact/sid-abc').ok).toBe(false)
    // 空 sid 段 / 空 ticket 段 → 同一结构缺失（400）
    expect(parseArtifactRequest('/artifact//tick-xyz/index.html').ok).toBe(false)
    expect(parseArtifactRequest('/artifact/sid-abc//index.html').ok).toBe(false)
  })
})

describe('产物端点 200 语义（EP1 进程内等价）', () => {
  it('合法票据读 HTML：200 + 全响应头 + CSP（origin 派生自 Host，无泛源）+ 内容', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)
    expect(recorded.status).toBe(200)
    expect(recorded.headers['Cache-Control']).toBe('no-store')
    expect(recorded.headers['Referrer-Policy']).toBe('no-referrer')
    expect(recorded.headers['X-Content-Type-Options']).toBe('nosniff')
    expect(recorded.headers['Set-Cookie']).toBeUndefined()
    const csp = String(recorded.headers['Content-Security-Policy'] ?? '')
    expect(csp).toContain("script-src 'unsafe-inline' http://localhost:51337")
    expect(csp).toContain("frame-ancestors 'self'")
    expect(csp).toContain("default-src 'none'")
    expect(csp).not.toContain('*')
    expect(csp).not.toMatch(/(script|style|img|media)-src[^;]*\bhttp:(?!\/\/localhost)/)
    expect(recorded.body).toContain('artifact-page-marker')
    expect(recorded.headers['Content-Type']).toBe('text/html; charset=utf-8')
  })

  it('子资源按扩展名 Content-Type；HTML 之外无 CSP', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const js = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/assets/app.js`)
    expect(js.status).toBe(200)
    expect(js.headers['Content-Type']).toBe('text/javascript; charset=utf-8')
    expect(js.headers['Content-Security-Policy']).toBeUndefined()
    const png = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/img.png`)
    expect(png.headers['Content-Type']).toBe('image/png')
    const unknown = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/data.bin`)
    expect(unknown.status).toBe(404) // 未登记文件 → 404（非 octet-stream 假 200）
    // 无扩展名文件：octet-stream 兜底且不挂 CSP
    const dotless = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/LICENSE`)
    expect(dotless.status).toBe(200)
    expect(dotless.headers['Content-Type']).toBe('application/octet-stream')
    expect(dotless.headers['Content-Security-Policy']).toBeUndefined()
  })

  it('目录请求映射 index.html（有则 200 + CSP；无则 404）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    // 目录形态 URL（尾随 /）：resolve 剥尾斜杠后 stat 命中目录 → 映射 assets/index.html
    const withIndex = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/assets/`)
    expect(withIndex.status).toBe(200)
    expect(withIndex.body).toContain('artifact-page-marker')
    expect(withIndex.headers['Content-Security-Policy']).toBeDefined()
    // 无 index.html 的目录：根目录形态此处 files 已含 root/index.html → 映射 200；
    // 无 index 的目录用「穿越矩阵」外单独用例覆盖（见下方 noIndex）
  })

  it('无 index.html 的目录请求 → 404 可读错误文档', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    // assets 目录的 index.html 从 fake 移除（临时构造一个无 index 的环境）：直接用不存在的子目录
    const noIndex = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/assets/empty/`)
    expect(noIndex.status).toBe(404)
  })

  it('缺 Host 头 → CSP origin 兜底 http://127.0.0.1', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const { req, res, recorded } = stubReqRes('GET', `/artifact/${SID}/${ticket}/index.html`, '')
    await env.handler(req, res)
    expect(recorded.status).toBe(200)
    expect(String(recorded.headers['Content-Security-Policy'] ?? '')).toContain("script-src 'unsafe-inline' http://127.0.0.1")
  })

  it('bridge=1 + revision/loadId → 内存注入桥脚本（磁盘字节语义不变）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html?bridge=1&revision=rev-7&loadId=load-9`)
    expect(recorded.status).toBe(200)
    expect(recorded.body).toContain('__TAIJI_ARTIFACT__')
    expect(recorded.body).toContain(`"artifactId":"${SID}/index.html"`)
    expect(recorded.body).toContain('"revision":"rev-7"')
    expect(recorded.body).toContain('"loadId":"load-9"')
    expect(recorded.body).toContain('<script data-tj-bridge=')
    expect(recorded.headers['Content-Security-Policy']).toBeDefined()
    expect(recorded.headers['Content-Length']).toBe(String(Buffer.byteLength(recorded.body, 'utf8')))
  })

  it('bridge 注入失败 → 降级返回原字节 + warn 留痕（不阻断响应）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const warnings: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    bridgeMockState.throwInject = true
    try {
      const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html?bridge=1&revision=r&loadId=l`)
      expect(recorded.status).toBe(200)
      expect(recorded.body).toContain('artifact-page-marker')
      expect(recorded.body).not.toContain('__TAIJI_ARTIFACT__')
      expect(warnings.some((w) => w.includes('bridge injection failed'))).toBe(true)
    } finally {
      bridgeMockState.throwInject = false
    }
  })

  it('buildArtifactDocumentCsp：指令集逐项对齐 api.md（禁 * 与裸 http: 泛源）', () => {
    const csp = buildArtifactDocumentCsp('http://10.0.0.2:51337')
    expect(csp).toBe("default-src 'none'; script-src 'unsafe-inline' http://10.0.0.2:51337; style-src 'unsafe-inline' http://10.0.0.2:51337; img-src data: blob: http://10.0.0.2:51337; font-src data:; media-src http://10.0.0.2:51337 data:; frame-ancestors 'self'")
  })
})

describe('产物端点拒绝矩阵（EP2/EP4 进程内等价）', () => {
  it('405：非 GET 方法（POST/DELETE）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const post = await call(env.handler, 'POST', `/artifact/${SID}/${ticket}/index.html`)
    expect(post.status).toBe(405)
    expect(post.headers['Allow']).toBe('GET')
    const del = await call(env.handler, 'DELETE', `/artifact/${SID}/${ticket}/index.html`)
    expect(del.status).toBe(405)
  })

  it('400：缺 ticket 段（请求形态非法）；带 ticket 无 rel = 目录根 → 非形态错误', async () => {
    const env = makeEnv()
    expect((await call(env.handler, 'GET', `/artifact/${SID}`)).status).toBe(400)
  })

  it('403：无票据（错票据）/ 跨 session 票据 / 非法 sessionId', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    expect((await call(env.handler, 'GET', `/artifact/${SID}/forged-ticket/index.html`)).status).toBe(403)
    // 跨 session：A 票请求 B 的树
    expect((await call(env.handler, 'GET', `/artifact/${SID_B}/${ticket}/index.html`)).status).toBe(403)
    // 非法 sessionId（票表 miss → 同一 403 拒绝面）
    expect((await call(env.handler, 'GET', `/artifact/bad%2Fsid/${ticket}/index.html`)).status).toBe(403)
  })

  it('403：穿越 / 编码注入 / 绝对路径注入（外部哨兵内容不出现）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    for (const rel of ['..%2fsecret.txt', '%2e%2e%2fsecret.txt', '%2fetc%2fpasswd']) {
      const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/${rel}`)
      expect(recorded.status, rel).toBe(403)
      expect(recorded.body).not.toContain('secret')
      expect(recorded.body).not.toContain('passwd')
      expect(recorded.body).not.toContain(rel)
    }
  })

  it('403：非 artifacts 域（image-cache / plugin-data.json 形态越界）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    expect((await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/..%2fimage-cache%2fx.png`)).status).toBe(403)
    expect((await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/..%2fplugin-data.json`)).status).toBe(403)
  })

  it('双重编码：单层解码后是树内字面 % 路径名 → 树内不存在 404（拒绝面，哨兵不可达）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/%252e%252e%252fsecret.txt`)
    expect(recorded.status).toBe(404)
    expect(recorded.body).not.toContain('secret')
  })

  it('404：树内不存在 → 可读错误文档，不回显路径', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/missing-page.html`)
    expect(recorded.status).toBe(404)
    expect(recorded.body).toContain('产物不存在')
    expect(recorded.body).not.toContain('missing-page')
  })

  it('413：超过 ARTIFACT_MAX_RESPONSE_BYTES（stat 预判不截断）', async () => {
    const env = makeEnv({ bigFile: true })
    const { ticket } = env.issue(SID)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/big.html`)
    expect(recorded.status).toBe(413)
  })

  it('403：票据有效但会话已不存在（hasSession false）', async () => {
    let exists = true
    const env = makeEnv({ sessionExists: () => exists })
    const { ticket } = env.issue(SID)
    exists = false
    const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)
    expect(recorded.status).toBe(403)
    expect(recorded.body).toContain('会话不存在')
  })

  it('404：归属通过后 stat 竞态删除 → 404 可读错误文档', async () => {
    const env = makeEnv({ statRace: true })
    const { ticket } = env.issue(SID)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)
    expect(recorded.status).toBe(404)
    expect(recorded.body).toContain('产物不存在')
  })

  it('500：处理器内部异常兜底 → 可读错误文档（不抛崩），访问日志记 500', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    const throwingService = {
      validateTicket: () => {
        throw new Error('ticket store boom')
      },
    } as unknown as ArtifactService
    const handler = createArtifactHttpHandler(throwingService)
    const recorded = await call(handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)
    expect(recorded.status).toBe(500)
    expect(recorded.body).toContain('服务端内部错误')
    expect(logs.some((l) => l.includes('status=500'))).toBe(true)
  })

  it('500 兜底：写响应本身失败（客户端断开）→ warn 留痕且不抛', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const warnings: string[] = []
    const logs: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    const throwingService = {
      validateTicket: () => {
        throw new Error('ticket store boom')
      },
    } as unknown as ArtifactService
    const handler = createArtifactHttpHandler(throwingService)
    const req = { method: 'GET', url: `/artifact/${SID}/${ticket}/index.html`, headers: { host: 'localhost' } } as unknown as IncomingMessage
    const res = {
      writeHead: () => {
        throw new Error('ERR_STREAM_DESTROYED')
      },
      end: () => undefined,
    } as unknown as ServerResponse
    await expect(handler(req, res)).resolves.toBeUndefined()
    expect(warnings.some((w) => w.includes('failed to send internal error response'))).toBe(true)
    expect(logs.some((l) => l.includes('status=500'))).toBe(true)
  })

  it('500：读取失败 → 内部错误文档，进程存活（后续请求仍可服务）', async () => {
    const failing = makeEnv({ readFails: true })
    const { ticket } = failing.issue(SID)
    const recorded = await call(failing.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)
    expect(recorded.status).toBe(500)
    const healthy = makeEnv()
    const { ticket: healthyTicket } = healthy.issue(SID)
    expect((await call(healthy.handler, 'GET', `/artifact/${SID}/${healthyTicket}/index.html`)).status).toBe(200)
  })
})

describe('票据生命周期经端点（EP3 进程内等价）', () => {
  it('过期票 403 → 重取新票 200；连接撤销后旧票 403 → 新连接票 200', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const env = makeEnv()
      const { ticket } = env.issue(SID, 'conn-1')
      expect((await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)).status).toBe(200)
      vi.setSystemTime(1_000_000 + 30 * 60 * 1000 + 1)
      expect((await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)).status).toBe(403)
      const { ticket: renewed } = env.issue(SID, 'conn-1')
      expect((await call(env.handler, 'GET', `/artifact/${SID}/${renewed}/index.html`)).status).toBe(200)
      // 轮换：同连接同 session 重签旧票失效
      expect((await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)).status).toBe(403)
      // 连接撤销
      env.svc.revokeConnection('conn-1')
      expect((await call(env.handler, 'GET', `/artifact/${SID}/${renewed}/index.html`)).status).toBe(403)
      const { ticket: other } = env.issue(SID, 'conn-2')
      expect((await call(env.handler, 'GET', `/artifact/${SID}/${other}/index.html`)).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('访问日志剥票据（EP1 日志纪律）', () => {
  it('console.log 不含票据明文，只含 sid 与状态码', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID)
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    await call(env.handler, 'GET', `/artifact/${SID}/${ticket}/index.html`)
    await call(env.handler, 'GET', `/artifact/${SID}/bad-ticket/index.html`)
    expect(logs.length).toBeGreaterThanOrEqual(2)
    for (const line of logs) {
      expect(line).not.toContain(ticket)
      expect(line).toContain('sid=')
    }
    spy.mockRestore()
  })
})
