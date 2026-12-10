# 设计：远程连接设置页（desktop-remote-connect M2）

状态：设计已按用户裁决收敛，待实现。交互原型四屏：`docs/remote-connect/baseline/taiji-remote-server-settings-prototype.html`。

## 1. 目标

| 项 | 裁决 | 解决的问题 |
|---|---|---|
| 设置页合并 | 「远程访问」（本机当服务器）+「远程主机」（本机当客户端）→ 一页「远程连接」 | token 在哪找不到：它藏在另一页里；server / client 二分是实现层语义，不该漏进导航 |
| 凭据 | 维持 token，不做用户名密码 | 「随机 token 不好复制」用「服务端一键复制连接串 + 客户端粘贴即连」解决 |
| 令牌可见 | 默认掩码，「显示」展开，「复制连接串」复制全串 | 桌面版启动后看不到 token |
| 地址候选 | 保留多网卡 / Tailscale 自动识别的地址下拉，驱动连接串与手机链接 | 多网卡与 Tailscale 并存时要能选 |
| 开关免重启 | 开 / 关远程访问即时生效，不重启 runtime | 开关只是一个监听地址的切换，重启不合理 |
| 局域网扫描 | 做。用户触发一次性探测，结果列在「连接其他主机」 | 省掉「知道对方地址」 |
| 页面形态 | 两张卡 + 页尾一行；零行说明；值是主角 | 之前五张卡三层说明太复杂 |

页面按「开发工具：密度高、装饰少」定位精简，实现时遵守 §2.2。

## 2. 页面（demo）

### 2.1 结构

```
设置 · 远程连接（单导航项，view id = remote-access）

┌ 允许其他设备连接本机                                [开关] ┐   关态只有这一行；开关即时生效
│  地址  [100.101.3.7:3210（Tailscale） ▾]  （选中 Tailscale 时行内提示使用前提） │   候选多于一个时出现
│  taiji-connect://<地址>/f3a9…c74f           显示  复制连接串    │
│  另一台电脑：设置 → 远程连接 → 粘贴                          │
│  手机访问  http://<地址>/?token=f3a9…c74f  复制链接 二维码 轮换令牌 │
│  （二维码按需展开）                                           │
└──────────────────────────────────────────────────────────────┘
┌ 连接其他主机                                                  ┐
│  [粘贴连接串  taiji-connect://…                    ] [连接]    │
│  手动填写 · 扫描局域网                                         │   扫描中此行变进度；完成后变「发现 N 台 · 重新扫描」
│  （扫描结果行：名字 · 地址 · 系统 · 版本  → 连接；本机不可连；不兼容标「需升级」）
│  已保存                                                        │   有扫描结果时才出现分组标签
│  mac-mini   192.168.1.23:3212 · 最后连接 今天 14:32   连接 ✎ 🗑 │
└──────────────────────────────────────────────────────────────┘
  持令牌等于完全控制对方 taiji，不要外传。跨网络时把地址换成 Tailscale 的 100.x。
```

### 2.2 精简原则（约束实现）

- 页面只做两件事，只有两张卡。开关放卡头；关态时卡 1 只有标题一行。开关即时生效，不弹「重启 runtime」确认。
- 不写行说明。保留两句：连接串下的「另一台电脑：设置 → 远程连接 → 粘贴」，与选中 Tailscale 候选时的行内使用前提提示。安全警示与跨网络提示合成页尾一行灰字。
- 值是主角：连接串、链接用等宽字体直接显示；不设「本机身份」「访问令牌」标签，不显示设备名。
- 地址下拉是连接串与手机链接的共同数据源，候选用现有 `RemoteAccessInfo.urls`（main 侧 `lan-addresses.ts` 枚举：Tailscale 按 CGNAT 段 `100.64.0.0/10` 自动识别排前，每网卡局域网 IPv4 排后），默认选首项；只有一个候选时不渲染下拉。
- 手机访问一行，二维码不默认展开。
- 已保存主机行只露「连接」；编辑 / 移除是灰色图标按钮，移除悬停才变红。
- 连接对话框不加「保存到主机」勾选框：连接过的主机自动进列表。
- 文案：短句，不用破折号串、不三连排比，按钮用真动词。

### 2.3 原型四屏

1. 默认态：卡 1 一行；卡 2 粘贴框 + 灰字链 + 已保存主机；页尾一行
2. 开启后：地址下拉驱动连接串与手机链接；连接串掩码 / 显示 / 复制；二维码按需展开
3. 局域网扫描：进度 → 结果行 → 「已保存」分组；本机与需升级两种不可连形态
4. 手动填写：地址 + 令牌两字段；粘贴连接串时预填、无地址框

## 3. 改动清单

### A1 页面合并与连接串（纯 renderer）

| 文件 | 改动 |
|---|---|
| `packages/renderer/src/lib/content-slots.ts` | `remote-access` 与 `remote-link` 两槽位收成一个，label「远程连接」 |
| `packages/renderer/src/components/settings/SettingsModal.vue` | view 分支收口；`NEW_SECTION_KEYS` 去掉 `remote-link` |
| `packages/renderer/src/components/settings/` | `RemoteAccessPage.vue` / `RemoteLinkPage.vue` 降级为 section（`ServerSection.vue` / `ClientSection.vue`），新 `RemoteConnectionPage.vue` 组合；按 §2.2 删文案、改布局 |
| `packages/ui/src/locale/{zh-CN,en-US}/settings.ts` | `remoteAccess` + `remoteLink` 合并为 `remoteConnection`，删「重启 runtime 生效」类文案；跑 `check_i18n_locale_sync.py` |

要点：

- 连接串 = `formatConnectionString({ host, port, token })`（shared 现有 SSOT）在 renderer 拼接，host / port 取地址下拉选中项，token 取 `RemoteAccessInfo.token`（本机 server token 本来就随 `RemoteAccessInfo` 进 renderer 供手机链接与二维码使用，不新增暴露面；「token 不出 main」约束针对客户端存档的对方 token，两者不同）。
- 复制走现有 `useCopy`。
- 侧栏「远程主机」分组、连接状态条、连接对话框不动；对话框令牌字段的来源指引改为「对方机器 设置 → 远程连接 里复制连接串，或点「显示」查看令牌」。

### A2 开关免重启（runtime 传输层 + main）

现状：开关处理器写文件后 `restartForConfigChange()`。根因是监听地址 `127.0.0.1 ↔ 0.0.0.0` 由启动参数 `--remote-access` 一次性决定。鉴权侧（`enabled` + token）本来就是每次握手热读，不需要重启。

探针已验证（Node 24 + ws 8.21）：`http.Server.close()` 只关监听 socket，已升级的 WS 连接全部存活；随即 `listen(port, '0.0.0.0')` 新连接可进入；换回 `127.0.0.1` 同理。本地 renderer 连接不受影响。打包 runtime 的 Node 版本需同口径复验一次。

| 文件 | 改动 |
|---|---|
| `packages/shared/src/protocol.ts` | 新增控制帧 `ClientMessageMap['runtime.remoteAccess']: { enabled: boolean }` 与回执 `'runtime.remoteAccess.ack': { ok: boolean; bound: 'lan' \| 'loopback'; detail?: string }`，登记 `CLIENT_MESSAGE_TYPES`，route-coverage 门禁按 `runtime.restart` 同款豁免 |
| `packages/shared/src/remote-link.ts` | 两个帧类型字面量常量（`satisfies` 锁定），与 `REMOTE_RESTART_FRAME_TYPE` 并列 |
| `packages/runtime/src/transport/connection-manager.ts` | 新增 `handleRuntimeRemoteAccess`（与 `handleRuntimeRestart` 同位、同为已认证连接才受理）：`server.close()` → `listen(port, enabled ? '0.0.0.0' : '127.0.0.1')` → 回 ack。关闭时先对 `clients` 中非回环连接 `close(1008)`（今天的重启隐式做了这件事，免重启后显式做）。鉴权、hostInfo、心跳零改动 |
| `packages/runtime/src/infra/remote-access-wiring.ts` | 手机壳静态 handler 的装配从「开态才有」改为「`--mobile-dist` 在场即建」，关态只是不绑 0.0.0.0 |
| `apps/electron/main/supervisor/process-control.ts` | `buildRemoteAccessSpawnArgs` 始终传 `--mobile-dist`；`--remote-access` 仍按开关传（决定启动期绑定地址） |
| `apps/electron/main/gateway/bridge-handlers.ts` | 开关处理器：写文件 → 经回环 WS 用 spawn token 发 `runtime.remoteAccess` → 等 ack；删 `restartForConfigChange` 调用。ack `ok:false` 按失败回写分派处置：`in-flight` / `reverted-to:` 恢复点击前开关值并抛错；其余（fatal / 帧不可达）回查 `/health` 绑定面——开态写开、关态写关，仍不可知按最严态（关）落盘并在错误消息显式标注（面板跟事实走）。runtime 未运行时只写文件（不变） |
| `apps/electron/main/remote-link/` 或 `gateway/` | 回环控制连接：复用 `handshake.ts` / `frames.ts` 的 WS 客户端与 auth 握手，一次性连接发帧等 ack 即关 |
| `packages/runtime/src/transport/__tests__/connection-manager-remote-link.test.ts` | 新增：换绑后老连接存活、新连接进入、关闭时非回环被踢、未认证帧丢弃 |

ADR-0190 / ADR-0122 合规：无定时器；换绑结果以 ack 为准，不做时间推测。

### B 局域网扫描（`/health` + main 探针 + UI）

| 文件 | 改动 |
|---|---|
| `packages/shared/src/remote-link.ts` | `DiscoveredHost { host, port, hostname, appVersion, protocolVersion, isSelf }` |
| `packages/shared/src/ipc-channels.ts` | `RL_DISCOVER` |
| `apps/electron/main/remote-link/lan-discovery.ts`（新） | 探针纯函数：范围计算（`os.networkInterfaces()` IPv4 非回环 + netmask，前缀长于 /22 只扫本机 /24）、并发调度（上限 256、单次超时 300 ms、可 abort）、响应判定（`app === 'taiji'`） |
| `apps/electron/main/gateway/` | `rl:discover` 处理器 |
| `apps/electron/preload/preload.ts` | `rlDiscover` |
| `packages/runtime/src/transport/connection-manager.ts` | `/health` 开态多回 `{ app: 'taiji', hostname, appVersion, protocolVersion }`；关态仍 `{ status, uptime }`。不含秘密；与 `buildHostInfo` 同源。既有消费方只读 `status` |
| `packages/renderer/src/composables/useRemoteLink.ts`、设置页 | `discover()`；卡 2 灰字链「扫描局域网」、进度行、结果行（点「连接」预填地址进对话框，令牌仍需从对方机器复制） |

端口窗口 = `port-discoverer.ts` 的 `getPortRange()`（打包形态 3210–3219）。最差全超时约 2540 探针 / 256 并发 × 0.3 s ≈ 3 s（未实测），结果渐进渲染。扫到自己标「本机」不可连；协议版本不等标「需升级」禁用连接。不用 mDNS：探针零新依赖、无周期组播、无防火墙新提示；代价是不跨子网。

## 4. 存储与契约小结

- `remote-access.json` 不加字段（用户名密码方案已否决）。token 轮换语义不变：写文件即生效，对新握手起旧 token 失效，已认证连接不踢。
- 新增 wire 面：`runtime.remoteAccess` / `runtime.remoteAccess.ack` 两个传输层控制帧；`/health` 开态扩展字段；`rl:discover` IPC 与 `DiscoveredHost`。
- 连接串格式不变：`taiji-connect://<host>:<port>/<token>`。
- 客户端存档 `remote-hosts.json` 不变。

## 5. 不做

- 用户名 + 密码凭据（用户裁决维持 token；PBKDF2 verifier + auth 帧判别联合方案留档于 git 历史，本文件不展开）。
- mDNS 通告、跨子网发现、已连接设备列表（`clients.list`）、多主机并行连接。
- 移动壳改动：手机端继续走 `?token=` 链接与二维码。

## 6. 验收要点

- A1：导航「连接」分组只剩「远程连接」；关态卡 1 一行；开态地址下拉切换时连接串与手机链接同步变化；「复制连接串」粘贴到另一台机器的对话框能直接连；locale 双侧 key 对齐。
- A2：开 / 关远程访问，本机会话列表无「重连中」闪烁、在途 turn 不中断；关后 LAN 客户端被踢、手机重连被拒；ack 失败按失败回写分派处置（冲突/回滚恢复点击前值，其余回查 `/health` 后跟事实落盘、不可知按最严态并显式标注）并有错误提示；单测覆盖换绑三态。
- B：扫描能列出同网段开着远程访问的 taiji（含本机标记与需升级标记）；未开启远程访问的机器不出现；扫描结束无残留定时器。
