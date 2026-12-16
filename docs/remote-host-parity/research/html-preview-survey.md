# 业界 html 产物预览方案调研（重建落盘）

> 来源：researcher subagent 回复正文（sa-735fbc59-93ac-481d-8396-81f3dda8f174）。原始搜索产物在 .tmp/research-preview/。
> 信息缺口已由调研者标注（见 §6）。

## 0. 总结论

业界没有任何一家用 srcdoc/blob 跑带脚本的产物；共同解法 = **产物从独立 origin 的可寻址 URL 加载，沙箱 CSP 由该 URL 的 HTTP 响应头下发，宿主用 iframe sandbox 最小授权 + postMessage 通信**。「runtime 带票据 HTTP 端点 + 响应头 CSP」是业界主流形态（Jupyter、code-server、Codespaces、v0 同构）。

## 1. AI 对话产品 artifact 预览对比

| 产品 | 渲染容器 | 产物→前端通道 | 沙箱机制 | 鉴权 | 相对资源 |
|---|---|---|---|---|---|
| **Claude artifacts** | iframe 加载独立域名 `*.claudeusercontent.com`，每个 artifact 一个独立 origin | API JSON 里的单文件 HTML/React 源码；前端指到 claudeusercontent 渲染端点（Claude Code 观察到的 signed URL 链 `frame.claudeusercontent.com/_f/...`） | 独立域名 + 响应头 CSP（`default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; connect-src 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'self' https://claude.ai ...`）+ iframe sandbox（无 allow-same-origin） | 无独立鉴权（origin 隔离 + frame-ancestors 白名单） | 模型被要求产单文件；官方 `web-artifacts-builder` skill 提供 bundle-artifact.sh；库走 esm.sh import map |
| **Claude Cowork（桌面）** | Claude Desktop iframe 加载自定义协议 `cowork-artifact://local/`（isolated app partition） | 产物写本地磁盘，经自定义协议喂 iframe | isolated app partition | 本地文件无鉴权 | 本地磁盘产物（与 local-file:// 完全同构） |
| **ChatGPT Canvas / HTML preview** | 聊天页内嵌 iframe（两层嵌套），承载在独立于 chatgpt.com 的 web address | 纯客户端交给沙箱 | 独立 origin + sandbox；window.open 被改写、外发请求被拦截弹确认（Lockdown Mode）；无 allow-same-origin | 无 | 单文件 |
| **v0 (Vercel)** | iframe 指向 Vercel Sandbox（轻量 VM 跑 dev server）的 URL | 新 v0 API：每个 chat 发 short-lived preview token，服务端 route 持 token 代理转发，iframe 指自己的 proxy route（v0 key 不落浏览器） | per-chat / per-user / 与生产隔离三轴；沙箱 URL 独立 origin | short-lived preview token | 沙箱跑 dev server → 按路径服务整个项目目录 |
| **Bolt.new** | iframe 加载 WebContainers 里 dev server 的 URL（虚拟 TCP 栈映射到 ServiceWorker） | 浏览器内 WASM 文件系统 | 浏览器自身沙箱内的 WASM Node；宿主页面与 WebContainer 承载页跨源 | 无 | dev server 按路径服务虚拟目录 |
| **Lovable** | iframe 指向云端沙箱（E2B 类 VM）内 dev server URL | 沙箱内构建 + dev server | 沙箱 VM 隔离于生产 | 平台层 | dev server 服务整个目录 |
| **Replit Agent** | 浏览器内嵌预览指向云 VM dev server，经 `*.replit.dev` 类预览域名映射端口 | VM 内 dev server | 云 VM 隔离 | 平台层 | dev server 服务整个目录 |

## 2. IDE / 远程开发

| 产品 | 容器 | 通道 | 鉴权 |
|---|---|---|---|
| VS Code 桌面 + Remote-SSH | webview/内置浏览器 iframe 指向 `http://localhost:<转发端口>` | Remote-SSH 自动端口转发（autoForward），扩展用 `asExternalUri` 把 localhost URI 转成转发 URI | 无（本地 loopback 信任） |
| VS Code Web / code tunnel | 转发端口是私有隧道 | 未认证请求 404；**三方 cookie 在 iframe 内不可用**，纯 iframe 直连转发端口不可行 | 隧道层鉴权 |
| Live Preview / Live Server | 扩展起本地静态服务器（workspace 根），内置浏览器 iframe 加载 `http://localhost:<port>` | 按路径服务目录 | 无 |
| GitHub Codespaces | 浏览器直接访问 `https://<codespace>-<port>.app.github.dev` | 远程容器端口 → 独立子域公网 URL | 私有端口：GitHub 认证 cookie，3 小时过期；公开端口：无鉴权；REST 用 GITHUB_TOKEN |
| code-server | 编辑器同源 `/proxy/<port>/` 路径或 `<port>.<proxy-domain>` 子域 | path proxy / domain proxy | session cookie（HttpOnly）；**代理转发时主动剥离自己的 session cookie**（防泄漏给被代理页面） |
| JetBrains 远程开发 | backend host + JetBrains Client；JCEF 内置浏览器跑在 Client 侧 | JCEF 直接加载 URL（本地转发端口或远程可达地址） | 无专项资料 |

## 3. iframe 沙箱技术谱系

### 3.1 sandbox 属性

- `sandbox="allow-scripts"`（无 allow-same-origin）→ 唯一不透明 origin（序列化 `"null"`）：读不到宿主 cookies/storage/DOM
- **危险组合** `allow-scripts + allow-same-origin`：框内脚本可 `frameElement.removeAttribute('sandbox')` 后自刷新，完全脱沙箱（MDN 明文警告）
- sandbox 只约束 iframe 内呈现；用户独立标签页打开同 URL 会脱离 sandbox → 不可信内容还要配独立 origin

### 3.2 srcdoc/blob/data URL 的 CSP 继承（规范依据）

- 规范机制 = policy container 继承：无响应体的 local scheme 文档（about:blank / about:srcdoc / data: / blob:）没有自己的响应头，借用策略容器。srcdoc ← 父文档；blob ← 创建者；data:/about:blank ← 导航发起者
- 现行 Chrome/Firefox/Safari 一致：srcdoc 继承父 CSP（即使 sandbox=allow-scripts）
- iframe 内 `<meta http-equiv="CSP">` 只能累加收紧不能放松继承策略（Simon Willison Datasette Apps 的弱化替代实践）
- 要给产物独立 CSP 只有两条路：响应头（需可寻址 URL）或 meta CSP 注入（需改写产物内容，且无法覆盖 header-only 指令如 frame-ancestors）

### 3.3 独立 origin 隔离方案族

| 方案 | 实例 | 特点 |
|---|---|---|
| 独立域名 | claudeusercontent.com、googleusercontent.com、htmlpreview.github.io、raw.githack | 隔离最强；需要 DNS/证书资产 |
| 独立端口 | 本地开发场景事实形态（Vite/Jupyter） | origin = scheme+host+port，端口不同即不同 origin——**Electron 本地场景零成本获得 origin 隔离的等价物** |
| 独立进程 | Electron `<webview>` / `WebContentsView`（BrowserView 30 起 deprecated） | 进程隔离 > origin 隔离；布局需主进程 setBounds |

### 3.4 宿主 ↔ 沙箱 iframe 通信

- 唯一合法通道 postMessage；不透明 origin 的 `event.origin` 恒为 `"null"`——**绝不能把 "null" 放进 allowlist**；宿主无法用具体 targetOrigin 定向，只能 `"*"` 且不夹带敏感数据；来源锚定改用 `event.source === iframe.contentWindow`
- 反面教材：ChatGPT MathLive 事件（宿主监听器不校验 sender、把 payload 当 HTML 渲染 → 沙箱未破而宿主沦陷）——「隔离在帧边界成立、在消息边界丢失」

## 4. 映射：对 taiji 场景的建议

### 4.1 「runtime 带票据 HTTP 端点 + 响应头 CSP」= 主流形态（五个一手同构）

- Jupyter Server：进程内嵌 HTTP server，启动生成随机 token，`?token=` 即完整凭据 URL（query 或 Authorization header 双通道）
- code-server proxy：进程内嵌代理，session cookie 鉴权，代理时剥离凭据
- Codespaces 端口转发：远程端口 → 独立子域 + 认证 cookie（3h）+ token 通道
- v0 API：每 chat short-lived preview token + 服务端 proxy route（「短期票据 + 代理路由」）
- Claude Code artifacts：signed URL → 独立内容域渲染帧

### 4.2 票据鉴权最佳实践

1. **通道**：iframe 加载带不了自定义 header；三通道 = query 参数 / 路径前缀 token / 首访种 cookie。**跨站 iframe cookie 已不可靠**（Chrome 80 起 SameSite=None; Secure；Safari/Firefox 默认阻断或分区）→ **query 票据是最兼容形态**（Jupyter、v0 preview token、OneSpan single-use token 同族）
2. **票据性质**：高熵随机、短期（Codespaces 3h 参照量级）、可绑定会话；127.0.0.1 监听下随机不可枚举即主防线
3. **撤销/过期**：过期即拒绝要求重新获取；single-use 用后即焚；进程重启全部失效（Jupyter/Codespaces 同款）——与事件驱动事实源纪律天然契合
4. **泄漏面防护**（真实 CVE 教训）：票据不进日志、响应配 `Referrer-Policy: no-referrer`；路径/端口参数严格校验防注入（code-server CVE-2025-47269：端口参数 `80@evil.com` 让代理把 cookie 发去 evil.com）；**端点对产物子树零 cookie**（code-server 剥离 session cookie 的教训 GHSA-jvcp-w94c-mvvh）
5. 嵌入控制：产物响应带 `frame-ancestors` 白名单（Claude 做法）
6. 宿主侧消息边界：postMessage 用 `event.source === contentWindow` 锚定 + payload 结构校验，永不把 `"null"` 放白名单

### 4.3 产物单文件自包含：业界已从工具可选走到产品强制

1. Claude artifacts：系统提示词直接要求单文件；artifact-builder skill 交付单 HTML；库走 esm.sh import map
2. Google Drive 2026-12 起 HTML 网页预览直接运行，官方明确「Relative files and externally hosted resources will not load」
3. 工具生态：vite-plugin-singlefile 专为此场景存在
- 边界：单文件解决相对资源问题，不解决「脚本要跑」——可寻址 URL + 响应头 CSP 仍是前提；服务端按路径前缀服务整个目录在 web 项目型产物仍是主流。生成侧约束单文件是成本最低收敛点，同时保留目录服务能力作兜底（一个端点两种路由）

## 5. 对既有实测的印证

- 我们实测（srcdoc/blob 继承父 CSP、脚本被父 script-src 'self' 拦）与规范 + 全部业界实践一致
- Claude 桌面 `cowork-artifact://local/` 与我们刚退役的 local-file:// 完全同构（说明旧机制可行但为单一数据面全量切换端点）

## 6. 信息缺口（调研者标注为未获一手确认）

- Claude artifacts iframe 的确切 sandbox 属性值（第三方分析证实「独立域名 + 响应头 CSP + sandbox 存在」）
- ChatGPT 两层嵌套 iframe 具体属性组合
- v0/Bolt/Lovable 预览 URL 的具体域名形态
- JetBrains 远程开发内置浏览器渲染远程项目页面的官方资料
- Replit `*.replit.dev` 鉴权细节

## 7. 主要出处

- Claude Code Docs - artifacts: https://code.claude.com/docs/en/artifacts
- Pluto Security 分析（per-artifact origin + CSP 全文）: https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web
- v0 API 官方博客（preview token + proxy route）: https://vercel.com/blog/introducing-the-new-v0-api
- v0 Docs - Sandbox: https://v0.dev/docs/sandbox
- Codespaces 安全（cookie 3h）: https://docs.github.com/en/codespaces/codespaces-reference/security-in-github-codespaces#authentication
- DeepWiki code-server Proxy System: https://deepwiki.com/coder/code-server/2.4-proxy-system
- CVE-2025-47269（code-server 端口参数注入）: https://cvereports.com/reports/CVE-2025-47269
- GHSA-jvcp-w94c-mvvh（code-server WebSocket cookie 泄漏）: https://github.com/coder/code-server/security/advisories/GHSA-jvcp-w94c-mvvh
- Jupyter Server security: https://jupyter-server.readthedocs.io/en/latest/operators/security.html
- OpenAI Canvas Help: https://help.openai.com/en/articles/9930697-what-is-the-canvas-feature-in-ChatGPT-and-how-do-i-use-it
- MathLive 事件分析: https://dev.to/delimitter/chatgpt-account-takeover-via-sandbox-escape-in-html-preview-10bn
- Google Drive HTML 预览（单文件）: https://stacktr.ee/google-drive-html-preview
- vite-plugin-singlefile: https://github.com/richardtallent/vite-plugin-singlefile
- VS Code Remote webview localhost: https://stackoverflow.com/questions/55978517/why-does-localhost-not-work-inside-my-vs-codes-webviews-when-connected-to-a-remot
