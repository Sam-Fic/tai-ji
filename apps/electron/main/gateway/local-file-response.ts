/**
 * local-file:// 响应头装饰（非 html 消费面；remote-host-parity F14/E22）。
 *
 * 纯函数（无 electron 依赖），协议 handler 调用；单测直接驱动（vitest 无法实例化
 * electron 运行时，见 main/test/local-file-response.test.ts）。
 *
 * 构造性保证：**全部响应**统一附加 `Cache-Control: no-store`——「改写文件 → 刷新见新版」
 * 对全部相对子资源（css/js/字体/图片）由构造保证。
 *
 * [remote-host-parity F14/E22] `.html`/`.htm` 内容级 CSP 装饰已退役：html 预览链整体
 * 迁出本协议（改走 artifact loopback 端点的票据 + 会话树归属准入，产物文档 CSP 由端点
 * 响应头下发），父文档 `frame-src` 亦已不含 `local-file:`——iframe 路径封死后本分支无
 * 合法消费者。本协议仅服务非 html 消费（图片 / TTS 音频等，F38），不按扩展名区分响应头。
 */

/** 全部 local-file 响应的缓存控制（含错误响应） */
export const LOCAL_FILE_CACHE_CONTROL = 'no-store'

/**
 * 装饰 local-file 响应：附加 no-store（全部响应，含错误文档）。
 *
 * 用新 Response 包装而非改原对象（Response 头在构造后不可变）；status/body 原样透传，
 * 保证 304/404 等非 200 响应语义不被改写。
 */
export function decorateLocalFileResponse(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Cache-Control', LOCAL_FILE_CACHE_CONTROL)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** 错误响应可读性（§11 检查点 3 实施项）：403/404 不再只有纯文本 `Forbidden`。 */
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404

const ERROR_DOC: Record<
  'not_found' | 'is_dir' | 'out_of_whitelist',
  { status: typeof HTTP_FORBIDDEN | typeof HTTP_NOT_FOUND; message: string }
> = {
  out_of_whitelist: { status: HTTP_FORBIDDEN, message: 'Forbidden — this path is outside the local preview whitelist.' },
  is_dir: { status: HTTP_NOT_FOUND, message: 'Not found — this path is a directory, not a file.' },
  not_found: { status: HTTP_NOT_FOUND, message: 'Not found — no file at this path.' },
}

/**
 * 最小可读错误文档（iframe 内渲染给用户看；父页面 opaque origin 读不到状态码，错误文档
 * 是用户唯一的可见信号）。消息为固定字面量，不回显请求路径（不引入反射注入风险）。
 */
export function buildLocalFileErrorResponse(reason: 'not_found' | 'is_dir' | 'out_of_whitelist'): Response {
  const { status, message } = ERROR_DOC[reason]
  const body = `<!doctype html>
<meta charset="utf-8">
<title>${status}</title>
<h1>${status}</h1>
<p>${message}</p>
`
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': LOCAL_FILE_CACHE_CONTROL,
    },
  })
}
