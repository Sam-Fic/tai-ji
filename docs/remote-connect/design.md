# 设计文档：桌面端远程互连 M1（desktop-remote-connect，tree-plant 运行 rl-m1）

## 背景与目标

问题：taiji 已有远程访问（手机浏览器连本机 runtime），但一台 Mac 的桌面端不能访问另一台 Mac 上的 taiji。给谁用：在多台 Mac 之间切换的开发者。为什么现在做：远程访问已把 runtime 变成可被任意 WS 客户端连接的服务端，桌面端缺的是客户端一侧的连接持有方、凭据与界面；设计已批准（方案 B，main 统一网关），四项待裁决已有用户原话。本运行的评审对象 = 分支 feat-remote-connect 的盘上实现（本地提交序列 `git log dev-0.13.8..HEAD`，含评审期间的三笔缺陷修复）+ 本目录四文档。实现已在盘上，本设计文档的职责是把需求逐字钉成目标、把边界逐条转录、给验收出卷，而不是重新选型。

M1 范围以需求来源清单的范围裁决为准，原句：「M1 范围 = 分支 feat-remote-connect 所实现的全部：RuntimeLink 双 target（main 统一网关）、协议增量（hostInfo / 心跳 / runtime.restart）、连接 UI（对话框三态 / 侧栏远程分组 / 状态条 / 设置远程主机页）、keychain 凭据、连接串」。验证形态原句：「远端真实两机互连（跨物理机）不在本 M1 验收范围：单机回环（127.0.0.1 起真 runtime）承载端到端验证；跨机部署属形态 A/B 的部署问题」。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| 目标1 | 远程连接由 Electron main 发起并持有（main 是 WS 客户端）；renderer 只连本机网关、不出网、不接触裸 token；CSP 零改动 | 「main 连接，main 是客户端的吧？OK 的。」；「M1 连接架构 = 方案 B（main 统一网关）单主机版；main 是 WS 客户端，renderer 不出网。」 | 机制：RuntimeLink 双 target（本机 spawn / 远程 WS）；remote 活跃期 renderer 端点恒为 ws://localhost:<代理端口>，token 只在 main 进程内存与 main 独占的存档文件内。CSP 零改动本身无实机 case，见目标 18 | T1,B1 | 来源原句（裁决 1 与设计文档「main 是客户端」段） |
| 目标2 | server 侧 auth 应答扩展 hostInfo（主机名 / 平台 / 系统版本 / 应用版本 / 协议版本 / 实例标识） | 「auth ack 扩展 hostInfo：`{hostname, platform, appVersion, protocolVersion, runtimeId, uptime}`——连接确认页与已连接 chip 的数据源。」 | 实现 + 裁决（A20，2026-12-02）：`uptime` 按设计原句落地（server 侧 process.uptime 秒数，单调计时无跨机时钟差），另保留 `startedAt`（启动时刻，epoch ms；契约预留字段，M1 无展示点）与实现多出的 `osVersion`；已连接弹层（状态条点开的主机面板连接确认详情区）显示两行时长，均为语言中性 `h:mm:ss`（复用 renderer 既有 formatClockDuration）：「服务端已运行」= 握手收到的 `uptime` + 本地经过秒数（renderer store 记 hostInfo 到达基准，重连新握手重置——main 侧缓存值不随推送增长，逐秒推算在 renderer 侧完成），「本次连接时长」= 客户端本地秒表 | T1,B1 | 已跑冒烟输出：hostInfo 的 protocolVersion=1、runtimeId、hostname、appVersion 均非空 |
| 目标3 | 版本协商：客户端校验 `protocolVersion`，不兼容 fail-fast 报错并提示升级，不进重连 | 「版本协商：客户端校验 `protocolVersion` 兼容区间，不兼容 fail-fast 报错并提示升级。今天没有版本概念，这是互连的前置条件（两端版本漂移是常态场景）。」 | 机制：客户端比对常量 REMOTE_PROTOCOL_VERSION。「兼容区间」落地为整值相等——当前只有一位版本，整值相等即区间判定；`protocolVersion` 缺失（旧 server）同归 version-incompatible。已接受形态（M1）：裸跑 runtime（未注入实例标识 env，`runtimeId` 为 null）不回传 hostInfo，桌面客户端连它同样归 version-incompatible 文案（「协议版本不兼容，请升级两端」）——裸跑形态本不面向桌面客户端互连，该归因近似为已接受取舍 | T1,B2 | 来源原句（设计文档 §3 第 2 条） |
| 目标4 | WS 心跳：server 侧 ping/pong 终结僵尸连接；client 侧 ping 测 RTT 供界面展示延迟 | 「WS 心跳：ping/pong + RTT 统计，客户端 UI 展示延迟（`ws` 库原生支持，服务端配 interval）。」 | 机制：server 每 10s 协议层 ping、连续 2 次无 pong 即 terminate；client（main）每 5s ping，rttMs 入状态快照并经状态推送到达 renderer | T4,B5 | 来源原句（设计文档 §3 第 3 条） |
| 目标5 | runtime.restart RPC 进 M1：server 以约定退出码受控退出，server 侧 supervisor 按退出码分类为「请求重启」并重新拉起 | 「rpc restart 进」；「重启语义：客户端 main 发 `runtime.restart` → server 端 runtime 以约定退出码受控退出 → server 侧 supervisor 按退出码分类为「请求重启」并重新拉起（复用 exit 分类机制，在 crash / suppressed 之外新增一类）」 | 机制：约定退出码 193；ack 先行且只表示受理（完成感知 = 重连后 hostInfo.runtimeId 变化）；未认证连接的 restart 帧按既有策略丢弃。supervisor 分类在 Electron main 进程内执行，只能人工验收（见用户可见结果清单） | T1,T3,B1 | 已跑冒烟输出：ack 原样回填请求 id，runtime 退出码 193 |
| 目标6 | 重启路由：remote 活跃时请求远端执行；remote 活跃但上游未就绪时显式失败、不回落本机；非 remote 活跃时委托本机重启 | 「\| `restartRuntime` \| 本机 spawn 重启 \| 协议新增 `runtime.restart` RPC（server 端 headless supervisor 执行）或 M1 先退化为「断开重连」 \|」；「重启 runtime → 请求远端执行」 | 机制：路由判据以「remote 活跃」先行（含 reconnecting），避免把「远端重启」错打到本机 runtime；本机重启失败透传 ok:false 与真因 | B1,B3,B4 | 来源原句（设计文档 §2 生命周期语义映射表、§5 已连接差异面） |
| 目标7 | local 与 remote 的目标迁移经窗口重载承载；迁移边方向化触发 | 「M1 裁决：**迁移 = 窗口重载**——controller 在迁移边（进入 remote：首连 connected；离开 remote：断开 / 已建立会话的终态失败；remote 内重连往返与首连即失败不触发）触发 `onTargetMigration`，main 重载已加载完成的窗口；重载后 renderer 首拉快照天然拿到装饰后的代理端口。」 | 机制：迁入触发 1 次（首连 connected）、迁回触发 1 次（断开或已建立会话的终态失败）；remote 内重连往返与首连即失败触发 0 次。重载本身在 Electron 窗口内执行，触发计数由实机 case 断言，重载现象人工验收 | B1,B2,B3 | 来源原句（设计文档 §2 目标迁移机制） |
| 目标8 | 远程活跃期快照装饰：port 换代理端口并补 mode / hostInfo / linkStatus；seq、runtimeId、token 原样透传；非活跃期快照零变化 | 「\| `getRuntimeTargetSnapshot` \| 本机 supervisor 快照 \| main 侧远程连接状态（host、延迟、版本） \|」；「renderer 装配层恒定（ipc 永远注入，本地/远程差异下沉 main，`resolveConnectionMode` 不需要动）」 | 机制：装饰只在 remote 活跃期生效；idle / failed 态 decorateSnapshot 返回入参同一引用，RUNTIME_PORT 推送经同一装饰器取用。seq 不伪造（core 快照仲裁以 seq 为幂等基准，论据 A5） | B1,B2 | 来源原句（设计文档 §2 生命周期语义映射表与「连接状态单点在 main」段） |
| 目标9 | 连接失败分类闭集：超时 / 令牌被拒 / 版本不兼容三类各有恢复动作；保留输入可重试；版本不兼容不给重试 | 「错误态（超时 / 令牌被拒 / 版本不兼容三类，保留输入、可重试、每类给恢复动作）」；「超时 → 查网络/防火墙；令牌被拒 → 回服务器查看或轮换 token；版本不兼容 → 先升级服务器端。」 | 机制：失败分类为六类闭集（原句三类 + 对端断开 + 协议错误 + 存档无该记录 id `record-not-found`——首连与按存档重连热取的「记录已被删除」同归此类，提示刷新主机列表后重连），每类配专属文案；首连失败不进重连退避、不落存档、不触发迁移。文案与「保留输入」属界面，人工验收 | T2,B2 | 来源原句（设计文档 §5 流程句） |
| 目标10 | 断线后进重连退避等待态；重连不可能收敛的失败直接进终态；上游未就绪期间带 id 的 RPC 显式失败 | 「\| `onRuntimeRestarting` \| 本机重启广播 \| 重连退避中的等待态 \|」；「\| `onRuntimeFailed` \| spawn 失败真因 \| WS 断线/认证失败/版本不兼容的分类映射 \|」 | 机制：退避 1s/2s/4s/8s 封顶、attempt 计数随状态推送；重连遇令牌被拒 / 版本不兼容 / 协议错误即 failed 终态（不无限重试）；上游未就绪时带 id 的 RPC 回 upstream_unavailable 错误信封，不悬挂。退避重连与 ADR-0190 的关系见论据 A15 | B3 | 来源原句（设计文档 §2 生命周期语义映射表） |
| 目标11 | 连接串 `taiji-connect://<host>:<port>/<token>`，内嵌 token 明文；对话框支持粘贴整串一键填入 | 「明文 token」；「**连接串（已裁决：内嵌 token 明文）**：`taiji-connect://<host>:<port>/<token>`。服务端「远程访问」面板新增「复制连接串」；客户端对话框支持粘贴整串一键填入」 | 机制：编解码为纯函数 parseConnectionString / formatConnectionString，任一段不合法整体拒绝（不部分放行）。显式取舍：IPv6 括号形式不支持（host 以冒号定界，支持会引入转义歧义）。粘贴一键填入属界面，人工验收 | B7 | 来源原句（裁决 4 与设计文档 §4 连接串段） |
| 目标12 | 远程主机凭据进 keychain（Electron safeStorage），不走 renderer localStorage | 「**存储**：M1（方案 B）即进 keychain（safeStorage），不走 localStorage 阶段。」 | 机制：存档落 remote-hosts.json（main 唯一读写方，0600 原子写——文件 0600 是唯一防线，明文形态读侧复检发现权限偏离即归位），token 以 safeStorage 密文入盘，renderer 列表只拿剥离 token 的视图。显式取舍：safeStorage 不可用的平台明文兜底 + 响亮告警（功能可用性优先，风险与 remote-access.json 同级）。真实 keychain 加密只能人工验收 | B1 | 来源原句（设计文档 §4 存储句） |
| 目标13 | 连接对话框三态：表单（地址 + 令牌 / 粘贴连接串）→ 四步进度（解析地址 → 建立连接 → 验证令牌 → 读取主机信息）+ 主机身份确认 → 错误态 | 「流程：输入（地址 + token，或粘贴连接串）→ 连接中（解析地址 → 建立连接 → 验证令牌 → 读取主机信息，四步进度）→ 错误态（超时 / 令牌被拒 / 版本不兼容三类，保留输入、可重试、每类给恢复动作）→ 已连接（标题栏远程 chip：主机名 + 延迟 + 状态点；点击出主机菜单：信息 / 断开 / 管理）→ 主机管理列表（在线/离线状态、最后连接时间、编辑/移除）。」 | 机制：面板状态机由连接相位驱动（resolving / connecting / authenticating / loading / connected / failed），进度数据契约 = 状态推送序列（B1 断言）。简化实现 + 代价：每步只展示状态（进行中 / 完成），不展示耗时；代价是与基准第 3 屏「每步给出状态与耗时」的说明文字有偏差 | B6 | 基准产物 docs/remote-connect/baseline/taiji-remote-connect-prototype.html 第 2 至 4 屏（.dlg 表单、.steps 四步、.hostcard 身份卡、.errcard 错误卡）；逐值外观人工验收 |
| 目标14 | 侧栏「远程主机」分组（未连接为空态 CTA，已连接为带「远程」徽标的分组头）+ 连接状态条（主机名 + 延迟 + 状态点，点开主机面板：信息 / 管理 / 断开） | 「入口三处：① 项目切换器「远程主机」分组（空态 CTA）② 设置 → 远程连接页（主机管理）③ 连接串导入（对话框内）。」；「已连接（标题栏远程 chip：主机名 + 延迟 + 状态点；点击出主机菜单：信息 / 断开 / 管理）」 | 机制：状态条仅 connected / reconnecting 态渲染（重连是连接态的临时降级，换警示点并显示第 N 次重试）；断开经确认弹窗。状态数据契约（主机名、延迟、重试次数）由 B1、B3、B5 断言，外观人工验收 | B6 | 基准产物 docs/remote-connect/baseline/taiji-remote-connect-prototype.html 第 1 屏（.empty-cta）与第 5 屏（.connbar、.pop、.badge-remote）；逐值外观人工验收 |
| 目标15 | 设置 → 远程主机页：主机列表（最后连接时间、连接 / 编辑 / 移除带确认）、添加主机（连接串粘贴 + 手动输入）、安全说明；提示文案对齐现有设置页 | 「主机管理列表（在线/离线状态、最后连接时间、编辑/移除）。」；「**风险口径不变**：持有 token 等于持有该机器上 taiji 的全部能力，桌面互连不降低这个门槛，提示文案对齐现有设置页。」 | 简化实现 + 代价：列表行不做在线 / 离线探测，只显示最后连接时间；当前连接主机经状态条显在线。代价：离线主机需点「连接」才知道是否可达（论据 A21，2026-12-02 裁决：在线 = 当前连接态——当前远程会话所连的记录标「已连接」，其余记录不标；可达性探测不做）。徽标随连接相位变化自动重拉：设置页 watch 相位变化触发 rl:hosts:list 重拉（拉取途中相位级联排队补拉一次收敛，不做页面快照）；标记范围含直连 save=true 落档成功的新建记录（落档成功即回写为当前连接记录）。编辑不回显 token，留空即保留原值 | B6 | 基准产物 docs/remote-connect/baseline/taiji-remote-connect-prototype.html 第 6 屏（.gcard 三卡、.warnbar 文案）；逐值外观人工验收 |
| 目标16 | 客户端角色与 server 角色并存：本机 runtime 照常监听，RuntimeLink 同时可连其他主机，两角色互不影响 | 「客户端角色与 server 角色并存：本机 runtime 照常监听（被人连），RuntimeLink 同时可连其他主机（去连人），两角色互不影响。」 | 机制：RuntimeLink 不触碰本机 supervisor；未连远程时零 socket / 零定时器、快照原样透传；远程活跃时本机重启仍走 supervisor 原路径。反向耦合一处：remote 模式下代理下游（renderer）握手凭据仍是本机 spawn token（热读 supervisor 快照），本机 runtime 未启动时下游握手被拒——remote 会话依赖本机 runtime 进程存活 | B1,B4 | 来源原句（设计文档 §2 裁决段） |
| 目标17 | 远程会话在桌面全功能打开（core 协议 file 面经同一 WS 通道；移动壳裁剪的部分桌面保留） | 「已连接差异面：远程模式下部分本机能力降级并有明确标记（重启 runtime → 请求远端执行；本地工作区文件桥对远程项目按 server 侧 fs 语义走 WS——core 协议已含 file 面，移动壳裁剪掉的部分桌面全量保留）。」 | 机制：帧经代理双向原样透传（代理不理解业务协议）；透传由 B1 的只读 RPC 回包断言，各面板的界面表现人工验收 | B1 | 来源原句（设计文档 §5 已连接差异面） |
| 目标18 | 阴性目标：CSP 零改动、renderer 不发起出站 WS、token 不出 main、preload 方法面收窄为 8 个方法 | 「renderer 永远只连本机 gateway（IPC），不发起出站连接、不接触裸 token。CSP 零改动。」 | 机制：token 不出 main 由 B1 断言（列表视图无 token 字段、main 内部按 id 取记录才含 token、代理下游握手回执不带远端身份）；CSP 指令、renderer 出网字面量、preload 方法面属静态事实，应有 grep 断言 case | B8,B1 | 来源原句（设计文档 §2「main 是客户端」段）与 packages/renderer/index.html:37 的 connect-src 指令 |
| 目标19 | 显式取舍两条：不新增 runtime.status 帧（状态查询由 main 侧 rl:get-status 承载）；服务端「复制连接串」入口不进 M1 范围 | 「**runtime.restart / runtime.status RPC（已裁决：进 M1）**：远程目标的重启与状态查询。」；「服务端「远程访问」面板新增「复制连接串」」 | 显式取舍：范围裁决的协议增量只列 runtime.restart、用户裁决 ③ 原话只点名「rpc restart 进」，故状态查询归 rl:get-status（B1 经 getStatus 断言）。服务端面板改动不在范围裁决的 M1 清单内、分支未改该面板；代价是 M1 用户需手动拼连接串或分填地址与 token。两条归属已裁决（2026-12-02）：runtime.status 归 M2 远程管理面（与 clients.list 同批）；服务端「复制连接串」入口归 M2，M1 兜底 = 服务端启动时 stdout 直出完整连接串（不进 runtime 自身日志；桌面形态持久化日志侧 token 段掩码，见 A22 裁决；错过重启重现；客户端词条已指向服务端启动输出） | B1 | 来源原句（用户裁决 ③ 与需求来源清单范围裁决） |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 | 三处：其一，移除主机记录会删除存档条目并原子覆盖存档文件（见 apps/electron/main/remote-link/host-store.ts 的 remove）；其二，runtime.restart 使 server 端 runtime 进程以 193 退出（ packages/runtime/src/transport/connection-manager.ts 的 handleRuntimeRestart），该 runtime 上的全部连接随之断开，supervisor 重新拉起；其三，目标迁移触发已加载窗口的 reload（ apps/electron/main/main.ts 的 onTargetMigration 注入），renderer 内存态被丢弃。来源原句：「runtime.restart / runtime.status RPC（已裁决：进 M1）」 |
| ② 有没有并发或共享状态？ | 有 | RemoteLinkController 的相位状态机被三类来源并发驱动：上游 ws 事件回调、重连 / 心跳 / ack 定时器、IPC 操作（见 apps/electron/main/remote-link/controller.ts 的 opChain 串行队列与 generation 代数）；代理的下游连接池共享单条上游（见 apps/electron/main/remote-link/proxy-server.ts 的 downstreams 连接池）；主机存档为内存表 + 盘上文件（见 apps/electron/main/remote-link/host-store.ts 的 RemoteHostStore）；server 端每连接一个心跳计时器（ packages/runtime/src/transport/connection-manager.ts 的 heartbeatCleanups） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | 五类：renderer 经 IPC 传入的 unknown 载荷（见 apps/electron/main/remote-link/validators.ts 的 parseRl*Input 入口）；远端 runtime 的 ws 帧（auth.result、runtime.restart.ack）；剪贴板连接串文本（parseConnectionString）；盘上存档内容（损坏容错分支 apps/electron/main/remote-link/host-store.ts 的 loadFromDisk）；runtime 子进程退出码（classifyRuntimeExit） |

①有，按流程选择规则走 full 流程（五类 gate + 修剪轮 + 四文档）。风险方向：破坏性操作集中在 restart 与 reload 两条链，并发风险集中在状态机的代数失效，不可信输入集中在 ws 上游帧与 IPC 载荷。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 连接进度面板的四步相位推进与主机身份卡数据（状态推送序列 resolving → connecting → authenticating → loading → connected，hostInfo 随快照到达） | 界面（数据契约） | B1 |
| 错误面板按失败分类给出的归因键与可重试性（超时 / 令牌被拒 / 版本不兼容 / 协议错误 / 对端断开五类；版本不兼容不进退避） | 界面（数据契约） | B2 |
| 侧栏状态条的主机名、延迟与「第 N 次重试中」数据 | 界面（数据契约） | B1,B3,B5 |
| local 与 remote 切换时的迁入 / 迁回触发次数 | 行为（窗口重载由触发计数代表） | B1,B2,B3 |
| runtime 受控退出码 193 与 ack 回执 | 进程行为 | T1 |
| 侧栏「远程主机」分组空态 CTA「连接远程主机…」的外观与位置 | 界面 | 人工验收点：起 dev 实例，截侧栏会话列表尾部，对照 docs/remote-connect/baseline/taiji-remote-connect-prototype.html 第 1 屏 .empty-cta（虚线框 + 加号 + 同一文案） |
| 连接对话框表单面板（地址 / 令牌两字段、「粘贴连接串」/ 取消 / 连接） | 界面 | 人工验收点：点空态 CTA 后截图，对照基准第 2 屏 .dlg（宽 460、两字段说明文案、按钮次序） |
| 连接进度面板外观（四步图标、主机身份卡、「进入主机」在 connected 前禁用） | 界面 | 人工验收点：填入一个用单机回环起的 runtime 的地址与 token 后点连接，截图对照基准第 3 屏 .steps 与 .hostcard；connected 前确认「进入主机」为禁用态 |
| 错误面板外观与恢复文案（三类主错误各配文案；版本不兼容无「重试」钮；输入保留） | 界面 | 人工验收点：故意填错 token 连接，截图对照基准第 4 屏 .errcard；点「返回修改」确认输入仍在；以协议版本不等的 server 连接，确认无「重试」钮 |
| 侧栏连接状态条、主机面板与断开确认弹窗的外观 | 界面 | 人工验收点：连接成功后截侧栏 Brand 下方状态条，点开面板截图，对照基准第 5 屏 .connbar 与 .pop；点「断开连接」确认弹窗文案与基准 b-confirm 一致 |
| 设置「远程主机」页：导航「新增」小标、主机列表行（名称 / 地址 / 最后连接时间 / 连接 / 编辑 / 移除）、添加主机卡、安全说明卡 | 界面 | 人工验收点：打开设置 → 远程主机，截图三张卡，对照基准第 6 屏 hostCards；确认安全卡文案含「完全控制权」 |
| 窗口重载切换本机与远程（迁入重载一次、断开重载一次、远端重连往返不重载） | 行为（Electron 窗口） | 人工验收点：连接成功瞬间观察窗口重载一次，重载后状态条在位且会话列表来自远端数据目录；断开后再观察一次重载；远端重启期间不重载 |
| 存档文件 remote-hosts.json 的加密形态与权限 | 生成文件 | 人工验收点：在 dev 实例保存一台主机后读数据目录下该文件，确认 encrypted 为 true、payload 为 base64、文件内搜不到 token 明文、权限位 600 |
| server 侧 supervisor 的受控重启（不报「runtime 失败」、崩溃日志记 requested-restart 自动拉起） | 行为（Electron main 进程） | 人工验收点：以完整桌面端作 server 并开远程访问，从客户端发远端重启，观察 server 端 runtime 回到就绪且无失败横幅，崩溃日志新增 auto-respawn / requested-restart 行 |
| 粘贴连接串一键填入与非法串整串拒绝 | 界面 | 人工验收点：复制一条 taiji-connect:// 串到剪贴板，点「粘贴连接串」确认地址与令牌两框被填入；再粘贴半截串，确认显示整串拒绝提示且两框不变 |
| 远程会话在桌面全功能打开（终端 / 文件树 / git 面板） | 界面 | 人工验收点：连接后打开一条远端会话，依次展开终端、文件树、git 面板确认可用 |

### 方案对比

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| A. renderer 直连远程 runtime | 桌面壳按配置注入 connectionProfile，renderer 自己连 ws://远端地址，复用移动壳的握手与重连通路 | renderer 进程自持的边界：CSP 指令在 packages/renderer/index.html:37（随包分发，实验命令改写不到），但该方案必须放宽它；凭据落 renderer localStorage，renderer 内任意脚本可读写——实验命令可改写 | 链路少一跳；代价是 CSP 必须放宽、token 明文进 renderer、连接状态分散到 renderer，菜单 / 托盘等桌面集成还要另建同步通道。否弃 |
| B. Electron main 统一连接网关（选定） | main 持上游 WS 客户端与本地代理 server（127.0.0.1 临时端口），renderer 连 ws://localhost:<代理端口>，帧由代理双向透传；凭据经 safeStorage 加密落 main 独占的存档文件 | main 进程独占的 remote-hosts.json（0600，唯一读写方 apps/electron/main/remote-link/host-store.ts）与 main 内存态：renderer 侧实验命令（含被攻破的 renderer）既读不到裸 token 也改写不到该文件；CSP 维持 packages/renderer/index.html:37 原值——不可改写 | CSP 零改动、token 不出 main、连接状态单点在 main；代价是多一跳转发，main 要实现 WS 客户端、帧代理、断线语义映射，且迁移需窗口重载承载。长期方案 |
| C. 本机 runtime 充当二级网关 | 给本机 runtime 增加上游配置，由 runtime 进程连远端并转发，main 零新增 | runtime 子进程：凭据经 spawn env 注入，受子进程 env 出站契约约束（docs/architecture/env-propagation-boundary.md）；该文件与 env 构造在 main 侧，实验命令改写不到 | main 零改动；代价是 runtime 从单一 server 角色变成 server 兼客户端，本机 runtime 崩溃即断远程链路，双角色并存时端口与生命周期耦合。否弃 |

层归属取舍（同类职责的候选落点逐层比较）：

1. 连接持有方落在 Electron main（apps/electron/main/remote-link/），不落 renderer（方案 A）也不落 runtime（方案 C）。理由：三条约束都指向 main——CSP 不放宽、凭据不进 renderer、连接状态要供菜单 / 托盘 / 通知消费；main 已是 supervisor 与 IPC 网关的所在层，远程目标是 supervisor「本机 spawn」之外的第二 target，归同一层。
2. 凭据存储落在 main + OS keychain（safeStorage），不落 renderer localStorage（方案 A 的既有形态）、不落 runtime 数据目录（runtime 是 server，不该知道客户端凭据）。renderer 只拿剥离 token 的 RemoteHostView。
3. runtime.restart 帧的处理落在 runtime 传输层拦截位（与 auth 同位），不落业务 handler 层。理由：进程退出码语义归连接生命周期，业务 handler 不应感知进程生死。
4. 目标迁移落在窗口重载（main 重载已加载窗口），不落 core 侧显式迁移语义。理由：core 快照仲裁以 seq 为幂等基准、RuntimeLink 透传 seq，同 seq 迁移广播不会被消费；core 侧迁移语义需要「同 seq 内容比对 + 防陈旧拉取回退」，列为 M2 候选。代价是切换时窗口重载一次。
5. restart 的 supervisor 分类落在既有退出分类函数（crash / suppressed 之外新增一类），不另起自动重启通道。理由：复用退出分类机制是原句要求，且避免与「意外退出不自动重启」的既有语义打架；该取舍与 ADR-0190 的关系见论据 A15、A16。

### 方案依赖的论据清单

下列论据只登记不核实；逐条核实与三分类（事实 / 推断 / 虚构）由下一环节在 fact-check.md 完成。D1 顺读线索写在括号内，不是核实证据。

- A1 桌面 renderer 的 CSP `connect-src 'self' ws://localhost:*` 硬编码，禁止连任何非 localhost 的 WS（见 packages/renderer/index.html:37）——方案 B「CSP 零改动」与方案 A「必须放宽 CSP」同时成立的前提。
- A2 桌面 renderer 恒走本地：`resolveConnectionMode` 按 ipc 是否注入裁决，桌面壳无条件注入——远程模式下 renderer 仍连 ws://localhost:<代理端口>，core 装配层零改动（设计文档现状基线）。
- A3 runtime 是纯 Node 程序，可脱离 Electron 以 `--remote-access --port` 裸跑——全部实机 case 与 taiji-server 形态 B 的前提（T1 至 T5 以此起动）。
- A4 server 侧鉴权只认 token 不认客户端形态（connection-manager 的 isAcceptedToken）——任意 WS 客户端可连，main 作客户端无需 server 侧放行改动。
- A5 core 快照仲裁以 supervisor seq 为幂等基准（seq ≤ 期望即跳过）——「迁移 = 窗口重载」与「seq 原样透传」的前提。
- A6 `webContents.send` 是 main 到 renderer 推送的唯一出口，可按通道拦截装饰——RUNTIME_PORT 推送装饰挂点的前提（apps/electron/main/remote-link/send-decorator.ts）。
- A7 Electron `safeStorage.isEncryptionAvailable()` 在 macOS 为 true，密钥由 OS keychain 托管——「凭据进 keychain」的前提；探针无法在 node 内触达真实 keychain，故只能人工验收。
- A8 `ws` 库在接收侧自动回 pong，`ws.ping()` 为协议层帧——server 心跳与 client RTT 测量的前提（T4、B5 已在真实连接上观察到 ping 计数与 rttMs）。
- A9 supervisor 退出分类 `classifyRuntimeExit` 可新增 requested-restart，优先级在 suppressed 之后——stopping 或 before-quit 在场时维持 suppressed，避免双 spawn。
- A10 `REMOTE_TOKEN_HEX64` 判据与 server 侧 remote token 生成判据同源，validators 与 parseConnectionString 复用它——防「能保存、连不上」的判据分叉。
- A11 `atomicWriteJsonFile` 支持 mode 与 fsync 选项——存档 0600 + fsync 原子落盘的前提（apps/electron/main/utils/atomic-write-json.ts）。
- A12 auth.result 的 hostInfo 为嵌套形态（payload.hostInfo）且这是协议 SSOT（ packages/shared/src/protocol.ts 的 ServerMessageMapBase「auth.result」条目）；runtime 按嵌套发送（见 packages/runtime/src/transport/connection-manager.ts 的 buildHostInfo），main 侧 controller 按嵌套读取（见 apps/electron/main/remote-link/frames.ts 的 extractHostInfo）——两侧形态一致是首连成立的前提，读平铺形态的漂移即缺陷发现 F1（实机探针复现，已修复）。
- A13 ws 的 `close()` 在连接尚未建立时触发 abortHandshake 并异步派发 error 事件（「WebSocket was closed before the connection was established」）；controller 清场统一走 terminateQuietly（见 apps/electron/main/remote-link/frames.ts 的 terminateQuietly：摘除业务监听后挂常驻 no-op error 消费者、一律 terminate）——异步 error 被就地消费，握手超时路径不再产生未捕获异常（缺陷发现 F2 的修复落点，实机探针当时复现）。
- A14 controller 单测替身的 auth 回执形态与真实 runtime 同构（见 apps/electron/main/test/fake-remote-runtime.ts 的 sendAuthReply，hostInfo 嵌套 payload.hostInfo）——F1 的根因「替身与真实源不一致（替身平铺、真实嵌套）致单测全绿、实机首连必败」已在替身侧对齐收口。
- A15 ADR-0190 时间阈值判死禁令与白名单①（远程网络调用超时）：controller 的连接 / 握手 / ack 超时与两侧心跳属白名单；断线退避重连（不限次）是否属禁令中的「退避自动恢复」需裁决。
- A16 ADR-0122 事实驱动原则第 ⑦ 条（内核不建自动重试 / 自动恢复）与项目规则「runtime 意外退出不自动重启」：requested-restart 的自动重新拉起以用户请求为前提，是否构成回潮需裁决。
- A17 e2e 登记表的看护目录（scope 前缀与资产族目录）不含 docs/——探针落 docs/remote-connect/probes/ 不触发暂存登记门禁（docs/testing/e2e-map.json）。
- A18 全仓 lint（`eslint .`）覆盖 docs/ 下的 .mjs（根 ignores 未排除 docs/）——探针须 lint 干净（D1 顺读线索：对探针目录跑 eslint 退出码 0）。
- A19 runtime 构建产物落在 apps/electron/dist/runtime 之下（gitignore 不入库）——T1 至 T5 运行前须 `pnpm --filter @taiji/runtime run build`；缺产物时五条全红。
- A20 设计原句的 hostInfo 字段 `uptime` 与实现的 `startedAt` 不一致——需裁决以哪边为准。裁决（2026-12-02）：两边都要——uptime 按原句落地（server 单调计时），startedAt 保留为契约预留字段（M1 无展示点）。
- A21 设计原句「主机管理列表（在线/离线状态、最后连接时间、编辑/移除）」中的在线 / 离线状态在设置页未实现（列表行只有最后连接时间）——需裁决是否属 M1。裁决（2026-12-02）：语义 = 当前连接态；M1 列表行标「已连接」（当前会话所连记录），可达性探测不做。
- A22 设计原句「服务端「远程访问」面板新增「复制连接串」」既不在范围裁决的 M1 清单、也不在裁剪清单，分支未改该面板——边界歧义，需裁决。裁决（2026-12-02）：入口归 M2；M1 兜底 = 服务端启动时 stdout 直出完整连接串，客户端词条指向服务端启动输出。落盘掩码终态：完整串只进一次性 stdout（runtime 经 process.stdout.write 直写，不进自身日志——tee 只拦 console.*）；桌面形态 supervisor 把子进程 stdout 转写进 main 日志前掩码 token 段（保留前 4 位 + …，不可复原）。依据：凭据只进一次性 stdout（面向当前用户的终端），持久化日志一律掩码（Jenkins 初始密码 / Grafana / Postgres 同款惯例）；诊断包（导出日志尾部）因此不含完整 token。
- A23 设计原句提及 runtime.status RPC，但用户裁决 ③ 与范围裁决只点名 runtime.restart——归属需裁决。裁决（2026-12-02）：runtime.status 不进 M1（rl:get-status 与 /health 已覆盖存活查询），归 M2 远程管理面（与 clients.list 同批）。
- A24 需求来源清单登记的第 4 笔提交 SHA 为 951d46a55，盘上同名提交为 0ef612659——疑为 amend 或 rebase，评审对象以盘上为准。
- A25 代理与控制器的告警出口是 console.warn（main.ts 装配时未注入 mainLogger）——是否违反 main 日志落盘约定需核实。
- A26 dev-0.13.8 已领先分支 1 笔提交，`git diff dev-0.13.8..HEAD` 会混入 dev 侧改动——评审范围应以合并基为基线，分支真实改动为 55 个文件。
- A27 `config.getTimeout` 与 `runtime.readiness` 在 CLIENT_MESSAGE_TYPES 有登记但 runtime 回 unknown_type——存量现象，与本特性无关；探针的透传断言改用 session.list。
- A28 tsx 可在 node 内加载 main 侧无 electron 运行时依赖的 TS 源（controller、host-store），故 B1 至 B5 能在进程内驱动真实实现；runtime-supervisor.ts 依赖 electron 不能这样加载——退出分类只能静态核对或 GUI 人工验收。

论据核实表（空表头，核实留下一环节；三分类结果写入 fact-check.md）：

| 编号 | 论据 | 分类 | 证据（文件:行号 或探针输出） | 说明 |
|---|---|---|---|---|

### 开关与状态转移

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 远程连接相位 | idle | rl:connect（直连或按存档） | 命令通道（renderer 经 IPC） | 同会话 | 否 | T1,B1 |
| 远程连接相位 | connected | 上游断开（本端未发起） | 自动路径（上游 ws close 事件） | 同会话 | 否 | B3 |
| 远程连接相位 | connected | rl:restart-runtime（上游就绪）收到 ack | 命令通道（renderer 经 IPC） | 同会话 | 否 | B1 |
| 远程连接相位 | connected（改连另一目标） | rl:connect | 命令通道（renderer 经 IPC） | 同会话 | 否 | 表外登记 |
| 远程连接相位 | failed | rl:disconnect | 命令通道（renderer 经 IPC） | 同会话 | 否 | 表外登记 |
| 远程连接相位 | reconnecting（上游未就绪） | rl:restart-runtime | 命令通道（renderer 经 IPC） | 同会话 | 是 | B3 |
| 本机 runtime 重启语义 | 远程连接非活跃（idle 或 failed） | rl:restart-runtime | 命令通道（renderer 经 IPC） | 同会话 | 是 | B4 |
| 目标迁移（窗口重载） | idle 进入 connected（迁入） | onTargetMigration 触发 | 自动路径 | 同会话 | 是 | B1 |
| 目标迁移（窗口重载） | reconnecting 往返 connected（remote 内部） | onTargetMigration 触发 | 自动路径 | 同会话 | 是 | B1,B3 |
| 目标迁移（窗口重载） | 首连即失败（从未迁入） | onTargetMigration 触发 | 自动路径 | 同会话 | 是 | B2 |
| 目标迁移（窗口重载） | 已建立会话断开或终态失败（迁回） | onTargetMigration 触发 | 命令通道（rl:disconnect）与自动路径（终态失败收尾） | 同会话 | 是 | B1,B3 |
| 本机 supervisor 快照 | 远程连接非活跃 | decorateSnapshot 与 RUNTIME_PORT 推送 | 自动路径 | 同会话 | 是 | B1,B2 |
| 本机 supervisor 快照 | 远程连接活跃 | decorateSnapshot | 自动路径 | 同会话 | 是 | B1 |
| remote token | 任意 | rl:hosts:list 回执、rl:get-status 快照与 rl:status-updated 推送 | 命令通道（renderer 经 IPC） | 同会话 | 是 | B1 |
| 代理下游连接 | 未认证 | 首帧非 auth 或 spawn token 错误 | 命令通道（本机 ws 客户端） | 同会话 | 是 | B1 |
| 代理下游 RPC | 上游未就绪（reconnecting） | 带 id 的请求帧 | 命令通道（本机 ws 客户端） | 同会话 | 是 | B3 |
| 重连退避 | 重连遇令牌被拒、版本不兼容、协议错误 | 重连尝试失败 | 自动路径 | 同会话 | 是 | B3 |
| 版本协商 | protocolVersion 缺失或不等于客户端常量 | 首连握手 | 自动路径 | 同会话 | 是 | B2 |
| runtime.restart 帧 | 未认证连接 | 收到 runtime.restart | 命令通道（远端 ws 客户端帧） | 同会话 | 是 | T3 |
| runtime.restart 帧 | 已认证连接 | 收到 runtime.restart | 命令通道（远端 ws 客户端帧） | 同会话 | 否 | T1 |
| remote token 校验 | server 侧 | 收到错误 token 的 auth | 命令通道（远端 ws 客户端帧） | 同会话 | 是 | T2 |
| server 心跳 | 连续 2 次 ping 无 pong | 心跳计时器判满 | 自动路径 | 同会话 | 否 | T4 |
| hostInfo 回传 | 裸跑（无实例标识 env） | auth 成功应答 | 自动路径 | 同会话 | 是 | T5 |

表外登记（有保护语义、由单测覆盖，未升格为独立实机 case，缺口登记在 acceptance.md「覆盖缺口」）：其一，主机存档行为——remote-link-host-store 单测 21 条（round trip、0600 权限、密文 envelope、损坏容错、token 保留语义）+ remote-link-archive-connected 单测 4 条（name 回退与截断、落档 id 回写、写盘失败不传播），共 25 条；覆盖主机存档的损坏容错（非法 JSON / 解密失败 / 记录不合法 → 空表 + 告警，不崩溃、不部分放行）与存档 CRUD 的 token 保留语义（编辑留空保留原值）。其二，相位转移两行（上表「表外登记」）——connected 改连清场重建（apps/electron/main/test/remote-link-controller.test.ts「connect 串行化：后到的 connect 先清前一个远程态」）与 failed disconnect 回 idle（同文件「disconnect 回 idle」）。

renderer 一腿的切换收敛（见 packages/core/src/transport/use-connection.ts 快照裁决的既有行为）：切主机时旧目标的同 seq RUNTIME_PORT 推送早于 onclose 到达会被 seq 幂等行拒绝；随后 onclose 把 renderer 推进 failed 时，同 seq 快照经 failed 态豁免被接受，恢复入口不失效。

## 验收是什么

本次验收的特点：实现已在盘上，验收出卷与实现分离；重点有两处——server 侧协议契约在真实 runtime 构建产物上逐条成立（主干全部真机），main 统一网关对该真实 runtime 的端到端行为成立（进程内驱动真实 controller 源码，注入端口按生产装配形态）。界面外观与 Electron 进程内行为（supervisor 分类、窗口重载、keychain）走人工验收点，不进 case 表。验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

任务根：
- docs/remote-connect/
- AGENTS.md
- docs/adr/decisions.md
- docs/testing/domain-slices/remote-access.json
- packages/shared/src/
- packages/runtime/src/transport/connection-manager.ts
- packages/runtime/src/transport/__tests__/
- packages/runtime/src/utils/connection-hints.ts
- packages/runtime/src/utils/__tests__/connection-hints.test.ts
- packages/runtime/src/index.ts
- packages/runtime/test/route-coverage.test.ts
- apps/electron/main/remote-link/
- .githooks/check-test-extremes.mjs
- eslint.config.mjs
- apps/electron/main/gateway/
- apps/electron/main/interfaces.ts
- apps/electron/main/main.ts
- apps/electron/main/supervisor/runtime-supervisor.ts
- apps/electron/main/supervisor/process-control.ts
- apps/electron/main/test/
- apps/electron/preload/preload.ts
- packages/renderer/src/components/remote-link/
- packages/renderer/src/components/settings/remote-link/
- packages/renderer/src/components/settings/SettingsModal.vue
- packages/renderer/src/components/shell/AppShell.vue
- packages/renderer/src/components/sidebar/SessionList.vue
- packages/renderer/src/components/sidebar/Sidebar.vue
- packages/renderer/src/composables/useRemoteLink.ts
- packages/renderer/src/composables/__tests__/
- packages/renderer/src/lib/ipc.ts
- packages/renderer/src/lib/content-slots.ts
- packages/renderer/src/stores/remote-link.ts
- packages/renderer/src/__tests__/components/settings/settings-nav-derivation.test.ts
- packages/ui/src/locale/
- scripts/check-session-hidden-surface.mjs

禁改路径：
- packages/renderer/index.html
- packages/core/src/
- packages/mobile-renderer/
- packages/runtime/src/services/
- packages/shared/src/constants.ts
- extensions/
- docs/remote-connect/design.md
- docs/remote-connect/acceptance.md
- docs/remote-connect/api.md
- docs/remote-connect/fact-check.md

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| server-protocol | runtime 侧协议增量：hostInfo 回传、心跳判死、restart 受控退出与未认证丢弃、裸跑缺省分支 | 无（主干 T1 已含同链路的正向路径） | T2,T3,T4,T5 |
| main-gateway | main 统一网关：controller 状态机、本地代理、主机存档、rl:* 处理器与 preload 桥 | server-protocol | B1,B2,B3,B4,B5 |
| renderer-ui | 连接对话框三态、侧栏分组与状态条、设置远程主机页、locale 双侧词条 | main-gateway | B1（相位推送契约）、B6（结构文案锚）；逐值外观为人工验收点 |
| shared-contracts | 连接串编解码、rl:* 通道常量、协议登记（ClientMessageType / ServerMessageType 新成员） | 无 | B7 |
| security-boundary | CSP 零改动、renderer 不出网、token 不出 main、keychain 加密落盘 | main-gateway | B1（token 不出 main 的运行时事实）、B8（静态边界）；存档行为由 host-store 单测覆盖、keychain 实加密为人工验收点 |

说明：枝按契约新面与高风险在前排序；主干 T1 为 server 侧第一条端到端路径（真 runtime 起动 + 握手 + 受控重启），T2 至 T5 是同链路的边界情形，全部真机。主路径正确性必需的边界情形随所在枝交付，异常处理与加固同枝交付，不单独立枝。

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| local 模式零变化：未连远程时不持有 socket 与定时器，快照原样透传同一引用 | 可靠性 | 现有本机用户在不用远程功能时也承担新代码的行为差（快照被复制、推送被拦截） | 立即——每次启动都经过该路径 |
| 降级统一出口：连接失败统一收敛为失败分类闭集，上游未就绪统一回 upstream_unavailable 错误信封，不各入口自行 try/catch | 可靠性 | renderer 的待决 RPC 永久悬挂、错误形态随入口漂移，界面无法按分类给恢复动作 | 天级——首个真实断网或远端重启场景即出现 |
| server 侧心跳终结僵尸连接 | 容量 | 网络切换或休眠唤醒后 server 连接池残留僵尸连接与心跳计时器，只增不减 | 月级——随远程客户端的日常网络切换累积 |
| 主机存档 remote-hosts.json 的存储格式演进：存档 envelope 含 version:1；不迁移——读侧版本不等或内容损坏即降级空表并响亮告警，重建代价 = 用户重录全部主机 | 可靠性 | 未来字段演进时旧文件被当合法数据读入，带病记录再被回写，损坏不可逆 | 首次改动存档字段时（多主机或凭据轮换落地） |
| 存档写入的原子性与权限：0600 + fsync 原子写（明文形态读侧复检权限归位，0600 是明文 token 的唯一防线） | 业务安全 | 凭据文件半写损坏导致全部主机丢失；宽权限让同机其他用户读到远程控制凭据 | 立即——首台主机保存即落盘 |
| 连接串的凭据暴露面：完整 `taiji-connect://` 串只进一次性 stdout（runtime 启动时直写终端，不进 runtime 自身日志）；持久化日志只允许掩码串（桌面形态 supervisor 转写前掩码 token 段，保留前 4 位 + …）；诊断包（导出日志尾部）因此不含完整 token | 业务安全 | token 明文随 main 日志落盘并随诊断包外带 = 远程控制凭据泄露 | 立即——首次桌面连接并导出诊断包即触及 |

存储格式演进的处置：不迁移。首版 schema 无旧格式可迁；读侧对版本不等的文件降级为空表（重建代价 = 用户重录全部主机），不写自动迁移逻辑。实现落点 apps/electron/main/remote-link/host-store.ts。

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| taiji-server 独立安装包（runtime + headless supervisor + launchd + CLI） | 范围裁决登记裁剪：归 M3；M1 以完整桌面端开远程访问作 server | 是——原句 2「只有剥离出来的 server 安装包也可以」与设计文档 §1 形态 B | M3 立项，或用户要求在无图形会话的常驻机器上部署 server |
| 服务端「已连接设备」列表（clients.list RPC） | 范围裁决登记裁剪：归 M2；M1 服务端面板零改动 | 是——设计文档 §4「服务端可见性」段 | M2 立项，或用户反馈不知道谁连着本机 |
| 远程会话列表与本地项目分组深度合并 | 范围裁决登记裁剪：deferred；M1 只做分组头占位 | 是——基准第 5 屏说明「远程分组带「远程」徽标（info 蓝），会话与本地同列表、同交互」 | M2 立项，或用户要求远程会话并入本地分组 |
| 重启入口 UI | 范围裁决登记裁剪：rl:restart-runtime 封装就绪、无界面入口 | 是——设计文档 §3 第 4 条「桌面 renderer 的 restartRuntime 按钮语义保留，远端执行」 | 用户要求在主机面板加「重启远端 runtime」入口 |
| local 与 remote 的无重载原地切换 | 范围裁决登记裁剪：M2 目标形态；M1 经窗口重载承载迁移 | 是——设计文档 §5「原型中的无重载原地切换为 M2 目标形态」 | 用户反馈切换时窗口重载不可接受，或 M2 立项 |
| 跨物理机两机互连验收 | 范围裁决原句：「远端真实两机互连（跨物理机）不在本 M1 验收范围」 | 是——原句 1「一台 mac 安装了 taiji，可以在桌面端访问另一台 mac 的taiji」 | 形态 A/B 部署验收，或首个跨机用户反馈连不上 |
| 配对协议（设备公钥 + PIN 确认） | 设计文档 §3 第 5 条标「远期」，归 M4 | 是 | M4 立项，或发生 token 经剪贴板泄露的事件 |
| wss TOFU（server 自签证书 + 客户端首连固定指纹） | 设计文档 §4 传输三档中标「M3 可选」 | 是 | 非 Tailscale 的跨网明文连接成为常态使用 |
| remote-link 专属日志文件与轮转 | 未过三个月判据：告警量小（拒绝握手 / 上游错误 / 存档损坏三类），随 main 进程既有日志出口；若论据 A25 核实为违反落盘约定，改接 mainLogger 即可，不需要独立日志面 | 否 | 单次会话 main 日志出现超过 100 条 remote-link 告警 |
| 多主机并行连接（连接池） | 设计文档把多主机归 M2；M1 裁决单主机 | 否 | M2 立项 |
| 连接历史与统计（连接次数、失败率） | 未过三个月判据：当前无消费方 | 否 | 用户要求排障时查看连接历史 |
| IPv6 括号形式的连接串地址 | 连接串以冒号定界 host，括号形式引入转义歧义；远程场景主机名与 IPv4 已够用 | 否 | 用户反馈只能用 IPv6 地址访问 server |
| 主机列表排序与分组 | 主机数量级为个位数 | 否 | 单用户保存主机超过 20 台 |
| 存档旧格式迁移 | 首版 schema 无旧格式可迁（处置见非功能表） | 否 | 首次改动存档字段或版本号时 |
| 探针脚本的 CI 固定环节 | 未过三个月判据：探针依赖 gitignore 的 runtime 构建产物，CI 承载要先补构建步骤；本轮按改动范围手动触发 | 否 | 远程互连进入 CI 固定回归清单时 |

### 编号对照

| 编号 | 含义 |
|---|---|
| 目标1 至 目标19 | 目标清单的行号（「目标」加序号），不是 case 编号 |
| T1 至 T5 | acceptance.md 的主干 case（真机：直起 runtime 构建产物） |
| B1 至 B5 | acceptance.md 的枝 case（轻量：进程内驱动 main 侧真实源码，上游为真实 runtime） |
| A1 至 A28 | 方案依赖的论据（「方案依赖的论据清单」），待下一环节三分类 |
| F1、F2 | 缺陷发现：F1 = main 侧 controller 读平铺 hostInfo 致首连必败；F2 = 握手超时路径未捕获 ws error（均已修复） |
| R1 至 R16 | fact-check.md「未核实风险」节的风险条目 |
| D1、D2 | 扎根阶段的两步：D1 种子种下（本稿所在环节）、D2 论据核实 |
| M1、M2、M3、M4 | 设计文档里程碑：M1 客户端最小可用、M2 桌面集成与多主机、M3 taiji-server 独立包、M4 配对协议 |
