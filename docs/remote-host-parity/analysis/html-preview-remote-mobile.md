# html-preview 支持远程主机与移动端：现状链路 / 约束 / 方案对比 / 推荐结论

只读分析，未改仓库代码。工作树：`feat-remote-host-open-cwd`。路径均相对工作树根。
分析中跑了一个 Playwright 探针核实关键事实（脚本在 `/tmp/html-preview-csp-probe/`，一次性产物，不入仓）。

## 0. 结论先行

1. **两个断裂场景的形态不同**：桌面远程模式是「显式降级」（预检返回越界或不存在，容器显示降级占位「不可预览（不在预览白名单）」或「文件不存在」）；移动端是「静默空白」（容器不 provide 预检，iframe 直接挂载到 `local-file://`，被 CSP 拦，用户看到一个 480px 白框，没有任何提示）。
2. **「WS 读源码 → 前端 srcdoc / blob: 喂 iframe」路线不可行**，本次探针实测确认：srcdoc 与 blob: 文档都继承父文档 CSP，产物内联脚本被父级 `script-src 'self'` 拦截；blob: 还额外被父级 `frame-src` 拒绝加载。这与 ADR-0118 依据③的否决理由一致（`docs/adr/decisions.md:624`）。要让产物脚本执行，iframe 必须从一个**可寻址的 URL** 加载，由该 URL 的响应头下发自己的 CSP。
3. **推荐**：runtime 新增一个带票据校验的**产物 HTTP 端点**作为唯一数据面；移动端 iframe 直接指同源端点（CSP 零改动），桌面远程由 main 的 `local-file` 协议 handler 把请求转发到远端端点（iframe src、CSP、容器全部零改动）。白名单判定函数从 main 上提到 shared，main（本地模式）与 runtime（远程 / 移动）调同一个函数——一处语义、三个入口。
4. 需要用户裁决的 5 个点见 §5。

---

## 1. 现状链路图

### 1.1 消息文本 → 内联容器（ui 包，两壳共用）

| 步 | 位置 | 做什么 |
|---|---|---|
| 1 | `packages/ui/src/features/chat/markdown.ts:232-238` | fence 规则：info 首词 `html-preview` → 把路径 base64 进 `<div class="md-html-preview" data-path=...>`，经 `stashTrusted` 放进信任槽（nonce 哨兵占位，`markdown-sanitize.ts:64`），绕过 DOMPurify 白名单 |
| 2 | `packages/ui/src/features/chat/markdown.ts:646,673` | `renderMarkdownSegments` 正则切分占位 → `{ type: 'html-preview', content: <路径明文> }` 段 |
| 3 | `packages/ui/src/features/chat/MarkdownRenderer.vue:47-48` | `seg.type === 'html-preview'` → 渲染 `<HtmlPreviewInline :path :session-id :resource-base-dir>`（Vue 组件，不进 v-html） |
| 4 | `packages/ui/src/features/chat/HtmlPreviewInline.vue:250-263` | 路径解析：绝对路径（含 `~`）直用；相对路径按 `resourceBaseDir ?? deps.sessionCwdOf(sessionId)` 折叠解析（`html-preview-path.ts:27-38` `resolvePosixPath`） |
| 5 | `HtmlPreviewInline.vue:335-360` | 预检 `runProbe` → `deps.probeArtifact(path)`；未 provide → `skipped`；通道异常 → `skipped`（出 console.warn，不阻塞） |
| 6 | `HtmlPreviewInline.vue:313-323` | `iframeMounted` = 可解析 ∧ 非降级 ∧ 进视口 ∧ 预览态 ∧ (servable ∨ skipped)；`iframeSrc = buildLocalFileUrl(path, revision)` = `local-file:///<逐段百分号编码>?r=<n>`（`html-preview-path.ts:66-68`） |
| 7 | `HtmlPreviewInline.vue:136-142` | `<iframe sandbox="allow-scripts" :src="iframeSrc">`——**sandbox 现值只有 `allow-scripts`**，无 `allow-same-origin` / `allow-top-navigation` / `allow-popups` / `allow-forms`；文档落不透明源（opaque origin） |
| 8 | `HtmlPreviewInline.vue:414-425` | 源码态 `loadSource` → `deps.readArtifact(path)` → 包进 fence 交 `#source` 插槽走 shiki |

**postMessage 通信：没有。** 容器与 iframe 之间零消息通道（文件头注释说明原因：不透明源下 `contentDocument` 恒为 null，产物文档不可假设带协作脚本，高度自适应降级为固定 480 / 展开 720）。

### 1.2 跨层注入 → IPC → main（桌面壳）

| 步 | 位置 | 做什么 |
|---|---|---|
| 9 | `packages/ui/src/features/chat/chat-view-deps.ts:82-98` | 契约：`probeArtifact?: (absPath) => {servable, reason?, size?}`，`readArtifact?: (absPath) => {content}`（两者 optional） |
| 10 | `packages/renderer/src/composables/panel/useChatViewDeps.ts:267-278` | 桌面装配：`probeArtifact: localFileServable`；`readArtifact` = `localFileRead` 失败时 reject 带 `err.reason` 的 Error |
| 11 | `packages/renderer/src/lib/ipc.ts:635-650` | `localFileServable` / `localFileRead`：无 electronAPI（web/mock）→ reject；有 → `api.localFileServable(path)` |
| 12 | `apps/electron/preload/preload.ts:411-412` | `ipcRenderer.invoke(LOCAL_FILE_SERVABLE / LOCAL_FILE_READ, absPath)`；通道名 SSOT `packages/shared/src/ipc-channels.ts:110,126`；payload 类型 `packages/shared/src/ipc-payloads.ts:368-412` |
| 13 | `apps/electron/main/gateway/local-file-handlers.ts:109-150` | 两条 IPC handler：准入前缀 = `getReadChannelPrefixes()`（`:80-86`）∪ `getSessionTmpEncodeCwdDirs()`；谓词 `probeLocalFileServable` / `readLocalFileContent` |
| 14 | `apps/electron/main/utils/local-file-prefixes.ts:273-290` | `computeLocalFileReadPrefixes(dataDir)`：readdir `<dataDir>/ext-sessions/`，只对合法 sessionId 一级目录产出 `<root>/<sid>/artifacts/` 前缀——**白名单 = 客户端现存会话 artifacts 子树** |
| 15 | `local-file-prefixes.ts:206-220, 178-188` | 会话项目 `.tmp/` 子树：候选 cwd 正向 `encodeCwd` 对拍 `<dataDir>/agent/sessions/--...--` 目录名集 + realpath 复核（ADR-0118 3d） |
| 16 | `local-file-prefixes.ts:378-398` | `probeLocalFileServable`：白名单先行短路（越界不触 fs）→ stat 存在性 → 目录性；读通道 `readLocalFileContent`（`:472-490`）同谓词，上限 1 MiB（`:446`） |

### 1.3 iframe 导航 → `local-file://` 协议（main）

| 步 | 位置 | 做什么 |
|---|---|---|
| 17 | `packages/renderer/index.html:37` | 父文档 CSP：`frame-src 'self' local-file:`；`script-src 'self'`（无 unsafe-inline、无 blob:）；`worker-src 'self'`；`img-src 'self' data: blob: local-file:` |
| 18 | `apps/electron/main/main.ts:126-128` | `registerSchemesAsPrivileged([{scheme:'local-file', privileges:{secure:true, stream:true}}])`——刻意不带 `standard:true`（路径首段会被吞成 host） |
| 19 | `apps/electron/main/main.ts:492-516` | `protocol.handle('local-file')`：`probeLocalFileUrlPathname`（同一谓词，准入前缀 = **全量白名单** `getAllowedLocalFilePrefixes`）→ 不可服务回可读错误文档 → `net.fetch(pathToFileURL(path))` → `decorateLocalFileResponse` |
| 20 | `apps/electron/main/utils/local-file-prefixes.ts:99-118, 134-141` | 全量白名单 `computeLocalFilePrefixes`：appPath / `<dataDir>`（含 attachments、cache/images）/ projectRoot（dev）/ cwd（dev）/ tmpdir / `~/Documents|Desktop|Downloads`；**绝不含 `~` 本身，打包态剔除 cwd** |
| 21 | `apps/electron/main/gateway/local-file-response.ts:26-27, 44-52` | 全部响应 `Cache-Control: no-store`；`.html/.htm` 加内容级 CSP `default-src 'none'; script-src 'unsafe-inline' local-file:; style-src 'unsafe-inline' local-file:; img-src data: blob: local-file:; font-src data:; media-src local-file: data:` |

所以桌面本地的完整数据链是：**iframe 导航 → main 协议 handler → 本地磁盘 → 响应头 CSP**。产物的相对子资源（`<img src="a.png">`、`<script src="app.js">`）以 `local-file://` 为基准地址解析，再次经过同一 handler（`<dataDir>` 前缀放行）——相对子资源在桌面本地**是工作的**。

### 1.4 远程连接模式（桌面 → 远程 runtime）

| 步 | 位置 | 现状 |
|---|---|---|
| 22 | `apps/electron/main/remote-link/proxy-server.ts:120-124` | `LocalProxyServer`：**纯 WS upgrade 通道，非 upgrade 的 HTTP 请求一律 404**（注释明言「不暴露 HTTP 口」）；绑 127.0.0.1 临时端口 |
| 23 | `proxy-server.ts:338-348` | 上游未就绪：带 id 的 RPC 回 `upstream_unavailable` 错误信封，无 id 帧静默丢弃 |
| 24 | `apps/electron/main/remote-link/controller.ts:119-120` | controller 持 `target {host, port}` 与已握手的上游 ws（`attachUpstream`，`proxy-server.ts:228`）；**main 当前没有任何向远端 runtime 发 RPC 的客户端**（上游 ws 是透明字节管道，帧只被观察不被消费） |
| 25 | `useChatViewDeps.ts:267` + `sessionCwdOf` | 远程模式下 `sessionCwdOf(sid)` 返回**远端**绝对路径 → `probeArtifact` → main `localFile:servable` → 对**本地**磁盘做白名单与 stat → `out_of_whitelist`（远端路径不在本地 `<dataDir>` 下）或 `not_found` → 降级占位 |
| 26 | `packages/shared/src/remote-link.ts:115-128` | `RuntimeHostInfo` 只有 hostname / platform / osVersion / appVersion / protocolVersion / runtimeId / startedAt / uptime——**不含远端 dataDir** |

断点本质：**谓词与字节源都绑在 main 进程的本地文件系统上**，而远程模式下文件在另一台机器。顺带指出同族缺口：远程模式下 markdown 相对图片（`markdown-sanitize.ts:143-152` 重写为 `local-file://`）同样指向远端路径、读本地磁盘，也是错的。

### 1.5 移动端壳（`packages/mobile-renderer`）

| 步 | 位置 | 现状 |
|---|---|---|
| 27 | `packages/mobile-renderer/src/views/MobileMessageStream.vue:89-135` | `provide(ChatViewDepsKey, deps)`：有 `sessionCwdOf`，**没有 `probeArtifact`、`readArtifact`** |
| 28 | `HtmlPreviewInline.vue:342-343` | 无 probeArtifact → `probeState = skipped` → `iframeMounted = true` → `iframeSrc = local-file://...` |
| 29 | `packages/mobile-renderer/index.html:20` | CSP 无 `frame-src` 指令 → 回退 `default-src 'self'` → `local-file://` 被拦；也没有 `local-file:` 协议（无 Electron） |
| 30 | 结果 | **iframe 挂载但永不加载，无降级占位、无错误文档**：480px 白框。这就是缺失面——不是「没做预览」，而是「做了但不工作且不出声」 |
| 31 | `packages/runtime/src/transport/connection-manager.ts:321-333` | runtime HTTP 分派：`/health` → `mobileStaticHandler`（`infra/mobile-static.ts`）→ 404。移动壳页面本身由 runtime **同源**静态托管，WS 也连同源（`connect-src 'self' ws:`） |
| 32 | `packages/runtime/src/services/file-service.ts:204-230` | runtime `file.read`：路径必须落在 session cwd 下（`out_of_cwd` 守门）；产物目录 `<dataDir>/ext-sessions/<sid>/artifacts/` 在 cwd 外，**不可达**。runtime 侧没有任何读产物的 RPC |

---

## 2. 约束清单

| # | 约束 | 来源 | 对方案的影响 |
|---|---|---|---|
| K1 | **父文档 CSP `script-src 'self'`**（桌面 `index.html:37`，移动 `index.html:20` 同）不可放宽 unsafe-inline（XSS 第二道防线，`check_csp_compatibility.py` 文件头注释与 `index.html` 注释明言） | 现行裁决 | srcdoc / blob: / data: 文档继承父 CSP（CSP3 本地 scheme 继承；本次探针实证：srcdoc 内联脚本与事件处理器 ×3 被拦；blob: 放行 frame-src 后同样 ×3 被拦）。产物脚本要跑，iframe 文档必须从 URL 加载并由响应头给 CSP |
| K2 | **父文档 `frame-src 'self' local-file:`**（桌面） | ADR-0118 配套② | iframe 只能指向应用自身或 `local-file://`。要指 `http://127.0.0.1:<port>` 需加 `http://127.0.0.1:*`；要指远端 `http://<host>` 不可行（静态 meta 无法按远端动态收窄） |
| K3 | **移动壳 CSP 无 frame-src** → 回退 `'self'` | `mobile-renderer/index.html:20` | 同源 HTTP 端点**无需改 CSP**；非同源（远端 host）会被拦 |
| K4 | `check_csp_compatibility.py:61-65` 只查 `WebAssembly.` / `eval(` / `new Function(` 与 script-src 的一致性 | `.githooks/` | 对 iframe / worker / blob 无判定；方案里不引入这三类 API 即零影响 |
| K5 | **sandbox = `allow-scripts` 单权限**，不透明源 | `HtmlPreviewInline.vue:139`；ADR-0118 配套② | 任何方案都保持不变。不透明源下：`contentDocument` 不可读、`'self'` 在文档 CSP 里恒不匹配、cookie 按 SameSite 规则大概率不发（沙箱帧被视为跨站）→ **端点鉴权不能靠 cookie** |
| K6 | **文档级 CSP 由响应头下发**（`PREVIEW_DOCUMENT_CSP`） | `local-file-response.ts:26-27` | 新端点必须同样下发；`script-src` 的子资源源必须与端点 origin 对应——若 iframe 从 `http://host:port/...` 加载，CSP 里的 `local-file:` 要换成该精确 origin（不能用 `http:` 泛源，否则产物可向任意外站拉脚本，破坏「连不出网络」） |
| K7 | **白名单 = main 信任域的准入判定点，renderer 不是输入方** | ADR-0118 决策 ①②，`local-file-prefixes.ts` 文件头 | 为什么不用 `file://`：① renderer 若能直接读 `file://`，一次注入 = 全盘可读；白名单给 main 一个策略执行点（前缀集、禁 `~` 本身、打包态剔除 cwd）；② 协议 handler 能统一做 `~` 展开、百分号解码、`..` 折叠、响应头装饰（no-store + CSP）；③ 存在性探测面收口（越界不触 fs）。读 / 预检 IPC 进一步收窄到产物子树，因为入参是模型生成的文本 |
| K8 | **ADR-0118 决策 3：不新增 runtime 文件 RPC**，理由「白名单成员资格只在 main 信任域可见，runtime cwd 守门看不见白名单，两处预检两套语义」 | `decisions.md:613` | 远程 / 移动场景下文件系统归 runtime，谓词**必须**在 runtime 侧执行。消解「两套语义」的办法是同一函数被两侧调用（谓词上提到 shared），不是维持 main 独占——这构成对决策 3 的修订，需登记 ADR |
| K9 | 产物目录归属：`<dataDir>/ext-sessions/<sid>/artifacts/`（`paths.ts:533` `getSessionArtifactsDir`，sessionId 过 `assertPiSessionId`），删会话 = `<root>/<sid>/` 整树软删 | ADR-0151（`decisions.md:921`） | 新端点 / RPC 的准入只需按前缀判定，不需要自己的清理逻辑；runtime 侧用 `isPiSessionId` 过滤一级目录与 main 现状一致。树内遍历遇非法 sessionId 跳过 |
| K10 | **ADR-0097 拉为主**：查询必须返回当前真值，禁推送补偿 / 轮询 | `decisions.md:390` | 预检与读取都是按需拉取；「刷新」= 重新拉取 + `?r=n` 重导航；上游断连 = 显式失败（`upstream_unavailable` 信封已有）。不得为「远端是否就绪」加轮询 |
| K11 | **ADR-0190 时间判死禁令**：白名单①远程网络调用超时 | AGENTS.md | main 转发到远端端点的 `net.fetch` 可带超时（远程 http）；不得加任何「等 N 秒判远端死」的状态机 |
| K12 | WS 单帧上限 `MAX_WS_PAYLOAD_BYTES` = 16 MiB（`constants.ts:166`），三处 ws server/client 同标尺 | 常量 | WS 字节通道方案的硬上限（base64 后有效约 12 MiB）；HTTP 端点无此限制 |
| K13 | nonce 信任槽机制（`markdown-sanitize.ts`）只用于把 **占位 div** 带过 DOMPurify；产物 HTML 本体从不进父文档 DOM | `markdown.ts:237`、`MarkdownRenderer.vue:47` | 所有方案下 sanitize / nonce **零改动**；产物字节只进 iframe |
| K14 | `taste-lint no-outbound-without-session-id`：`reply` 通道不查 sessionId | 规则文件头 | 新 RPC 的 reply 不需 sessionId；若走 `publish` 则必须带 |
| K15 | 新 RPC 必须四处登记：`protocol.ts` 类型与 `CLIENT_MESSAGE_TYPES`、handler `handles`、`server-routes`、`route-coverage.test.ts` | `packages/runtime/test/route-coverage.test.ts` 文件头 | 漏一处即路由层 `unknown_type` |
| K16 | C-build-06：禁 iframe 仅对「嵌入第三方远程网页」成立；本地 HTML 经应用自有协议服务的 sandbox iframe 不在禁用范围 | `constraints.json` C-build-06 | 桌面远程沿用 `local-file://` 命中豁免；移动端 iframe 指向自家 runtime 端点，属于「应用自有服务」同理，但需在 ADR 登记里补一句 |

---

## 3. 方案对比

评估维度：脚本执行与相对子资源、消息体积、断连行为、ADR-0097 对齐、CSP 改动、改动面、风险。

### a) WS 字节通道：RPC 读 HTML 源码 → 前端 Blob / objectURL 或 srcdoc 喂 iframe

| 维度 | 评估 |
|---|---|
| 脚本执行 | **死**。srcdoc / blob: 文档继承父 CSP，`script-src 'self'` 拦内联脚本与事件处理器（探针实证；ADR-0118 依据③已否决）。blob: 还需先给父 CSP 加 `frame-src blob:` |
| 相对子资源 | **死**。无基准地址（srcdoc 以父页为基准 → 解析到应用包内；blob: 以 blob URL 为基准 → 解析失败）。要救只能注入 `<base href>`（改写用户产物）并且仍需要一个端点来服务子资源 |
| 消息体积 | base64 膨胀 4/3，单帧 ≤ 16 MiB |
| 断连行为 | 已加载内容留在内存可继续交互；刷新时 RPC 显式失败 |
| ADR-0097 | 拉取，对齐 |
| 改动面 | runtime 2 RPC + ui 容器改 src 构造 + 两壳 deps |
| 风险 | 能力死 = 核心价值（交互式产物）消失 |
| **结论** | **不采用** |

变体 a′）：WS 读 → IPC 交 main 写入本地缓存文件 → iframe 仍指 `local-file://<缓存路径>`。脚本能跑、CSP 不改，但：相对子资源断（缓存目录里没有邻居文件）、每次刷新写盘、缓存一致性靠重写、白名单要新增一个「由模型文本决定内容」的缓存目录（renderer 事实上成为白名单输入方，违背 ADR-0118 决策②精神）。**只配作过渡，不推荐。**

### b) 代理 HTTP 端点：`LocalProxyServer` 加 `/artifact?...`，iframe src 指 `http://127.0.0.1:<port>`

| 维度 | 评估 |
|---|---|
| 脚本执行 | 可行：iframe 从 URL 加载，响应头下发 CSP |
| 相对子资源 | 端点做成路径式（`/artifacts/<绝对路径>`）即可；查询串式（`?path=`）不行（相对解析丢查询串） |
| 消息体积 | HTTP 流式，无帧上限 |
| 断连行为 | 代理无上游 → 返回可读错误文档 |
| ADR-0097 | 对齐 |
| CSP 改动 | **必须**：桌面 `frame-src` 加 `http://127.0.0.1:*`（回环任意端口，任何本机进程的 HTTP 口都可被嵌——面很窄但非零） |
| 改动面 | 代理新增 HTTP 面（推翻 `proxy-server.ts:120-124`「不暴露 HTTP 口」的显式决定）+ main 需要向远端取字节（WS RPC 客户端或反向代理到远端 HTTP 端点）+ ui 容器 src 构造按模式切换 |
| 风险 | 多了一层 main 转发代码却只是为了改 iframe 的 URL 形态；移动端仍需 runtime 自己的端点，端点代码必然要写 |
| **结论** | 比 c 多、比 b″ 多，**不推荐** |

### c) runtime 侧产物 HTTP 端点：`/artifacts/...` 直接服务 artifacts

| 维度 | 评估 |
|---|---|
| 脚本执行 | 可行（响应头 CSP） |
| 相对子资源 | 路径式端点天然支持 |
| 消息体积 | 流式，无帧上限 |
| 断连行为 | runtime 不可达 = 页面自身也断了（移动端同源）；iframe 显示浏览器错误页 |
| ADR-0097 | 对齐（按需 GET） |
| CSP 改动 | **移动端零改动**（同源，`default-src 'self'` 覆盖）。**桌面远程不可用**：iframe 要指 `http://<远端 host>:<port>`，静态 CSP meta 无法按远端收窄 |
| 暴露面与鉴权 | runtime HTTP 面在远程访问开态绑 `0.0.0.0`，`/health` 与移动壳静态资源**无鉴权**（现状）。产物是用户内容，端点**必须鉴权**。cookie 不可靠（K5：沙箱帧跨站不发 cookie；http 非 Secure 下 `SameSite=None` 被拒）；查询串 token 不会被相对子资源继承。可行解：**路径前缀票据** `/artifacts/<ticket>/<绝对路径>`——票据经已鉴权 WS 下发（或两端按 remote token 派生），相对解析保留路径前缀；票据生命周期绑定 remote token（轮换即失效），无需时钟 |
| 改动面 | runtime 新模块（谓词 + 端点 + 2 RPC）+ ui 容器 src 经 deps + 移动壳 deps |
| 风险 | 新增 LAN 暴露面（用票据封）；runtime 需要内容级 CSP 的构造逻辑（现只在 main） |
| **结论** | **作为唯一数据面采用**（移动端直接用；桌面远程经 b″ 接入） |

### b″) `local-file` 协议 handler 远程转发（c 的桌面适配器，非独立方案）

远程模式下 `protocol.handle('local-file')`（`main.ts:492`）对非应用本地前缀的请求，用 `net.fetch` 转发到远端端点 `http://<host>:<port>/artifacts/<ticket>/<绝对路径>`，响应回给 handler 再经 `decorateLocalFileResponse`。

| 维度 | 评估 |
|---|---|
| 脚本执行 / 相对子资源 | 与桌面本地完全一致（浏览器视角全是 `local-file:`，`PREVIEW_DOCUMENT_CSP` 一字不改） |
| CSP 改动 | **零**（`frame-src 'self' local-file:` 已覆盖） |
| 容器 / deps | iframe src 构造零改动；只有预检与源码态需要改走 RPC |
| main 新代码 | 一个端口（远程产物源：host:port + 票据）+ handler 内分支 + 一种新错误文档（远端未就绪） |
| 风险 | 远程模式下「哪些路径转发」的路由规则要定（§5 第 3 项）；远端不可达时 `net.fetch` 超时（白名单①） |
| **结论** | **桌面远程采用** |

### d) 扩展 local-file 白名单：把远程路径注册进白名单

白名单是**本地磁盘的准入判定**，不是字节传输。把一个远端绝对路径字符串加进本地前缀集，本地磁盘上并没有这个文件，结果是 `not_found`；要让它「工作」只能把远端文件镜像到本地某个目录再把该目录加进白名单——这就是 a′，并且：① 镜像目录的内容由模型文本决定，白名单成员由 renderer 行为间接决定（ADR-0118 决策②否决的形态变体）；② 若有人为了省事直接放行 `~` 或更宽的前缀来「覆盖远端路径」，白名单塌缩成全盘（`local-file-prefixes.ts` 文件头与 D2a 守护的不变量）。**不安全且不解决问题，不采用。**

### 对比表（横向）

| | a WS→srcdoc/blob | a′ WS→本地缓存 | b 代理 HTTP 端点 | c runtime 端点 | b″ local-file 转发（桌面远程） |
|---|---|---|---|---|---|
| 产物脚本可执行 | 否 | 是 | 是 | 是 | 是 |
| 相对子资源 | 否 | 否 | 是 | 是 | 是 |
| 体积上限 | 16 MiB 帧 | 16 MiB 帧 | 无 | 无 | 无 |
| 桌面 CSP 改动 | blob: 需加 frame-src | 零 | 加 `http://127.0.0.1:*` | 不可用（远端 host） | **零** |
| 移动 CSP 改动 | 需加 frame-src | 不可用（无 Electron） | 不可用 | **零**（同源） | 不适用 |
| 鉴权 | WS token | WS token + IPC | 回环即边界 | 需票据 | WS token + 票据 |
| ADR-0097 | 对齐 | 对齐 | 对齐 | 对齐 | 对齐 |
| 新增暴露面 | 无 | 本地写盘 | 本机 HTTP 口 | LAN 端点（票据封） | 无 |
| 改动面 | 中 | 中 | 大 | 中 | 小 |
| 结论 | 否决 | 过渡 | 否决 | **采用** | **采用** |

---

## 4. 推荐结论与分阶段落地

### 4.1 目标架构（一句话）

**runtime 持有「产物读面」的唯一定义：同一准入函数（白名单构造 + servable 谓词，从 main 上提到 shared）同时服务两个 RPC（`file.artifactStat` / `file.artifactRead`）与一个带票据的 HTTP 端点；移动端 iframe 直连端点，桌面远程由 main 的 `local-file` handler 转发到端点。**

数据流：
- 移动端：`HtmlPreviewInline` → `deps.artifactUrlOf(path)` → `http://<同源>/artifacts/<ticket>/<abs>` → runtime 端点（票据 → 谓词 → 读 → 响应头 CSP）。
- 桌面远程：iframe src 不变 `local-file://<abs>?r=n` → main handler → 远程模式分支 → `net.fetch(http://<远端>/artifacts/<ticket>/<abs>)` → 装饰响应 → iframe。预检 / 源码态 → renderer 直连 RPC（经既有透传代理，零 main 改动）。
- 桌面本地：全部不变。

### 4.2 分阶段

**阶段 0：共用底座（runtime + shared）**
1. `apps/electron/main/utils/local-file-prefixes.ts` 的纯函数（`computeLocalFilePrefixes` / `isPathInAllowedPrefixes` / `computeLocalFileReadPrefixes` / `isPathUnderSessionTmp` / `collectSessionTmpEncodeCwdDirs` / `probeLocalFileServable` / `readLocalFileContent`）上提到 `packages/shared/src/local-file-prefixes.ts`，新增子路径导出 `"./local-file-prefixes"`；main 侧文件改为 re-export 薄壳（调用方 `local-file-handlers.ts`、`main.ts` import 路径不变或一并改）。模块本身只依赖 node 内建模块 + `@taiji/shared/paths`，上提无阻碍。
2. `apps/electron/main/gateway/local-file-response.ts` 的 `PREVIEW_DOCUMENT_CSP` / `decorateLocalFileResponse` / 错误文档上提到同处（runtime 端点复用）。
3. runtime 新增 `services/artifact/artifact-service.ts`：`stat(absPath)` 与 `read(absPath)`，准入 = 产物子树（按现存会话枚举）∪ 会话项目 `.tmp/`——与 main 读 / 预检 IPC 同一函数、同一前缀集（**不含**全量白名单的 `~/Documents` 等成员——理由同 ADR-0118 3c：入参是模型文本）。
4. runtime 新增 RPC `file.artifactStat { path }` → `{ servable, reason?, size? }`、`file.artifactRead { path }` → `{ ok, content, truncated } | { ok:false, reason }`（payload 形状与 `LocalFileServableResult` / `LocalFileReadResult` 同构，前端容器零适配）。四处登记（K15）。
5. runtime 新增 `infra/artifact-http.ts`：路径式端点 `/artifacts/<ticket>/<abs-path>`；票据校验 → 同谓词 → 流式回包 + `Cache-Control: no-store` + `.html/.htm` 内容级 CSP（`script-src`/`style-src`/`img-src`/`media-src` 的 `local-file:` 位置换成端点自身 origin，从请求 `Host` 头派生——不用 `http:` 泛源）。注入 `ConnectionManagerOptions.artifactHandler`，在 `connection-manager.ts:321-333` 分派链里加一支；`index.ts` / `remote-access-wiring.ts` 装配。
6. ADR 登记：ADR-0118 增补「谓词上提到 shared；runtime 侧 RPC 与端点的准入 = 同一函数」；C-build-06 备注「移动壳 iframe 指向应用自有 runtime 端点，同属豁免」。

**阶段 1：移动端**
1. `packages/ui/src/features/chat/chat-view-deps.ts`：新增可选 `artifactUrlOf?: (absPath, revision) => string`（缺省 = `buildLocalFileUrl`，桌面路径字节不变）。`probeArtifact` / `readArtifact` 契约不变。
2. `HtmlPreviewInline.vue:320-323`：`iframeSrc = deps.artifactUrlOf?.(path, revision) ?? buildLocalFileUrl(path, revision)`。
3. `MobileMessageStream.vue:89-135`：补 `probeArtifact` / `readArtifact`（→ core api 两个 RPC）与 `artifactUrlOf`（→ `/artifacts/<ticket>/<encodePath>?r=<n>`，票据经 RPC `artifact.ticket` 取一次，随 WS 重连重取——事件驱动）。
4. 结果：静默白框变成「可预览」或「显式降级」。

**阶段 2：桌面远程**
1. `useChatViewDeps.ts:267-278`：读 `useRemoteLinkStore().status.phase`，`connected | reconnecting` 时 `probeArtifact` / `readArtifact` 改走两个 RPC（经透传代理；上游未就绪时拿到 `upstream_unavailable` → 容器既有「通道异常 → skipped / 错误占位 + 重试」路径）。
2. `apps/electron/main/gateway/remote-artifact-source.ts`（新）：端口 `{ active: boolean; host; port; ticket }`，由 `RemoteLinkController` 在 connected 时填充、断开时清空；票据按 remote token 派生（controller 持 token，keychain）。
3. `main.ts:492-516`：handler 注入该端口；远程模式下请求路径不在应用本地前缀（appPath / tmpdir）内 → 转发；转发失败回新增错误文档「远程连接未就绪」。`net.fetch` 带超时（白名单①）。
4. `local-file-response.ts`：新增 `remote_unready` 错误文档。

### 4.3 文件级清单

新增：
- `packages/shared/src/local-file-prefixes.ts`（上提）
- `packages/shared/src/local-file-response.ts`（上提 CSP 常量与装饰器）
- `packages/runtime/src/services/artifact/artifact-service.ts`
- `packages/runtime/src/infra/artifact-http.ts`
- `packages/runtime/src/transport/artifact-message-handler.ts`（或并入 `file-message-handler.ts`）
- `apps/electron/main/gateway/remote-artifact-source.ts`
- 测试：`packages/runtime/src/services/artifact/__tests__/*.test.ts`、`infra/__tests__/artifact-http.test.ts`、`apps/electron/main/test/remote-artifact-source.test.ts`、ui `HtmlPreviewInline` 的 `artifactUrlOf` 用例、`MobileMessageStream` deps 用例、`useChatViewDeps.test.ts` 远程分支

修改：
- `packages/shared/package.json`（exports 两个子路径）、`packages/shared/src/protocol.ts`（2 RPC + 票据 RPC）
- `packages/core/src/transport/api/domains/file.ts`（RPC 封装）
- `packages/runtime/src/transport/connection-manager.ts:321-333`、`server-routes.ts`、`index.ts`、`infra/remote-access-wiring.ts`、`test/route-coverage.test.ts`
- `apps/electron/main/utils/local-file-prefixes.ts` → 薄壳；`gateway/local-file-handlers.ts` import 调整；`gateway/local-file-response.ts` → 薄壳 + 新错误文档；`main.ts:492-516`；`remote-link/controller.ts`（暴露 target / 派生票据）
- `packages/ui/src/features/chat/chat-view-deps.ts`、`HtmlPreviewInline.vue:320`
- `packages/mobile-renderer/src/views/MobileMessageStream.vue:89-135`
- `packages/renderer/src/composables/panel/useChatViewDeps.ts:267-278`
- `docs/adr/decisions.md`（ADR-0118 增补）、`docs/constraints.json`（C-build-06 备注）、`docs/testing/e2e-map.json`（新文件登记，pre-commit `--staged` 会拦）
- `packages/shared/src/index.ts:395` 一带的类型注释同步

不改动：`packages/renderer/index.html`、`packages/mobile-renderer/index.html`、`markdown-sanitize.ts`、`markdown.ts`、`MarkdownRenderer.vue`、`HtmlPreviewInline.vue` 的 sandbox 属性、`LocalProxyServer`。

---

## 5. 待裁决项

1. **桌面远程的预检 / 源码态走哪条路**：renderer 直连 RPC（推荐：零 main 改动，与移动端同一条路）vs main 代理两条 IPC（renderer 零改动，但 main 多一层转发，且要处理「两端用户名相同时远端路径命中本地白名单」的路由歧义）。
2. **票据形态**：RPC 下发 + 服务端集合（事件驱动：WS 断开即撤销）vs 两端按 remote token 派生（无状态，轮换即失效，main 可离线派生）。推荐派生：少一份状态，生命周期与 token 对齐。
3. **远程模式下 `local-file` 的路由规则**：全部转发（简单，远端谓词把关）vs 应用本地前缀（appPath / tmpdir）例外（导出截图等本机临时文件仍可显示）。推荐例外版。
4. **产物大小上限**：端点走 HTTP 无帧限制；源码态沿 1 MiB 截断；HTML 本体与子资源是否设上限（建议 16 MiB，与 WS 标尺对齐，超出显式 413）。
5. **同族缺口是否一并修**：移动端 / 远程模式下 markdown 相对图片（`markdown-sanitize.ts:143-152` → `local-file://`）同样断；端点建成后可用 `resourceBaseDir → 端点 URL` 的映射复用修复，但超出本任务范围。

## 6. 未核实项

- Electron 打包态下 `file://` 父页的沙箱 iframe 经 `net.fetch(http://...)` 转发：`protocol.handle` + `net.fetch` 是标准能力，未在 Electron 真机实测。
- 移动端沙箱 iframe 的 cookie 行为判断依据 Chromium SameSite 规则推断（不透明源 → 跨站），未实测；因推荐票据方案，不影响结论。
- 探针脚本：`/tmp/html-preview-csp-probe/probe.cjs`（srcdoc / blob: / 同源 http 三形态）与 `probe-blob.cjs`（blob: 放行 frame-src 后的继承验证），Chromium 1228，一次性产物。
