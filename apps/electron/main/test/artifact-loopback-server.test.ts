/**
 * main loopback 产物端点单测（remote-host-parity E10，HP/EP 静态驱动层承接）。
 *
 * 进程内驱动（startArtifactLoopbackServer 真实 listen 127.0.0.1 临时端口，node fetch
 * 客户端打请求；缓存文件经 writeHtmlCacheEntry 写真实 mkdtemp tmpdir）：
 * - 状态码矩阵：200 / 400 结构缺失 / 403 错票据·跨 session·越界·非法 sid / 404 缓存缺失 /
 *   405 非 GET / 413 超限
 * - 响应头纪律：no-store + no-referrer + nosniff + 无 Set-Cookie；.html 内容级 CSP
 *   （default-src 'none' + frame-ancestors 写死值 `file: http://localhost:* http://127.0.0.1:*`，
 *   D2 探针实证——R1 硬约束）；非 html 无 CSP
 * - 票据：同 session 复用同票；错误文档不回显路径与票据
 *
 * 运行：cd apps/electron/main && npx vitest run test/artifact-loopback-server.test.ts
 */
import { afterEach, describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  startArtifactLoopbackServer,
  stopArtifactLoopbackServer,
  getArtifactLoopbackServer,
  LOOPBACK_FRAME_ANCESTORS,
  type ArtifactLoopbackServer,
} from '../artifact/loopback-server'
import { writeHtmlCacheEntry } from '../artifact/html-cache'

const SID = '11111111-2222-3333-4444-555555555555'
const SID2 = '22222222-2222-3333-4444-555555555555'

const roots: string[] = []
const servers: ArtifactLoopbackServer[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'loopback-test-'))
  roots.push(root)
  return root
}

async function makeServer(root: string): Promise<ArtifactLoopbackServer> {
  const server = await startArtifactLoopbackServer({ dataDir: root })
  servers.push(server)
  return server
}

afterEach(() => {
  for (const s of servers.splice(0)) s.close()
  stopArtifactLoopbackServer()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('loopbackUrlOf（票据签发与归属预检）', () => {
  it('同 session 复用同票（应用生命周期票据）；URL 形态含 sid/ticket/rel 与 ?r=', async () => {
    const root = makeRoot()
    const server = await makeServer(root)
    const a = server.loopbackUrlOf(SID, 'report.html', 1)
    const b = server.loopbackUrlOf(SID, 'report.html', 2)
    expect(a.ok && b.ok).toBe(true)
    if (a.ok && b.ok) {
      const ticketA = a.url.split('/')[5]
      const ticketB = b.url.split('/')[5]
      expect(ticketA).toBe(ticketB)
      expect(a.url).toBe(`http://127.0.0.1:${server.port}/artifact/${SID}/${ticketA}/report.html?r=1`)
      expect(b.url.endsWith('?r=2')).toBe(true)
    }
  })

  it('越界 rel → invalid_path（签发即知越界，不发必 403 的 URL）', async () => {
    const root = makeRoot()
    const server = await makeServer(root)
    expect(server.loopbackUrlOf(SID, '../escape.html', 1)).toEqual({ ok: false, reason: 'invalid_path' })
  })

  it('非法 sid → invalid_session', async () => {
    const root = makeRoot()
    const server = await makeServer(root)
    expect(server.loopbackUrlOf('../escape', 'x.html', 1)).toEqual({ ok: false, reason: 'invalid_session' })
  })
})

describe('HTTP 状态码矩阵', () => {
  it('200：合法票据读缓存副本（字面内容一致）', async () => {
    const root = makeRoot()
    writeHtmlCacheEntry(SID, 'report.html', Buffer.from('<html><body>ok</body></html>'), root)
    const server = await makeServer(root)
    const url = server.loopbackUrlOf(SID, 'report.html', 1)
    const res = await fetch(url.ok ? url.url : '')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html><body>ok</body></html>')
  })

  it('405：非 GET（POST）', async () => {
    const root = makeRoot()
    const server = await makeServer(root)
    const res = await fetch(`http://127.0.0.1:${server.port}/artifact/${SID}/tk/x.html`, { method: 'POST' })
    expect(res.status).toBe(405)
  })

  it('400：结构缺失（缺票据段）', async () => {
    const root = makeRoot()
    const server = await makeServer(root)
    const res = await fetch(`http://127.0.0.1:${server.port}/artifact/${SID}`)
    expect(res.status).toBe(400)
  })

  it('403：错票据 / 跨 session 票据 / 越界路径 / 非法 sid', async () => {
    const root = makeRoot()
    writeHtmlCacheEntry(SID, 'report.html', Buffer.from('<html>x</html>'), root)
    const server = await makeServer(root)
    const url = server.loopbackUrlOf(SID, 'report.html', 1)
    if (!url.ok) throw new Error('loopbackUrlOf failed')
    const ticket = url.url.split('/')[5]
    // 错票据
    const wrong = await fetch(`http://127.0.0.1:${server.port}/artifact/${SID}/wrong-ticket/report.html`)
    expect(wrong.status).toBe(403)
    // 跨 session（合法票请求它不属于的 sid）
    const cross = await fetch(`http://127.0.0.1:${server.port}/artifact/${SID2}/${ticket}/report.html`)
    expect(cross.status).toBe(403)
    // 越界路径（合法票 + .. 穿越——含百分号编码形态）
    const escape = await fetch(`http://127.0.0.1:${server.port}/artifact/${SID}/${ticket}/..%2F..%2Fescape.html`)
    expect(escape.status).toBe(403)
    // 非法 sid（形态不符 → isPiSessionId 拒）。注意不能用 `/../` 段构造：undici fetch
    // 客户端会先做路径归一化折叠 `..`，服务端根本收不到畸形段（服务端对 '..' sid 的拒
    // 绝由 html-cache 归属单测覆盖 resolveHtmlCachePath invalid_session）
    const badSid = await fetch(`http://127.0.0.1:${server.port}/artifact/bad:sid/tk/x.html`)
    expect(badSid.status).toBe(403)
  })

  it('404：树内不存在（缓存缺失，可读错误文档不回显路径）', async () => {
    const root = makeRoot()
    const server = await makeServer(root)
    const url = server.loopbackUrlOf(SID, 'missing.html', 1)
    if (!url.ok) throw new Error('loopbackUrlOf failed')
    const res = await fetch(url.url)
    expect(res.status).toBe(404)
    const body = await res.text()
    expect(body).not.toContain('missing.html')
    expect(body).toContain('错误码 404')
  })

  it('413：超过 ARTIFACT_MAX_RESPONSE_BYTES（预判不截断，服务存活）', async () => {
    const root = makeRoot()
    const { ARTIFACT_MAX_RESPONSE_BYTES } = await import('@taiji/shared')
    // 直写 tmpdir 大文件（writeHtmlCacheEntry 不设上限——上限判定在 IPC 层，端点侧独立预判）
    const cacheDir = join(root, 'ext-sessions', SID, 'html-cache')
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, 'big.html'), Buffer.alloc(ARTIFACT_MAX_RESPONSE_BYTES + 1))
    const server = await makeServer(root)
    const url = server.loopbackUrlOf(SID, 'big.html', 1)
    if (!url.ok) throw new Error('loopbackUrlOf failed')
    const res = await fetch(url.url)
    expect(res.status).toBe(413)
    // 服务存活：同 server 后续请求正常
    const next = await fetch(`http://127.0.0.1:${server.port}/artifact/`)
    expect(next.status).toBe(400)
  })
})

describe('响应头纪律', () => {
  it('全部响应：no-store + no-referrer + nosniff + 无 Set-Cookie', async () => {
    const root = makeRoot()
    writeHtmlCacheEntry(SID, 'report.html', Buffer.from('<html>x</html>'), root)
    const server = await makeServer(root)
    const url = server.loopbackUrlOf(SID, 'report.html', 1)
    const res = await fetch(url.ok ? url.url : '')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('.html 内容级 CSP：default-src none + frame-ancestors 写死值（R1/D2 实证）；非 html 无 CSP', async () => {
    const root = makeRoot()
    writeHtmlCacheEntry(SID, 'report.html', Buffer.from('<html>x</html>'), root)
    writeHtmlCacheEntry(SID, 'style.css', Buffer.from('body{}'), root)
    const server = await makeServer(root)
    const htmlUrl = server.loopbackUrlOf(SID, 'report.html', 1)
    const htmlRes = await fetch(htmlUrl.ok ? htmlUrl.url : '')
    const csp = htmlRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain(`frame-ancestors ${LOOPBACK_FRAME_ANCESTORS}`)
    expect(csp).not.toContain('*;')
    expect(csp).toContain('http://127.0.0.1:')
    const cssUrl = server.loopbackUrlOf(SID, 'style.css', 1)
    const cssRes = await fetch(cssUrl.ok ? cssUrl.url : '')
    expect(cssRes.headers.get('content-security-policy')).toBeNull()
  })

  it('子资源相对解析：主文档 URL 同树 rel 子路径可达（前缀目录服务）', async () => {
    const root = makeRoot()
    writeHtmlCacheEntry(SID, 'sub/style.css', Buffer.from('body{}'), root)
    const server = await makeServer(root)
    const url = server.loopbackUrlOf(SID, 'sub/style.css', 1)
    const res = await fetch(url.ok ? url.url : '')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('body{}')
  })
})

describe('模块级 holder（IPC 查询面）', () => {
  it('start 后 getArtifactLoopbackServer 返回当前实例；stop 清空', async () => {
    const root = makeRoot()
    stopArtifactLoopbackServer()
    expect(getArtifactLoopbackServer()).toBeUndefined()
    const server = await makeServer(root)
    expect(getArtifactLoopbackServer()).toBe(server)
    stopArtifactLoopbackServer()
    expect(getArtifactLoopbackServer()).toBeUndefined()
  })
})
