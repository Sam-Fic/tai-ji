/**
 * local-file 响应头装饰单测（非 html 消费面；remote-host-parity F14/E22）。
 *
 * 覆盖：全部响应带 `Cache-Control: no-store`（含非 200 透传形态）；装饰保留
 * status/body；错误响应可读（403/404 HTML 文档）且带 no-store。
 *
 * [.html/.htm 内容级 CSP 装饰已退役]：html 预览链已整体迁出本协议（artifact loopback
 * 端点 + 父文档 frame-src 封死 local-file:），本协议无 html 分支可测；CSP 回潮由
 * hp-static-guards（EP6/HP4）main 侧断言拦截。
 *
 * 运行：cd apps/electron/main && npx vitest run test/local-file-response.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  LOCAL_FILE_CACHE_CONTROL,
  buildLocalFileErrorResponse,
  decorateLocalFileResponse,
} from '../gateway/local-file-response'

describe('local-file 响应头：Cache-Control: no-store（全部响应）', () => {
  it('图片 / 文本 / html / 无扩展名等全部响应都附加 no-store（不按扩展名区分）', () => {
    for (const filePath of ['/a/x.html', '/a/x.htm', '/a/x.txt', '/a/pic.png', '/a/noext', '/a/x.css', '/a/f.woff2']) {
      const response = decorateLocalFileResponse(new Response('body', { status: 200 }))
      expect(response.headers.get('cache-control'), filePath).toBe(LOCAL_FILE_CACHE_CONTROL)
    }
  })

  it('非 200 响应（如 304/404 透传形态）同样附加 no-store', () => {
    for (const status of [304, 404, 500]) {
      const response = decorateLocalFileResponse(new Response(null, { status }))
      expect(response.headers.get('cache-control'), String(status)).toBe(LOCAL_FILE_CACHE_CONTROL)
      expect(response.status).toBe(status)
    }
  })

  it('装饰保留 status / statusText / body', async () => {
    const response = decorateLocalFileResponse(new Response('hello', { status: 201, statusText: 'Created' }))
    expect(response.status).toBe(201)
    expect(response.statusText).toBe('Created')
    expect(await response.text()).toBe('hello')
  })
})

describe('local-file 错误响应可读性（§11 检查点 3 实施项）', () => {
  it('out_of_whitelist → 403、可读 HTML、带 no-store', async () => {
    const response = buildLocalFileErrorResponse('out_of_whitelist')
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe(LOCAL_FILE_CACHE_CONTROL)
    expect(response.headers.get('content-type')).toContain('text/html')
    const body = await response.text()
    expect(body).toContain('<h1>403</h1>')
    expect(body.toLowerCase()).toContain('whitelist')
  })

  it('not_found / is_dir → 404、可读 HTML、带 no-store', async () => {
    for (const reason of ['not_found', 'is_dir'] as const) {
      const response = buildLocalFileErrorResponse(reason)
      expect(response.status, reason).toBe(404)
      expect(response.headers.get('cache-control'), reason).toBe(LOCAL_FILE_CACHE_CONTROL)
      const body = await response.text()
      expect(body).toContain('<h1>404</h1>')
      expect(body).toContain('Not found')
    }
  })

  it('错误文档不回显请求路径（无反射注入范围）', async () => {
    const body = await buildLocalFileErrorResponse('not_found').text()
    expect(body).not.toContain('/Users/')
    expect(body).not.toContain('%')
  })
})
