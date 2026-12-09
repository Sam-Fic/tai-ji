# 设计：远程连接页合并 + 令牌可见与复制连接串 + 局域网扫描（desktop-remote-connect M2）

状态：设计已按用户裁决收敛（凭据维持 token；局域网扫描进范围；导航名「远程连接」），待实现。原型见 `docs/remote-connect/baseline/taiji-remote-server-settings-prototype.html`，四屏。

## 结论

| 需求 | 可行性 | 改动面 | 说明 |
|---|---|---|---|
| 两个设置页合并 | 可做，纯 renderer | 导航槽位 / SettingsModal / locale / 两组件降级为 section | 导航名「远程连接」；IPC 面零变化 |
| 服务端可见 / 可复制 token 与连接串 | 可做，纯 renderer | 设置页 | `RemoteAccessInfo` 已把本机 token 送进 renderer（手机链接与二维码依赖它），「复制连接串」用 shared 的 `formatConnectionString` 在 renderer 拼接，零新 IPC |
| 局域网扫描 | 可做，零新依赖、零新监听 | main 探针 + `/health` 响应体扩展 + 设置页 | 用户触发一次性探测；令牌形态下只找到地址，令牌仍需从对方机器复制 |
| 用户名 + 密码凭据 | 不做（用户裁决） | — | 要点留档见 §7 |

三项裁决：

- 页面合并：「远程访问」（本机当服务器、面向手机扫码）与「远程主机」（本机当客户端、面向桌面互连）的二分是实现层语义漏进导航，合并为一页「远程连接」。
- 凭据维持 token：「随机 token 不好复制」的解法是「服务端一键复制连接串 + 客户端粘贴即连」，不换成密码。
- 局域网扫描做：它是粘贴连接串之外的第二个入口，价值是「找到地址」。

## 1. 页面结构

### 1.1 现状

导航「连接」分组下两项：`remote-access`（远程访问：开关 / 连接入口 / Tailscale）与 `remote-link`（远程主机：主机列表 / 添加主机 / 安全说明），见 `packages/renderer/src/lib/content-slots.ts` 与 `packages/renderer/src/components/settings/SettingsModal.vue`。

### 1.2 合并后结构

```
设置 · 远程连接（单导航项，view id = remote-access）

┌ 允许其他设备连接本机                                [开关] ┐   关态只有这一行
│  地址  [100.101.3.7:3210（Tailscale） ▾]  另一台设备需登录同一 Tailscale 账号 │   候选多于一个时出现；选中 Tailscale 时行内提示
│  taiji-connect://<地址>/f3a9…c74f           显示  复制连接串    │   开态：
│  另一台电脑：设置 → 远程连接 → 粘贴                          │     连接串默认掩码，复制复制全串
│  手机访问  http://<地址>/?token=f3a9…c74f  复制链接 二维码 轮换令牌 │
│  （二维码按需展开）                                           │
└──────────────────────────────────────────────────────────────┘
┌ 连接其他主机                                                  ┐
│  [粘贴连接串  taiji-connect://…                    ] [连接]    │   粘贴 → 对话框预填地址与令牌
│  手动填写 · 扫描局域网                                         │   扫描中此行变进度；完成后变「发现 N 台 · 重新扫描」
│  （扫描结果行：名字 · 地址 · 系统 · 版本  → 连接；本机不可连；不兼容标「需升级」）
│  已保存                                                        │   有扫描结果时才出现分组标签
│  mac-mini   192.168.1.23:3212 · 最后连接 今天 14:32   连接 ✎ 🗑 │
└──────────────────────────────────────────────────────────────┘
  持令牌等于完全控制对方 taiji，不要外传。跨网络时把地址换成 Tailscale 的 100.x。
```

### 1.3 精简原则（约束实现，不只是原型）

页面按「开发工具：密度高、装饰少」的定位做过一轮精简，实现时遵守：

- 页面只做两件事，只有两张卡。开关放卡头，不单独占行；关态时卡 1 只有标题一行。
- 不写行说明文字。唯一保留的一句是连接串下的「另一台电脑：设置 → 远程连接 → 粘贴」（用户会卡住的点）。Tailscale 指引与安全警示合成页尾一行灰字，不做警告条。
- 值是主角：连接串、链接用等宽字体直接显示；不设「本机身份」「访问令牌」「连接串」这类标签，不显示设备名（对方机器的连接确认页会显示 hostname，本机自己不需要看）。
- 地址候选多于一个时（多网卡 / Tailscale 并存），卡 1 顶部一行「地址」下拉，是连接串与手机链接共同的数据源。候选用现有 `RemoteAccessInfo.urls`（main 侧 `lan-addresses.ts` 枚举：Tailscale 按 CGNAT 段 `100.64.0.0/10` 自动识别排前、每网卡局域网 IPv4 排后），默认选首项；选中 Tailscale 地址时行内给一句使用前提，不另起说明行。只有一个候选时不渲染下拉，地址直接体现在连接串里。
- 手机访问收成一行；二维码不默认展开（主用户场景已转为桌面互连）。
- 已保存主机行只露出「连接」；编辑 / 移除是图标按钮，默认灰、移除悬停才变红（破坏性操作不做最显眼的元素）。
- 连接对话框不加「保存到主机」勾选框：连接过的主机自动进列表，不要就移除。
- 文案：短句，不用破折号串、不三连排比；按钮用真动词。

### 1.4 改动面（纯 renderer）

- `content-slots.ts`：`remote-access` 与 `remote-link` 两槽位收成一个，label「远程连接」。
- `SettingsModal.vue`：view 分支收口；`NEW_SECTION_KEYS` 去掉 `remote-link`。
- `packages/ui/src/locale/{zh-CN,en-US}/settings.ts`：`remoteAccess` 与 `remoteLink` 两组键合并为 `remoteConnection`，按 §1.3 删减文案，跑 `check_i18n_locale_sync.py`。
- 现有 `RemoteAccessPage.vue` 与 `RemoteLinkPage.vue` 降级为 section 组件（`ServerSection.vue` / `ClientSection.vue`），由新的 `RemoteConnectionPage.vue` 组合；各 section 的 IPC 调用与状态机不动。
- 侧栏「远程主机」分组、连接状态条、连接对话框（全局复用）不动；对话框令牌字段的来源指引改为「对方机器 设置 → 远程连接 里复制连接串，或点「显示」查看令牌」。

## 2. 服务端：连接串

现状：令牌只以 `http://<ip>:<port>/?token=<token>` 长链接 + 二维码形态出现在「连接入口」卡，面向手机浏览器；面向桌面客户端没有 `taiji-connect://` 串入口（M1 显式取舍，归 M2）。

- 连接串行：`formatConnectionString({ host, port, token })`（`packages/shared/src/remote-link.ts` 现有 SSOT）在 renderer 拼接，host / port 取「地址」下拉当前选中项（与手机链接、二维码同源），token 取 `RemoteAccessInfo.token`。
- 令牌默认掩码（前 4 位 + … + 后 4 位），「显示」展开，「复制连接串」始终复制全串。
- 复制动作走现有 `useCopy`。
- 边界不变：这里显示的是本机自己的 server token，`RemoteAccessPage` 本来就把它拼进手机链接与二维码送进 renderer；「token 不出 main」约束针对客户端保存的对方机器 token（keychain 存档），两者不同。

## 3. 客户端：局域网扫描

### 3.1 价值与边界

扫描列出同网段开着 taiji 的机器（主机名 / 地址 / 系统 / 版本 / 协议兼容性），点「连接」预填地址。令牌仍需从对方机器复制——扫描把「知道地址」这一步省掉，不替代连接串。

### 3.2 机制

- 入口：卡 2 粘贴框下的灰字链「扫描局域网」（一次性，用户触发）。扫描中该行变进度（网段 · 已探测 N / M），完成后变「发现 N 台 · 用时 · 重新扫描」。结果行内联在已保存主机上方，形态相同。
- 执行：Electron main（renderer 不出网，CSP 零改动）。从 `os.networkInterfaces()` 取 IPv4 非回环地址与 netmask，算出扫描范围（前缀长于 /22 时只扫本机所在 /24）；对每个 IP × 端口窗口 `[BASE_PORT + 自身 offset, +10)`（`port-discoverer.ts` 的 `getPortRange`，打包形态 3210–3219）发 `GET /health`，并发上限 256，单次超时 300 ms，可 abort。
- 耗时估算（未实测）：最差全超时约 2540 个探针 / 256 并发 × 0.3 s ≈ 3 s；实际多数 IP 立即 RST 或不可达，更快。结果渐进渲染。
- 扫到自己标「本机」不可连；协议版本不兼容标「需升级」并禁用连接；未开启远程访问的机器不出现（`/health` 只回扩展字段时不带 `app: 'taiji'` 的不是 taiji，不列）。
- 扫描完成即停，无周期任务、无广播、无服务端新监听、无新防火墙提示。

### 3.3 `/health` 响应体扩展

```ts
{
  status: 'ok', uptime: number,
  app: 'taiji', hostname: string, appVersion: string, protocolVersion: number
}
```

仅在 `remoteAccess` 开态（0.0.0.0 绑定）回传扩展字段；关态仍只回 `{ status, uptime }`。不含任何秘密；hostname / appVersion / protocolVersion 与 `buildHostInfo` 同源。既有消费方（supervisor 探活、`validate-runtime-bundle.sh`）只读 `status`，不受影响。

### 3.4 为什么不用 mDNS / Bonjour

探针零新依赖、无周期组播、无防火墙新提示；代价是不跨子网、秒级延迟。mDNS 需 main 新增 npm 包、服务端周期通告、企业网常禁组播。若实测 UX 不足，mDNS 作后续增强，发现结果的数据契约相同。

## 4. 改动面清单（按包）

| 期 | 包 / 目录 | 改动 |
|---|---|---|
| A | `packages/renderer/src/lib/content-slots.ts` | 两导航槽位收成一个 |
| A | `packages/renderer/src/components/settings/SettingsModal.vue` | view 分支收口、`NEW_SECTION_KEYS` |
| A | `packages/renderer/src/components/settings/` | 页面合并（§1.2–1.4）；连接串行 |
| A | `packages/ui/src/locale/*/settings.ts` | 键合并与删减（双侧同步） |
| B | `packages/shared/src/remote-link.ts` | `DiscoveredHost` 类型 |
| B | `packages/shared/src/ipc-channels.ts` | `RL_DISCOVER` |
| B | `apps/electron/main/remote-link/` | 新增 `lan-discovery.ts` 探针（纯函数：范围计算 / 并发调度可测） |
| B | `apps/electron/main/gateway/` | `rl:discover` 处理器 |
| B | `apps/electron/preload/preload.ts` | `rlDiscover` |
| B | `packages/runtime/src/transport/connection-manager.ts` | `/health` 开态扩展字段 |
| B | `packages/renderer/src/components/settings/`、`composables/useRemoteLink.ts` | 扫描行与结果行、`discover()` |

A 期零 shared / main / runtime 改动。禁改路径不变：`packages/renderer/index.html`（CSP）、`packages/core/src/`、`packages/mobile-renderer/`、`extensions/`。

## 5. 分期

| 期 | 内容 | 价值 |
|---|---|---|
| A | 页面合并 + 连接串（令牌显隐 / 复制） | 解决「看不到 token 在哪」与「token 不好复制」；纯 renderer，一个 PR |
| B | 局域网扫描 | 第二个入口，省掉「知道地址」 |

## 6. 待裁决项

无。命名「远程连接」、凭据 token、扫描做，均已裁决。

## 7. 已否决：用户名 + 密码凭据（留档）

用户裁决维持 token。曾提出的方案要点，供日后重提时参考：

- 数据：`remote-access.json` 新增 `credential{username, verifier, salt, algo, iterations}`，密码只存 PBKDF2-HMAC-SHA256 校验值（Node `crypto` 异步版，约 50 ms / 次）。
- 协议：auth 首帧 payload 判别联合 `{ token }` | `{ username, password }`，server 按形态分流；移动壳与 core 零改动。
- 连接串无密形态 `taiji-connect://<host>:<port>/~<username>`（`~` 不在 hex64 内，无歧义）。
- 轮换 = 重写文件，与 token 轮换同语义。
- 否决理由：令牌形态下「服务端一键复制连接串 + 客户端粘贴即连」已覆盖痛点；密码引入在线猜解面与强度策略，收益不抵成本。

## 8. 原型

`docs/remote-connect/baseline/taiji-remote-server-settings-prototype.html`，四屏：

1. 默认态（开关关：卡 1 一行；卡 2 粘贴框 + 灰字链 + 已保存主机；页尾一行）
2. 开启后（地址下拉驱动连接串与手机链接，Tailscale 识别与行内提示；连接串掩码 / 显示 / 复制；手机访问一行，二维码按需展开）
3. 局域网扫描（进度 → 结果行 → 「已保存」分组；本机与需升级两种不可连形态）
4. 手动填写（地址 + 令牌两字段；粘贴连接串时地址与令牌预填、无地址框）
