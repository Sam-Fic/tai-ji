/**
 * 产物绝对路径 → 会话 artifacts 树内相对路径（remote-host-parity F11 桌面缓存链路的
 * rel 推导单点）。
 *
 * 桌面缓存链路以 `<artifacts-rel-path>` 作为 html-cache 落盘子路径与 loopback URL 的
 * rel 段——renderer 不知道产物树根绝对路径（远程模式下它在远程机），唯一可靠锚点是
 * 路径自身的 `ext-sessions/<sessionId>/artifacts/` 标记段（runtime readBinary 归属
 * 校验同源语义：能取到 rel = 树内路径；取不到 = 会话外路径，桌面链路显式拒绝——
 * 白名单退役后的统一边界，HP5）。
 *
 * 本文件不进 paths.ts（该模块 Node-only，禁止拉进浏览器 bundle，见 index.ts barrel
 * 注释）：消费方 = core artifact-preview 编排单点（浏览器安全包）。
 *
 * @returns 树内相对路径（非空）；null = 不含该会话 artifacts 标记段（会话外/形态不符）
 */
export function artifactsRelPathOf(absPath: string, sessionId: string): string | null {
  // 反斜杠归一用 replace(/\\/g) 而非 replaceAll——renderer tsconfig lib 早于 ES2021（TS2550）
  const normalized = absPath.replace(/\\/g, '/')
  const marker = `/ext-sessions/${sessionId}/artifacts/`
  const idx = normalized.indexOf(marker)
  if (idx === -1) return null
  const rel = normalized.slice(idx + marker.length)
  return rel === '' ? null : rel
}

/**
 * local-file:// 协议 URL 构造（renderer img src 唯一构造点，浏览器安全纯函数）。
 *
 * main.ts protocol.handle('local-file') 拦截加载（白名单 =
 * apps/electron/main/gateway/local-file-handlers getAllowedLocalFilePrefixes：
 * `<dataDir>` 整树 + OS tmpdir + dev 工程根——对话流历史图与 composer 暂存图的
 * attachments/tmpdir 落点均在内）。路径经 encodeURIComponent 整体编码（main 侧
 * decodeURIComponent 还原），处理中文/空格/`#` 等特殊字符路径段。
 *
 * 本文件不进 paths.ts（该模块 Node-only，禁止拉进浏览器 bundle，见 index.ts barrel 注释）。
 * 消费方：对话流 ImageThumb、composer 上下文档与行内 image badge 缩略图——
 * 此前各自内联拼接，收敛单点防协议格式漂移。
 *
 * @param path 文件磁盘绝对路径
 */
export function localFileUrl(path: string): string {
  return 'local-file:///' + encodeURIComponent(path)
}
