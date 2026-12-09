# 设计：远程连接页合并 + 服务端凭据 + 局域网发现（desktop-remote-connect M2）

状态：设计提案，待用户裁决（原型见 `docs/remote-connect/baseline/taiji-remote-server-settings-prototype.html`）。

## 结论

五项需求全部可做，无阻塞项：

| 需求 | 可行性 | 改动面 | 关键约束 |
|---|---|---|---|
| 服务端可见 / 可复制 token 与连接串 | 可做，纯 renderer + 复用现有 IPC | 设置页 | token 不出 main 的边界不变（复制动作在 main 侧完成） |
| 用户名 + 密码凭据（替代随机 token 日常使用） | 可做，协议一处分支 | runtime auth 分支 + main 写侧 + shared 契约 + 客户端 | 向后兼容：`{token}` 帧形态不变，移动壳与 core 零改动 |
| 服务端轮换用户名密码 | 可做，无新机制 | 同上 | 与 token 轮换同语义：写文件即生效、存量连接不踢 |
| 局域网自动发现 | 可做，零新依赖、零新监听 | main 探针 + `/health` 响应体扩展 + 设置页 | 用户触发一次性扫描，无周期广播 / 轮询（ADR-0190 / ADR-0122） |
| 两个设置页合并 | 可做，纯 renderer | 导航槽位 / SettingsModal / locale / 两组件降级为 section | IPC 面零变化 |

页面合并是用户裁决：「远程访问」（本机当服务器、面向手机扫码）与「远程主机」（本机当客户端、面向桌面互连）的二分是实现层语义漏进导航，合并为一页「远程连接」。

## 1. 页面合并

### 1.1 现状

导航「连接」分组下两项：`remote-access`（远程访问：开关 / 连接入口 / Tailscale）与 `remote-link`（远程主机：主机列表 / 添加主机 / 安全说明），见 `packages/renderer/src/lib/content-slots.ts` 与 `packages/renderer/src/components/settings/SettingsModal.vue`。

### 1.2 合并后结构

```
设置 · 远程连接（单导航项，view id = remote-access）
├─ 卡 1  允许其他设备连接本机       开关（关态只留开关一行）
│        开态展开：
│          本机身份   设备名（hostname，只读）· 登录用户名（显示 + 修改）· 密码（已设置 ●●●● / 未设置 → 设置）
│          访问令牌   折叠显示 + 复制（说明：手机扫码 / 链接仍用此令牌）
│          复制连接串 下拉：含令牌（桌面客户端粘贴即连）/ 仅地址 + 用户名（串内无秘密，客户端只问密码）
│          手机访问   地址 Select（LAN / Tailscale）+ 二维码 + 复制链接 + 防火墙提示（原连接入口卡整体迁入）
├─ 卡 2  连接其他主机               扫描局域网（按钮，结果内联展开）/ 粘贴连接串 / 手动输入
├─ 卡 3  已保存的主机               名称 · 地址 · 凭据类型（用户名 zsw / 令牌）· 最后连接 · 连接 / 编辑 / 移除
└─ 卡 4  跨网络与安全               Tailscale 指引 + 安全说明（持令牌或密码 = 完全控制权；密码请勿与其他服务复用）
```

### 1.3 改动面（纯 renderer）

- `content-slots.ts`：`remote-access` 与 `remote-link` 两槽位收成一个，label「远程连接」。
- `SettingsModal.vue`：view 分支收口；`NEW_SECTION_KEYS` 去掉 `remote-link`。
- `packages/ui/src/locale/{zh-CN,en-US}/settings.ts`：`remoteAccess` 与 `remoteLink` 两组键合并为 `remoteConnection`，跑 `check_i18n_locale_sync.py`。
- 现有 `RemoteAccessPage.vue` 与 `RemoteLinkPage.vue` 降级为 section 组件（`ServerSection.vue` / `ClientSection.vue`），由新的 `RemoteConnectionPage.vue` 组合；各 section 的 IPC 调用与状态机不动。
- 侧栏「远程主机」分组、连接状态条、连接对话框（全局复用）不动。

## 2. 服务端：本机身份卡

### 2.1 令牌可见 + 复制连接串

现状：令牌只以 `http://<ip>:<port>/?token=<token>` 长链接 + 二维码形态出现，面向手机浏览器；没有面向桌面客户端的 `taiji-connect://` 串入口（M1 显式取舍，归 M2）。

改动：

- 本机身份卡新增「访问令牌」行：默认掩码（前 4 位 + …），点「显示」展开全文，旁置「复制」。`RemoteAccessInfo` 已含 `token`，无需新 IPC。
- 新增「复制连接串」：main 侧用 `formatConnectionString`（shared SSOT）拼接，地址候选取自 `RemoteAccessInfo.urls` 当前选中项（与二维码链接同源），复制动作经 `electron.clipboard`，与现有「复制链接」同一条 `useCopy` 通路。两种形态：
  - 含令牌：`taiji-connect://<host>:<port>/<token>`（现有格式，桌面客户端「粘贴连接串」一键填入）。
  - 仅地址 + 用户名：`taiji-connect://<host>:<port>/~<username>`（见 2.3），串内无秘密。

### 2.2 用户名 + 密码凭据

#### 数据

`remote-access.json` 新增可选字段（`@taiji/shared` 的 `RemoteAccessConfig` 扩展）：

```ts
credential?: {
  username: string          // [A-Za-z0-9_.-]{1,64}
  verifier: string          // base64(PBKDF2-HMAC-SHA256(password, salt, iterations))
  salt: string              // base64(16 字节随机)
  algo: 'pbkdf2-sha256'
  iterations: number        // 登记在文件内，后续可按实测调整
}
```

- 密码不落盘、不回显，只存 verifier。`token` 字段保留（手机壳 `?token=` 链接、二维码、含令牌连接串全链路不变）。
- 写侧仍归 `apps/electron/main/remote-access/store.ts`（唯一写入方，原子写 + 0600）；新增 `setRemoteAccessCredential(username, password)` 与 `clearRemoteAccessCredential()`，与 `rotateRemoteAccessToken` 同族。
- 文件权限与原子性不变；`isValidRemoteAccessConfig` 对 `credential` 做结构校验（缺字段或不合法 → 视为未设置，不拒绝整个文件）。

#### 协议（向后兼容）

auth 首帧 payload 成为判别联合：

| 形态 | payload | server 处理 |
|---|---|---|
| 令牌（现有） | `{ token }` | `isAcceptedToken`：spawn token ∪ 热读 remote token，不变 |
| 用户名密码（新增） | `{ username, password }` | 热读 `credential`：`username` 相等且 `pbkdf2(password, salt, iterations)` 与 `verifier` 做 `timingSafeEqual` |
| 两者皆无 | — | `bad_token` 拒绝 |

落点：`packages/runtime/src/transport/connection-manager.ts` 的 `handleUnauthedMessage`，按 payload 字段形态分流（有 `token` 走原路径，有 `username` + `password` 走新路径），其余分支、`rejectAuth` 关连接语义、hostInfo 回传、版本协商全部不变。

- PBKDF2 用异步版（libuv 线程池），不阻塞 runtime 事件循环；iterations 初值取 10 万量级（约 50 ms / 次，未实测），每次握手一次——握手是低频事件。
- 热读语义与 token 一致：每次握手读文件 → 设置 / 修改凭据对新连接即时生效，存量已认证连接不踢（与 D2 对 token 轮换的判定相同）。
- 客户端：`apps/electron/main/remote-link/handshake.ts` 按凭据形态发不同 payload；移动壳（`packages/mobile-renderer` → core `use-connection`）继续发 `{token}`，core 零改动。
- `protocol.ts` 的 `ClientMessageMap['auth']` 类型扩为判别联合，注释写明两种形态的分流规则。

#### 轮换

「修改用户名密码」= `setRemoteAccessCredential(newUsername, newPassword)` 重写文件，不需要单独机制。同一入口覆盖：首次设置、改用户名、改密码、清除（清除后桌面客户端只能用令牌）。

#### 取舍

- 为什么不「把密码当 token」：① 用户名要有归属——发现结果里显示「用户名 zsw」、连接确认页显示「以 zsw 身份连接」；② 密码不回显、只存 verifier 是标准卫生（用户复用密码时，文件泄露不连带其他服务）；③ `REMOTE_TOKEN_HEX64` 判据被连接串解析、客户端校验、移动壳三处复用，放宽会分叉。
- 为什么不存明文密码：与 `token` 明文存储相比，verifier 多防的正是「密码复用」这一场景；代价只是一次 PBKDF2。
- 安全口径变化（UI 必须说明）：令牌是 256 bit 随机值不可猜；人设密码可被在线猜解。缓解：密码最短 8 位；`rejectAuth` 已是关连接，每次猜解 = 一次完整 TCP + WS 握手 + PBKDF2；「已连接设备」可见。不加时间型限速（ADR-0190）。
- 不做多用户：单凭据，YAGNI。
- 不做 PAKE / SRP：设计文档已把配对协议归 M4；局域网 + 明文 WS 下 PAKE 不改变威胁模型。

### 2.3 连接串无密形态

`taiji-connect://<host>:<port>/~<username>`：路径段以 `~` 起头 = 用户名形态，`~` 不在 hex64 字符集内，与令牌形态无歧义。`parseConnectionString` 返回类型扩为判别联合 `{ host, port, token } | { host, port, username }`；`formatConnectionString` 同步。客户端解析到用户名形态 → 预填地址与用户名，只问密码。

## 3. 客户端：局域网发现

### 3.1 机制

- 入口：「连接其他主机」卡「扫描局域网」按钮（一次性，用户触发；可选「打开此页时自动扫描」开关，默认关）。
- 执行：Electron main（renderer 不出网，CSP 零改动）。从 `os.networkInterfaces()` 取 IPv4 非回环地址与 netmask，算出扫描范围（前缀长于 /22 时只扫本机所在 /24，UI 说明）；对每个 IP × 端口窗口 `[BASE_PORT + 自身 offset, +10)`（`port-discoverer.ts` 的 `getPortRange`，打包形态 offset = 0，窗口 3210–3219）发 `GET /health`，并发上限 256，单次超时 300 ms，客户端 abort 控制返回。
- 耗时估算（未实测）：最差全超时约 2540 个探针 / 256 并发 × 0.3 s ≈ 3 s；实际多数 IP 立即 RST 或不可达，更快。结果渐进渲染（发现即显示），底部显示「已探测 N / M」。
- 优化（可选）：先只探每个 IP 的首选端口（与客户端自身端口相同），对有 TCP 响应（RST 也算）的主机再探其余 9 个端口——探针数从 2540 降到 254 + 在线主机 × 9。
- 扫描完成即停，无周期任务、无广播、无服务端新监听、无新防火墙提示（端口已在监听）。

### 3.2 `/health` 响应体扩展

`packages/runtime/src/transport/connection-manager.ts` 的 `/health` 分支，响应体从 `{ status, uptime }` 扩为：

```ts
{
  status: 'ok', uptime: number,
  app: 'taiji', hostname: string, appVersion: string, protocolVersion: number,
  authMethods: ('token' | 'password')[],   // password 仅在 credential 已设置时列出
  username?: string,                        // 仅 password 在列时回传，供客户端预填
}
```

- 不含任何秘密；hostname / appVersion / protocolVersion 与 `buildHostInfo` 同源（组合根注入的 hostEnvironment），不另造数据源。
- 仅在 `remoteAccess` 开态（0.0.0.0 绑定）回传扩展字段；关态 `/health` 仍只回 `{ status, uptime }`（本机 supervisor 探活口径不变）。
- `/health` 的既有消费方（supervisor 探活、`validate-runtime-bundle.sh`）只读 `status`，字段新增不影响。

### 3.3 为什么不用 mDNS / Bonjour

| | HTTP 探针（选定） | mDNS 通告（`_taiji._tcp`） |
|---|---|---|
| 新依赖 | 零（`node:http` / `node:os`） | main 新增 npm 包（bonjour-service 等） |
| 服务端 | `/health` 响应体扩展 | runtime 或 main 新增通告器，协议要求周期组播 |
| 防火墙 | 无新增提示（端口已监听） | 组播可能触发新提示；企业网常禁组播 |
| 跨子网 | 不跨 | 有 mDNS 反射器时可跨 |
| 结果延迟 | 秒级 | 亚秒级 |

探针在「无新依赖、无周期机制、与项目原则一致」上全胜；代价是不跨子网、秒级延迟。若实测 UX 不足，mDNS 作为后续增强，不改变本次数据契约（发现结果类型相同）。

### 3.4 局限（UI 说明）

- 不跨子网；非 /24 网络按 netmask 算范围，超大网段只扫本机 /24。
- 扫到本机自己时标「本机」且不可连接。
- dev 实例端口偏移与打包形态不同：扫自身窗口 + 缺省窗口（0 偏移）两段。

## 4. 客户端：凭据形态

### 4.1 契约（`packages/shared/src/remote-link.ts`）

```ts
export type RemoteCredential =
  | { kind: 'token'; token: string }                                  // 64 位 hex，判据不变
  | { kind: 'password'; username: string; password: string }

export interface RemoteHostRecord {
  id: string; name: string; host: string; port: number
  credential: RemoteCredential          // 原 token: string 字段替换
  lastConnectedAt?: number; createdAt: number
}

export type RemoteHostView = Omit<RemoteHostRecord, 'credential'> & {
  authKind: 'token' | 'password'        // 列表显示「令牌」/「用户名 zsw」
  username?: string
  connected?: boolean
}
```

- 存档 `remote-hosts.json` 已是整表 safeStorage 加密（`host-store.ts`），结构零变化；读侧版本号 +1，旧版本（`token` 字段）读入时映射为 `{ kind: 'token', token }`，不丢记录。
- `rl:connect` 直连入参与 `rl:hosts:save` 入参的 `token` 字段替换为 `credential` 判别联合；`validators.ts` 新增 `parseRemoteCredential`（username `[A-Za-z0-9_.-]{1,64}`、password 非空且 ≤ 256）。
- 新增 IPC `rl:discover`（invoke，入参可选 `{ signal }`，返回 `DiscoveredHost[]`：`{ host, port, hostname, appVersion, protocolVersion, authMethods, username?, isSelf }`）；preload 桥加 `rlDiscover`。常量登记 `ipc-channels.ts`。
- `RemoteLinkFailureKind` 不扩：`auth-rejected` 的 detail 文案按凭据形态分流（「用户名或密码错误，回服务器 设置 → 远程连接 核对或修改」/「令牌可能已轮换」）。

### 4.2 界面

- 连接对话框默认「用户名 + 密码」两字段；底部折叠入口「使用访问令牌」切到令牌形态（兼容旧 server 与手机链接里复制出来的 token）。
- 「连接其他主机」卡三入口：扫描局域网（内联展开结果列表，每行「连接」直接带地址 + 用户名进对话框）/ 粘贴连接串（两种形态都认）/ 手动输入。
- 已保存主机行显示凭据类型；编辑态密码留空 = 保留原值（与 token 既有语义一致，不回显）。

## 5. 改动面清单（按包）

| 包 / 目录 | 改动 |
|---|---|
| `packages/shared/src/remote-access.ts` | `RemoteAccessConfig.credential` 类型 + `isValidRemoteCredentialShape` + username / password 判据常量 |
| `packages/shared/src/remote-link.ts` | `RemoteCredential` 判别联合；`RemoteHostRecord.credential`；`RemoteHostView.authKind/username`；`parseConnectionString` / `formatConnectionString` 支持 `~username` 形态；`DiscoveredHost` 类型 |
| `packages/shared/src/protocol.ts` | `ClientMessageMap['auth']` 判别联合 |
| `packages/shared/src/ipc-channels.ts` | `RL_DISCOVER` |
| `apps/electron/main/remote-access/store.ts` | `setRemoteAccessCredential` / `clearRemoteAccessCredential` / verifier 校验（`node:crypto` pbkdf2，异步） |
| `apps/electron/main/gateway/*` | remote-access IPC 扩（设置凭据、返回 `credentialConfigured` / `username`）；`rl:discover` 处理器 |
| `apps/electron/main/remote-link/` | `validators.ts` 凭据收窄；`handshake.ts` 按形态发 payload；`host-store.ts` 版本 +1 与旧形态映射；新增 `lan-discovery.ts` 探针（纯函数：范围计算 / 并发调度可测） |
| `apps/electron/preload/preload.ts` | `rlDiscover`、remote-access 凭据方法 |
| `packages/runtime/src/transport/connection-manager.ts` | `handleUnauthedMessage` 分流；`/health` 扩展字段（开态） |
| `packages/runtime/src/infra/remote-access.ts` | `parseRemoteAccessCredential`（读侧 fail-closed，与 token 读侧同风格） |
| `packages/renderer/src/components/settings/` | 页面合并（§1.3）；本机身份卡；扫描区；对话框凭据形态 |
| `packages/renderer/src/composables/useRemoteLink.ts` | `discover()` |
| `packages/ui/src/locale/*/settings.ts` | 键合并与新增（双侧同步） |

禁改路径不变：`packages/renderer/index.html`（CSP）、`packages/core/src/`、`packages/mobile-renderer/`、`extensions/`。

## 6. 分期建议

| 期 | 内容 | 价值 | 依赖 |
|---|---|---|---|
| A | 页面合并 + 令牌可见 / 复制 + 复制连接串（含令牌形态） | 立刻解决「看不到 token 在哪」；纯 renderer，零协议变化 | 无 |
| B | 用户名 + 密码凭据（server 写侧 + auth 分流 + 客户端凭据形态 + 对话框）+ 无密连接串 | 解决「随机 token 不好复制」的根 | A |
| C | 局域网发现（`/health` 扩展 + main 探针 + 扫描区 UI） | 「填个密码就能连」 | B（发现结果回传用户名依赖 B 的 credential） |

A 期可独立交付；B、C 各自是一个 PR。

## 7. 待裁决项

1. 密码强度策略：最短 8 位（建议）还是更严？是否要求含字母 + 数字？
2. 设置密码后是否隐藏令牌（只留「显示」入口）：建议保留可显示——手机扫码仍依赖它。
3. 局域网扫描默认触发：按钮（建议）还是打开页面自动扫一次？
4. PBKDF2 iterations 初值：10 万（建议，约 50 ms / 次异步）还是 OWASP 推荐的 60 万（约 300 ms / 次）？
5. 移动壳登录视图是否也接受用户名密码（当前仍走令牌，不在本次范围）。

## 8. 原型

`docs/remote-connect/baseline/taiji-remote-server-settings-prototype.html`，六屏：

1. 远程连接页 · 默认态（服务端关；连接其他主机三入口；已保存主机）
2. 远程连接页 · 服务端开态（本机身份卡完整：令牌折叠、复制连接串、手机入口）
3. 设置 / 修改用户名密码弹窗
4. 局域网扫描结果（内联展开，含「本机」标记与不兼容版本项）
5. 连接对话框 · 用户名 + 密码形态
6. 连接对话框 · 令牌形态（兼容入口）
