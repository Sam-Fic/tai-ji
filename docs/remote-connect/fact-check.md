# 事实核查文档：桌面端远程互连 M1（运行 rl-m1）

分类三值：**事实**（已核实，证据 = 文件:行号 或探针输出）、**推断**（合理推导未核实，须登记进「未核实风险」）、**虚构**（无依据臆断——须写明处置并删除依赖它的方案分支）。
纪律：最终设计只准建立在事实上；推断须升级为事实或进「未核实风险」；虚构作废。

本稿状态：扎根第 2 步（D2）定稿。核实方式 = 两路深评核实者并行（甲：外部接口簇 19 条；乙：环境与方案前提簇 9 条）+ 宿主两道亲核（① A5 引用行与源码机械比对一致；② 修正替身后重跑 B2/B1 探针与登记结论一致）。逐条完整证据在运行目录：`.run/tree-plant/rl-m1/d2-甲.md`（含 `d2-甲/source-excerpts.txt` 行号源码摘录与 35 个取证文件）、`.run/tree-plant/rl-m1/d2-乙.md`（含探针日志、ADR 与规则原文粘贴、git 取证）。本表证据列为压缩引用，行号口径 = HEAD 0349b1924（修复前对照行号单独标 `^`）。

## 环境盘点

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | `pnpm test`（node scripts/run-daily-tests.mjs，按域分流） | package.json:17 |
| 类型检查入口 | `bash scripts/pr-pre-merge.sh --skip-tests --quiet`（typecheck 三处 + lint 全仓；lint 步覆盖 docs/ 下的 .mjs，探针已被覆盖实证：eslint.config.mjs 全局 ignores 无 docs/ 条目） | scripts/pr-pre-merge.sh:309 与 eslint.config.mjs:23-89 |
| 真机验证入口 | 项目入口 = verify-taiji 技能（dev 实例后台启动 + CDP 体检 + 证据三件套）；本特性实机 case 的直接入口 = docs/remote-connect/probes/ 探针（直起 runtime 构建产物，main 侧组件经 tsx 进程内驱动），运行前置 `pnpm --filter @taiji/runtime run build` | .agents/skills/verify-taiji/SKILL.md 与 docs/remote-connect/probes/lib.mjs |
| 登记清单（新增测试或探针文件须登记的清单） | 新增 vitest 测试文件登记到域切片（本特性所在域：docs/testing/domain-slices/remote-access.json，同域另含 settings.json 与 sidebar.json 的界面测试；pre-commit 强制）；playwright e2e 登记 docs/testing/e2e-map.json；docs/remote-connect/probes/ 下的探针不在登记看护范围内（e2e 看护根 121 个中 docs/ 下仅 docs/testing/domain-slices/，实跑 `select-affected-e2e.mjs --check --base dev-0.13.8` PASS） | docs/testing/domain-slices/remote-access.json 与 scripts/select-affected-e2e.mjs:70-94 |

## 论据三分类表

论据全文见 design.md「方案依赖的论据清单」。分布：事实 22 条（其中 2 条带部分不符、3 条为「缺陷已修复」的复核）、待裁决 6 条（三要素草案在 `.run/tree-plant/rl-m1/d2-乙.md` 第三节，最终裁决权在用户）。虚构 0 条。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| A1 | 桌面 renderer CSP 的 connect-src 硬编码为 `'self' ws://localhost:*`，禁止连非 localhost 的 WS | 事实 | packages/renderer/index.html:37 原文粘贴（d2-甲.md A1 行）；全仓 grep 仅此一处应用 CSP；分支未改该文件（diff 为空） | B8 已把「CSP 原值未放宽」固化为静态断言 |
| A2 | 桌面 renderer 恒走本地（resolveConnectionMode 按 ipc 注入裁决），远程模式下 core 装配层零改动 | 事实 | use-connection.ts:478-481（mock 优先于 ipc）；renderer/composables/useConnection.ts:46-57 无条件注入 ipc；分支对 packages/core 的 diff 为空 | 精确表述：裁决顺序 mock 优先；非 mock 构建下桌面 renderer 恒走本地 |
| A3 | runtime 是纯 Node 程序，可脱离 Electron 以 --remote-access --port 裸跑 | 事实 | runtime-upstream 五探针全绿（d2-乙/runtime-upstream-*.log）；构建产物对 electron 模块的命中仅 1 处注释 | 边界：探针只覆盖「进程脱离 Electron + WS 协议面」；插件目录与移动壳托管在裸跑形态未验证 |
| A4 | server 侧鉴权只认 token 不认客户端形态（isAcceptedToken） | 事实 | connection-manager.ts:349-353、384-390 原文粘贴；无 verifyClient、无 origin 判别 | 精确表述：持有有效 token 的任意 WS 客户端可连 |
| A5 | core 快照仲裁以 supervisor seq 为幂等基准（seq ≤ 期望即跳过） | 事实 | use-connection.ts:297-307 原文粘贴 + 仲裁单测通过；宿主亲核①比对一致 | 例外两处：failed 态豁免、auth 拒绝抑制态。「迁移 = 窗口重载」依赖的正是同 seq 被跳过 |
| A6 | webContents.send 是 main 到 renderer 推送的唯一出口，可按通道拦截装饰 | 事实（含 1 项推断） | supervisor 广播点 :366/:413、main.ts:333 挂装饰器、send-decorator.ts:47-49 拦截实现 + 4 条单测 | 推断项：真实 Electron webContents 上覆盖 send 属性需 GUI 人工验收 |
| A7 | Electron safeStorage 在 macOS 加密可用，密钥由 OS keychain 托管 | 事实（文档级；本机运行时未实证） | 官方文档条件句「On MacOS, returns true if Keychain is available」+ electron.d.ts:11835-11842 同句；实现有不可用分支（明文兜底 + 告警，host-store.ts:270-286） | 论据「macOS 为 true」是条件句；真实 keychain 路径人工验收 |
| A8 | ws 库接收侧自动回 pong，ws.ping() 为协议层帧 | 事实 | ws 8.21.0 websocket.js:1251 autoPong、:388 ping 走协议层帧 + 微探针（ping 1 次 → 收 pong 1 次，无 message 事件）+ 实机 T4/B5 | |
| A9 | classifyRuntimeExit 可新增 requested-restart，优先级在 suppressed 之后 | 事实 | runtime-supervisor.ts:81-88 原文粘贴 + 真值表单测 6 条通过（含 stopping/appQuitting 维持 suppressed） | 已落地并接线（消费侧 :509-525） |
| A10 | REMOTE_TOKEN_HEX64 判据与 server 侧 remote token 生成判据同源 | 事实 | shared/remote-access.ts:52 正则 + store.ts:43-46 生成（randomBytes(32).hex）+ validators.ts:48-50 消费；2000 次生成全部匹配 + 大写/位数/非 hex 反例被拒 | 大写 hex 被拒（基准表单校验带 i 标志与实现不一致，见 R13） |
| A11 | atomicWriteJsonFile 支持 mode 与 fsync 选项 | 事实 | atomic-write-json.ts:60-64 签名 + :71-74 fsync + :80 chmod；host-store.ts:277/:289 以 0600+fsync 调用；实跑产物权限 0600 | 存量偏差：缺省调用固定 0666 不受 umask 约束（该文件本分支未改，见风险 R-甲2） |
| A12 | auth.result 的 hostInfo 为嵌套形态且是协议 SSOT；runtime 按嵌套发送；main 侧 controller 曾读平铺——首连必败（缺陷 F1） | 事实（缺陷已修复，0349b1924） | 协议 SSOT protocol.ts:2851；runtime 发送 connection-manager.ts:363-370；修复后读嵌套 frames.ts:46-52、controller.ts:513；修复前平铺读法见 `0349b1924^` | 修复后 T1/B1 全绿；「版本不等」分支曾只由单测覆盖，探针替身已同步嵌套化并由 B2 覆盖 |
| A13 | ws 的 close/terminate 在连接未建立时异步派发 error；terminateQuietly 摘光监听致未捕获异常（缺陷 F2） | 事实（缺陷已修复，0349b1924） | ws websocket.js:304-307、:1121（nextTick emit）原文粘贴；修复后 terminateQuietly 挂常驻 no-op 'error' 消费者（controller.ts:694-699、proxy-server.ts 同款）+ 微探针复现与验证（d2-甲/a8-a13-ws-behavior.txt） | B2 timeout 用例通过 |
| A14 | controller 单测替身发送平铺 hostInfo，与真实 runtime 不一致 | 事实（替身已嵌套化，0349b1924） | 修复前 `0349b1924^` fake-remote-runtime.ts:75-87 平铺原文；修复后 :75-92 嵌套 | 「替身未从真实源生成」修复后仍成立（手写字面量、无机械对账）——修剪 card-07 的对账点 |
| A15 | 断线退避重连（不限次）是否属 ADR-0190 禁令中的「退避自动恢复」，需裁决 | 待裁决（事实面已核） | 禁令原文项目 AGENTS.md:85（非全局）；白名单①只放行「远程网络调用超时」不放行「重试」；盘上 5 处时间决策代码行号与原文（d2-乙.md A15 节）；仓内先例 6ede17cc1 删除 core ws-client 自动重连 | 三要素草案见 d2-乙.md 第三节；连接/握手/ack 超时落白名单①字面内，无争议 |
| A16 | requested-restart 的自动重新拉起是否与 ADR-0122 及「意外退出不自动重启」规则冲突，需裁决 | 待裁决（事实面已核） | 规则原文项目 AGENTS.md:120（绝对句）；盘上 = 有请求的单次拉起（无时间判定、无重试循环，runtime-supervisor.ts:81-89、509-525）；例外声明只在代码注释 :31-33，规则与 ADR 无登记 | 三要素草案见 d2-乙.md；另记语义不对称：本机 restartRuntime 幂等不重启、远端 restart 总杀健康 runtime |
| A17 | e2e 登记表的看护目录不含 docs/ | 事实（措辞收窄：docs/ 下唯一看护根是 docs/testing/domain-slices/） | select-affected-e2e.mjs:70-94 判定函数 + 实跑门禁 PASS、对照组未登记文件被红 | 探针落 docs/remote-connect/probes/ 不触发登记门禁 |
| A18 | 全仓 lint 覆盖 docs/ 下的 .mjs | 事实 | eslint.config.mjs:23-89 ignores 无 docs、:701 覆盖 .mjs；实跑探针目录 eslint 退出 0 + 反向对照报错退出 1 | |
| A19 | runtime 构建产物是 gitignore 的构建产物，探针运行前须先构建 | 事实 | .gitignore:10 dist/ + check-ignore 实证；缺产物对照（沙箱拷贝）五探针全 FAIL | 本次已构建（d2-甲/00-runtime-build.txt） |
| A20 | 设计原句的 hostInfo 字段 uptime 与实现的 startedAt 不一致 | 待裁决（事实面已核） | 设计原句 6 字段（含 uptime）；实现 7 字段（startedAt + 多出 osVersion）；startedAt 消费方仅 frames 校验透传，renderer 零引用；design.md 目标2「语义等价」说明不成立（startedAt 是瞬时值，uptime 是时长；跨机时钟差直接进差值） | 三要素草案见 d2-乙.md；另有 server 侧 /health 已有 uptime 先例（connection-manager.ts:227） |
| A21 | 设计原句的「在线/离线状态」在设置页未实现 | 待裁决（事实面已核） | RemoteLinkPage.vue:26-42 行内只有 name/host:port/lastConnectedAt；基准里该状态语义 = 当前连接态（点断开即变离线，baseline:763），design.md 目标15 读成了可达性——两种读法相反 | 三要素草案见 d2-乙.md；基准里该行还带延迟（在线 · 12ms） |
| A22 | 服务端「复制连接串」入口的归属是边界歧义 | 待裁决（事实面已核） | 分支未改服务端面板（相关目录 diff 0 文件）；M1 清单与裁剪清单均漏登记；新增 8 条词条指向不存在的入口，且服务端现有「复制链接」产出 http 形态、客户端 parse 只认 taiji-connect:// 前缀——照词条操作必然失败 | 三要素草案见 d2-乙.md（三种收法代价已列） |
| A23 | runtime.status RPC 的归属需裁决 | 待裁决（事实面已核） | 设计文档 §3 标题把 status 并入「已裁决：进 M1」，§6/§7 与用户原话只点名 restart；盘上无 runtime.status 帧；rl:get-status 是 main 侧链路状态缓存，非 server 侧实时状态 | 三要素草案见 d2-乙.md；server 侧已有无认证 HTTP /health 作存活查询 |
| A24 | 需求来源清单登记的第 4 笔提交 SHA 与盘上不一致 | 事实 | reflog 实证为 amend（951d46a55 → 0ef612659，diff 仅 fake-remote-runtime.ts +153）；需求清单已更正（本运行） | 宿主裁决「amend 所致、以盘上为准」与盘上事实一致 |
| A25 | 代理与控制器的告警出口是 console.warn，未注入 mainLogger | 事实（无约定违反，存在可追溯性缺口） | controller.ts:260、proxy-server.ts:94 裸 console.warn；mainLogger 无成文约定（eslint no-console 不辖 main、constraints.json 无规则；29 文件裸 console vs 18 文件 mainLogger）；打包版 stdout 无人收集（main-logger.ts:4-5）——告警在打包版不可追溯 | host-store.ts 另有 8 处 console.error、2 处 console.warn 同性质 |
| A26 | dev-0.13.8 已领先分支 1 笔，评审范围应以合并基为基线（分支真实改动 55 个文件） | 事实（部分不符：55 应为 63） | rev-list 左右计数 1/6；合并基 58ce8429c；`diff dev-0.13.8...HEAD` 63 文件（55 为修复提交前口径，0349b1924 新增 8 文件）；两点 diff 混入 dev 侧 10 文件 | 范围核对按合并基三点 diff |
| A27 | config.getTimeout 与 runtime.readiness 有登记无 handler（存量，与本特性无关） | 事实 | CLIENT_MESSAGE_TYPES 登记行 protocol.ts:486/:534；route-coverage.test.ts:42/:46 豁免注释；实机发帧回 unknown_type（d2-甲/a27-unknown-type.txt）；登记来自 9caddc1dc6（2026-11-10），本分支仅新增 runtime.restart 一行 | 探针透传断言已改用 session.list |
| A28 | tsx 可在 node 内加载 main 侧无 electron 依赖的 TS 源；runtime-supervisor.ts 不能 | 事实（末句不符） | 七个 TS 源 tsx 加载成功；runtime-supervisor.ts 经 mobile-dist.ts 引入链报 electron 无 app 导出；不符项：classifyRuntimeExit 是导出纯函数，vitest mock electron 后可直接驱动且已有 6 条用例 | 仍需 GUI 的只剩真实 main 进程内的重新拉起与窗口重载 |

## 外部接口核实表

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| WS auth 握手（客户端 → server） | 首帧 `{type:'auth', payload:{token}}` → 回 `auth.result`，载荷 `{ok, reason?, runtimeId?, hostInfo?}`，hostInfo 嵌套 RuntimeHostInfo（7 字段） | protocol.ts:2851（协议 SSOT）+ connection-manager.ts:363-370（发送）+ frames.ts:46-52（客户端解析） | T1,T2,T5,B1,B2 |
| runtime.restart 帧 | 已认证受理回 ack（id 回填）→ 100ms 后 exit(193)；未认证静默丢弃 | connection-manager.ts:319-322 拦截位、:455-471 处理 | T1,T3,B1 |
| WS 心跳 | server 每 10s 协议层 ping、连续 2 次无 pong terminate；client 每 5s ping 测 RTT | connection-manager.ts:62-65、424-446 + controller.ts:664-680 | T4,B5 |
| close code 语义（renderer 侧 core ws-client） | 任何关闭码 → failed 终态、不自动重连；1001 额外触发计划内关停文案信号 | ws-client.ts:495-505 原文粘贴 | B1,B3（下游保持连接语义的依据） |
| upstream_unavailable envelope | 上游未就绪时带 id 的下游 RPC 回 `{type:'error', id, payload:{code:'upstream_unavailable'}}`；无 id 帧静默丢弃 | proxy-server.ts:274-276、315-323 | B3 |
| safeStorage 三方法 | isEncryptionAvailable / encryptString / decryptString（同步，Electron 46 起移除同步形态）；macOS 条件可用，不可用走明文兜底 + 告警 | electron.d.ts:11835-11842 + host-store.ts:270-286 | 单测 24 条（替身）；真实 keychain 人工验收 |
| webContents.send 装饰挂点 | 按通道拦截 RUNTIME_PORT 载荷装饰（send 属性覆盖） | send-decorator.ts:47-49 + 单测 4 条；真实 webContents 生效性人工验收 | B1（替身 webContents） |
| classifyRuntimeExit | 纯函数（stopping/appQuitting → suppressed；exitCode=193 → requested-restart；否则 crash） | runtime-supervisor.ts:81-89 + 真值表单测 | 单测（vitest mock electron）；真实 main 进程行为人工验收 |
| atomicWriteJsonFile | (path, data, {mode, fsync}) 原子写 | atomic-write-json.ts:60-80 + host-store 调用点 + 权限实跑 | 单测（0600 权限断言） |
| parseConnectionString / formatConnectionString | 纯函数；taiji-connect://<host>:<port>/<token>，整串拒绝 | shared/remote-link.ts:175-201 | B7 |
| resolveConnectionMode | mock → ipc → remote 三级裁决；桌面壳恒注入 ipc 故恒 local | use-connection.ts:478-481 + renderer 装配 :46-57 + 单测 | B1（renderer 经 localhost 代理端口连接的实机形态） |

每行至少被一条 case 覆盖；safeStorage 真实 keychain 与 webContents 真实例的例外写明并指向人工验收点（design.md 用户可见结果清单）。

## 未核实风险

已消除（留档，修剪攻击者勿重复上报）：

- ~~R1~~（F1、F2、F3 三处缺陷）已修复并有回归：F1/F2 见 0349b1924，F3（上游断开关下游致 renderer 一腿停摆）见 96d1ce482；修复后探针 13 条全绿、main 套件 1475+ 全绿。修复本身经 D2 甲路复核（修复后行号与探针输出存证）。
- ~~R16~~（runProbe 清理不执行）已修复（0349b1924：先清扫再退出），连续多轮探针运行实测进程与目录零残留。
- ~~R7~~（需求清单 SHA 不一致）清单已更正（amend 实证 + 提交序列补全）。
- ~~R10~~（论据未核实）D2 已完成：28 条全部三分类（事实 22、待裁决 6、虚构 0）。

现行未核实风险（评审方与后续里程碑关注点）：

- R2（A15，待裁决）：断线退避重连不限次与 ADR-0190「退避自动恢复」禁令字面冲突；server 心跳判死（2 次无 pong terminate）同时命中「无响应探测判死」形态与白名单①。三要素草案：d2-乙.md 第三节 A15。触发条件：ADR-0190 形态扫描或评审方对规则适用范围提出异议。
- R3（A16，待裁决）：requested-restart 的单次自动拉起与「不再有任何自动重启」绝对句字面冲突，例外未登记进规则或 ADR；退出码作为意图载体使「token 持有者可重启 server runtime」成为 M1 新增的远程可触发中断路径。三要素草案：d2-乙.md A16。触发条件：ADR 审计按形态扫描命中 auto-respawn 事件词。
- R4（A20，待裁决）：hostInfo 的 startedAt 与设计原句 uptime 不一致（另有实现多出 osVersion）；M1 两者都无消费方。三要素草案：d2-乙.md A20。触发条件：连接确认页需要「已运行多久」展示。
- R5（A21，待裁决）：设置页主机列表无「在线/离线」标记；基准语义 = 当前连接态（非可达性），补做需状态快照暴露 activeRecordId + 双侧词条 + 行渲染。三要素草案：d2-乙.md A21。触发条件：用户在设置页找不到当前连接的主机标记。
- R6（A22，待裁决 + 一处 M1 内实际问题）：服务端「复制连接串」入口归属（三收法代价已列）；**M1 内实际问题**：新增 8 条词条指引「在服务器「设置 → 远程访问」复制连接串」，但该入口不存在且服务端现有「复制链接」的 http 形态会被客户端 parse 拒绝——照文案操作必然失败，M1 内至少要把词条改为「手动填写地址与令牌」。三要素草案：d2-乙.md A22。触发条件：用户照词条操作找不到入口。
- R7（A23，待裁决）：runtime.status 是否属「已裁决进 M1」；rl:get-status 是 main 侧缓存、回答不了「server 现在活着吗」。三要素草案：d2-乙.md A23。触发条件：评审方要求状态查询走 server 侧帧。
- R8（A25）：remote-link 告警走裸 console，打包版不可追溯（无成文约定违反，是可追溯性缺口）；改接 mainLogger 是小改动。触发条件：打包版排障需要 remote-link 告警。
- R9（甲-3，推断未复现）：装饰器挂点晚于窗口进入广播名单（main.ts:329-335 在 loadWindowContent 之后挂），远程活跃期若本机 runtime 重启与建窗重叠，窗口可能先收本地快照、后到的同 seq 装饰快照被 core 幂等跳过。触发条件：远程活跃期新建窗口且本机 runtime 恰在重启。恢复动作：复现探针（建窗与 spawn 竞争窗）或把装饰器挂点前移到 webContents 创建即包装。
- R10（甲-4，取舍登记）：裸跑 runtime（无 TAIJI_RUNTIME_ID）不回 hostInfo，controller 判 version-incompatible——开发时手起的 runtime 不能作为桌面端连接目标（connection-manager.ts:358-360 注明的不造残缺形态取舍）。触发条件：开发者困惑手起 runtime 连不上。
- R11（乙-9，文档级）：safeStorage 同步 API Electron 46 起移除（锁定 42.3.3）；macOS 同步调用可能阻塞 main 线程；未签名构建的 keychain 授权反复弹窗——均未在本机实证。触发条件：Electron 升级 / 打包签名变化。
- R12（验收缺口，登记非风险）：存档行为由 host-store 单测覆盖未升格实机 case；外观逐值与 GUI 行为（重载、supervisor 分类、keychain 实加密）为 11 处人工验收点（acceptance.md「人工验收点」）。
- R13（基准口径）：基准第 2 屏表单校验接受大写 hex（正则带 i），实现判据只收小写——细微差异已登记；若用户贴大写 token 被拒，属登记过的判据口径（A10）。

### 编号对照

| 编号 | 含义 |
|---|---|
| A1 至 A28 | 方案依赖的论据（全文在 design.md「方案依赖的论据清单」；分类与证据见本稿三分类表） |
| F1、F2 | 缺陷发现（D1 探针复现）：F1 = hostInfo 嵌套契约漂移致首连必败；F2 = terminateQuietly 异步 error 未捕获。均已修复（0349b1924） |
| F3 | 缺陷发现（D2 乙路）：上游断开时代理关下游致 renderer 一腿停摆。已修复（96d1ce482） |
| R1 至 R13 | 本节「未核实风险」条目（含已消除段引用的旧 R1/R7/R10/R16） |
| T1 至 T5、B1 至 B8 | acceptance.md 的 case 编号（主干真机 / 枝轻量） |
| 目标1 至 目标19 | design.md 目标清单行号 |
| D1、D2 | 扎根阶段两步：D1 出卷（种子种下）、D2 论据核实 |
