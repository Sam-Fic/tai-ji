# 设计：远程连接页合并 + 令牌可见与复制连接串（desktop-remote-connect M2）

状态：设计提案，待用户裁决（原型见 `docs/remote-connect/baseline/taiji-remote-server-settings-prototype.html`，四屏）。

## 结论

| 需求 | 可行性 | 改动面 | 说明 |
|---|---|---|---|
| 服务端可见 / 可复制 token 与连接串 | 可做，纯 renderer | 设置页 | `RemoteAccessInfo` 已把本机 token 送进 renderer（手机链接与二维码依赖它），「复制连接串」用 shared 的 `formatConnectionString` 在 renderer 拼接即可，零新 IPC |
| 两个设置页合并 | 可做，纯 renderer | 导航槽位 / SettingsModal / locale / 两组件降级为 section | IPC 面零变化 |
| 局域网自动发现 | 可做，零新依赖、零新监听 | main 探针 + `/health` 响应体扩展 + 设置页 | 令牌形态下只解决「找到地址」，令牌仍需从对方机器复制；是否值得做列为裁决项 |
| 用户名 + 密码凭据 | 不做（用户裁决） | — | 曾提出 PBKDF2 verifier + auth 帧判别联合方案，用户裁决维持 token；方案要点留档见 §6 |

页面合并是用户裁决：「远程访问」（本机当服务器、面向手机扫码）与「远程主机」（本机当客户端、面向桌面互连）的二分是实现层语义漏进导航，合并为一页「远程连接」。

凭据维持 token 是用户裁决。令牌形态下用户痛点「随机 token 不好复制」的解法从「换成可记的密码」改为「服务端一键复制连接串 + 客户端粘贴即连」：`taiji-connect://<host>:<port>/<token>` 整串复制，不手抄。

## 1. 页面合并

### 1.1 现状

导航「连接」分组下两项：`remote-access`（远程访问：开关 / 连接入口 / Tailscale）与 `remote-link`（远程主机：主机列表 / 添加主机 / 安全说明），见 `packages/renderer/src/lib/content-slots.ts` 与 `packages/renderer/src/components/settings/SettingsModal.vue`。

### 1.2 合并后结构

```
设置 · 远程连接（单导航项，view id = remote-access）
├─ 卡 1  允许其他设备连接本机       开关（关态只留开关一行）
│        开态展开：
│          本机身份   设备名（hostname，只读）
│                     访问令牌（默认掩码「显示」展开 + 「复制」）
│          连接串     taiji-connect://<host>:<port>/<token>  + 「复制连接串」（文案：整串等同凭据）
├─ 卡 2  手机扫码访问               地址 Select（LAN / Tailscale）+ 二维码 + 复制链接 + 轮换令牌 + 防火墙提示（原连接入口卡整体迁入）
├─ 卡 3  连接其他主机               粘贴连接串 / 扫描局域网（可选）/ 手动输入
├─ 卡 4  已保存的主机               名称 · 地址 · 最后连接 · 连接 / 编辑 / 移除
└─ 卡 5  跨网络与安全               Tailscale 指引 + 安全说明（持令牌 = 完全控制权）
```

### 1.3 改动面（纯 renderer）

- `content-slots.ts`：`remote-access` 与 `remote-link` 两槽位收成一个，label「远程连接」。
- `SettingsModal.vue`：view 分支收口；`NEW_SECTION_KEYS` 去掉 `remote-link`。
- `packages/ui/src/locale/{zh-CN,en-US}/settings.ts`：`remoteAccess` 与 `remoteLink` 两组键合并为 `remoteConnection`，跑 `check_i18n_locale_sync.py`。
- 现有 `RemoteAccessPage.vue` 与 `RemoteLinkPage.vue` 降级为 section 组件（`ServerSection.vue` / `ClientSection.vue`），由新的 `RemoteConnectionPage.vue` 组合；各 section 的 IPC 调用与状态机不动。
- 侧栏「远程主机」分组、连接状态条、连接对话框（全局复用）不动；连接对话框令牌字段下的来源指引文案改指向合并页「本机身份 → 显示」。

## 2. 服务端：本机身份卡

### 2.1 令牌可见

现状：令牌只以 `http://<ip>:<port>/?token=<token>` 长链接 + 二维码形态出现在「连接入口」卡，面向手机浏览器；面向桌面客户端没有 `taiji-connect://` 串入口（M1 显式取舍，归 M2）。

改动：卡 1 开态新增「本机身份」区：设备名（只读，`os.hostname()` 已在 `RemoteAccessInfo` 的 urls 里体现为 `.local` 候选，直接显示 hostname 即可）+ 访问令牌行（默认掩码前 4 位 + …，点「显示」展开全文，旁置「复制」）。

边界不变：这里显示的是**本机自己的** server token，`RemoteAccessPage` 本来就把它拼进手机链接与二维码送进 renderer；「token 不出 main」约束针对的是**客户端保存的对方机器 token**（keychain 存档），两者不同，不新增暴露面。

### 2.2 复制连接串

- 「连接串」行：`formatConnectionString({ host, port, token })`（`packages/shared/src/remote-link.ts` 现有 SSOT）在 renderer 拼接，host 取 `RemoteAccessInfo.urls` 当前选中项（与二维码链接同源），token 取 `RemoteAccessInfo.token`。
- 复制动作走现有 `useCopy`（与「复制链接」同一通路）。
- 文案提醒整串等同凭据，不要发到群里。

## 3. 客户端：局域网发现（可选，待裁决）

### 3.1 令牌形态下的价值

扫描能做的：列出同网段开着 taiji 的机器（主机名 / 地址 / 系统 / 版本 / 协议兼容性），点「连接」预填地址。扫描不能做的：拿到令牌——令牌仍需从对方机器复制连接串。因此它把「复制连接串 → 粘贴」两步变成「扫描 → 选主机 → 粘贴令牌」三步，只在「拿不到对方连接串、但知道令牌」的场景更顺手（例如令牌已通过其他渠道告知）。是否值得做由用户裁决。

### 3.2 机制（若做）

- 入口：「连接其他主机」卡「扫描局域网」按钮（一次性，用户触发）。
- 执行：Electron main（renderer 不出网，CSP 零改动）。从 `os.networkInterfaces()` 取 IPv4 非回环地址与 netmask，算出扫描范围（前缀长于 /22 时只扫本机所在 /24，UI 说明）；对每个 IP × 端口窗口 `[BASE_PORT + 自身 offset, +10)`（`port-discoverer.ts` 的 `getPortRange`，打包形态 3210–3219）发 `GET /health`，并发上限 256，单次超时 300 ms，可 abort。
- 耗时估算（未实测）：最差全超时约 2540 个探针 / 256 并发 × 0.3 s ≈ 3 s；实际多数 IP 立即 RST 或不可达，更快。结果渐进渲染。
- 扫描完成即停，无周期任务、无广播、无服务端新监听、无新防火墙提示。

### 3.3 `/health` 响应体扩展（若做）

```ts
{
  status: 'ok', uptime: number,
  app: 'taiji', hostname: string, appVersion: string, protocolVersion: number
}
```

仅在 `remoteAccess` 开态（0.0.0.0 绑定）回传扩展字段；关态仍只回 `{ status, uptime }`。不含任何秘密；hostname / appVersion / protocolVersion 与 `buildHostInfo` 同源。既有消费方（supervisor 探活、`validate-runtime-bundle.sh`）只读 `status`，不受影响。

### 3.4 为什么不用 mDNS / Bonjour

| | HTTP 探针 | mDNS 通告（`_taiji._tcp`） |
|---|---|---|
| 新依赖 | 零 | main 新增 npm 包 |
| 服务端 | `/health` 响应体扩展 | 新增通告器，协议要求周期组播 |
| 防火墙 | 无新增提示 | 组播可能触发新提示；企业网常禁组播 |
| 跨子网 | 不跨 | 有反射器时可跨 |

探针在「无新依赖、无周期机制」上全胜；代价是不跨子网、秒级延迟。

## 4. 改动面清单（按包）

| 期 | 包 / 目录 | 改动 |
|---|---|---|
| A | `packages/renderer/src/lib/content-slots.ts` | 两导航槽位收成一个 |
| A | `packages/renderer/src/components/settings/SettingsModal.vue` | view 分支收口、`NEW_SECTION_KEYS` |
| A | `packages/renderer/src/components/settings/` | 页面合并（§1.3）；本机身份卡（令牌显隐 / 复制 / 连接串） |
| A | `packages/ui/src/locale/*/settings.ts` | 键合并与新增（双侧同步） |
| B | `packages/shared/src/remote-link.ts` | `DiscoveredHost` 类型 |
| B | `packages/shared/src/ipc-channels.ts` | `RL_DISCOVER` |
| B | `apps/electron/main/remote-link/` | 新增 `lan-discovery.ts` 探针（纯函数：范围计算 / 并发调度可测） |
| B | `apps/electron/main/gateway/` | `rl:discover` 处理器 |
| B | `apps/electron/preload/preload.ts` | `rlDiscover` |
| B | `packages/runtime/src/transport/connection-manager.ts` | `/health` 开态扩展字段 |
| B | `packages/renderer/src/components/settings/`、`composables/useRemoteLink.ts` | 扫描区 UI、`discover()` |

A 期零 shared / main / runtime 改动。禁改路径不变：`packages/renderer/index.html`（CSP）、`packages/core/src/`、`packages/mobile-renderer/`、`extensions/`。

## 5. 分期建议

| 期 | 内容 | 价值 |
|---|---|---|
| A | 页面合并 + 令牌显示 / 复制 + 复制连接串 | 立刻解决「看不到 token 在哪」与「token 不好复制」；纯 renderer，一个 PR |
| B | 局域网发现 | 「找到地址」便利；待裁决是否做 |

## 6. 已否决：用户名 + 密码凭据（留档）

用户裁决维持 token。曾提出的方案要点，供日后重提时参考：

- 数据：`remote-access.json` 新增 `credential{username, verifier, salt, algo, iterations}`，密码只存 PBKDF2-HMAC-SHA256 校验值（Node `crypto` 异步版，约 50 ms / 次）。
- 协议：auth 首帧 payload 判别联合 `{ token }` | `{ username, password }`，server 按形态分流；移动壳与 core 零改动。
- 连接串无密形态 `taiji-connect://<host>:<port>/~<username>`（`~` 不在 hex64 内，无歧义）。
- 轮换 = 重写文件，与 token 轮换同语义。
- 否决理由：令牌形态下「服务端一键复制连接串 + 客户端粘贴即连」已覆盖痛点；密码引入在线猜解面与强度策略，收益不抵成本。

## 7. 待裁决项

1. 局域网发现是否做（§3.1 的价值判断）；若做，默认触发是按钮还是打开页面自动扫一次。
2. 合并后导航项名称：「远程连接」（建议）还是保留「远程访问」。

## 8. 原型

`docs/remote-connect/baseline/taiji-remote-server-settings-prototype.html`，四屏：

1. 合并页 · 默认态（服务端关；粘贴连接串 / 扫描 / 手动输入；已保存主机）
2. 合并页 · 服务端开态（本机身份：令牌显隐与复制；连接串复制；手机扫码卡）
3. 局域网扫描（结果内联展开，含「本机」标记与不兼容版本项）
4. 连接对话框 · 访问令牌（从扫描结果进入，来源指引改指向合并页）
