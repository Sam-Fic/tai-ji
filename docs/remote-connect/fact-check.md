# 事实核查文档：桌面端远程互连 M1（运行 rl-m1）

分类三值：**事实**（已核实，证据 = 文件:行号 或探针输出）、**推断**（合理推导未核实，须登记进「未核实风险」）、**虚构**（无依据臆断——须写明处置并删除依赖它的方案分支）。
纪律：最终设计只准建立在事实上；推断须升级为事实或进「未核实风险」；虚构作废。

本稿状态：扎根第 1 步（设计草稿）产物——只搭骨架、落环境盘点四行、把设计依赖的论据与风险登记齐。论据的逐条核实与三分类由扎根第 2 步完成（读真实依赖源码 / 跑探针 / 查权威文档，证据须写 文件:行号 并粘贴该行原文，或附探针输出）。下表「分类」列的「待核」是占位，root 门禁会拒收，核实后方可定稿。

## 环境盘点

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | `pnpm test`（node scripts/run-daily-tests.mjs，按域分流） | package.json:17 |
| 类型检查入口 | `bash scripts/pr-pre-merge.sh --skip-tests --quiet`（typecheck 三处 + lint 全仓；lint 步覆盖 docs/ 下的 .mjs） | scripts/pr-pre-merge.sh:309 |
| 真机验证入口 | 项目入口 = verify-taiji 技能（dev 实例后台启动 + CDP 体检 + 证据三件套）；本特性实机 case 的直接入口 = docs/remote-connect/probes/ 探针（直起 runtime 构建产物，main 侧组件经 tsx 进程内驱动），运行前置 `pnpm --filter @taiji/runtime run build` | .agents/skills/verify-taiji/SKILL.md 与 docs/remote-connect/probes/lib.mjs |
| 登记清单（新增测试或探针文件须登记的清单） | 新增 vitest 测试文件登记到域切片（本特性所在域：docs/testing/domain-slices/remote-access.json，同域另含 settings.json 与 sidebar.json 的界面测试；pre-commit 强制）；playwright e2e 登记 docs/testing/e2e-map.json；docs/remote-connect/probes/ 下的探针不在 e2e-map 看护目录内，无须登记（论据 A17，待核） | docs/testing/domain-slices/remote-access.json 与 scripts/select-affected-e2e.mjs |

## 论据三分类表

论据全文见 design.md「方案依赖的论据清单」；此处逐条占位，待核实后填分类、证据与说明。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| A1 | 桌面 renderer CSP 的 connect-src 硬编码为 `'self' ws://localhost:*`，禁止连非 localhost 的 WS | 待核 | 待核 | 线索：packages/renderer/index.html:37 |
| A2 | 桌面 renderer 恒走本地（resolveConnectionMode 按 ipc 注入裁决），远程模式下 core 装配层零改动 | 待核 | 待核 | 线索：设计文档现状基线；需读 renderer 连接装配源码 |
| A3 | runtime 是纯 Node 程序，可脱离 Electron 以 --remote-access --port 裸跑 | 待核 | 待核 | 线索：T1 至 T5 以此起动（需重跑探针取证） |
| A4 | server 侧鉴权只认 token 不认客户端形态（isAcceptedToken） | 待核 | 待核 | 线索：packages/runtime/src/transport/connection-manager.ts |
| A5 | core 快照仲裁以 supervisor seq 为幂等基准（seq ≤ 期望即跳过） | 待核 | 待核 | 线索：packages/core/src 快照仲裁；「迁移 = 窗口重载」的前提 |
| A6 | webContents.send 是 main 到 renderer 推送的唯一出口，可按通道拦截装饰 | 待核 | 待核 | 线索：apps/electron/main/remote-link/send-decorator.ts 与 apps/electron/main/main.ts 建窗路径 |
| A7 | Electron safeStorage 在 macOS 加密可用，密钥由 OS keychain 托管 | 待核 | 待核 | 线索：Electron 官方文档；探针无法在 node 内触达真实 keychain |
| A8 | ws 库接收侧自动回 pong，ws.ping() 为协议层帧 | 待核 | 待核 | 线索：T4、B5 的 ping 计数与 rttMs（需重跑探针取证） |
| A9 | classifyRuntimeExit 可新增 requested-restart，优先级在 suppressed 之后 | 待核 | 待核 | 线索：apps/electron/main/supervisor/runtime-supervisor.ts；该文件依赖 electron，不能经 tsx 加载 |
| A10 | REMOTE_TOKEN_HEX64 判据与 server 侧 remote token 生成判据同源 | 待核 | 待核 | 线索：packages/shared/src/remote-access.ts:52 与 validators.ts |
| A11 | atomicWriteJsonFile 支持 mode 与 fsync 选项 | 待核 | 待核 | 线索：apps/electron/main/utils/atomic-write-json.ts |
| A12 | auth.result 的 hostInfo 为嵌套形态且是协议 SSOT；runtime 按嵌套发送；main 侧 controller 读平铺形态——首连必败（缺陷 F1） | 待核 | 待核 | 线索：packages/shared/src/protocol.ts 的 auth.result 条目、packages/runtime/src/transport/connection-manager.ts:365、apps/electron/main/remote-link/frames.ts:44；探针 controller-e2e connect-restart-disconnect 当前输出的 failure 为 version-incompatible（server=undefined） |
| A13 | ws 的 close() 在连接未建立时异步派发 error；terminateQuietly 先移除监听再 close，error 无人接住（缺陷 F2） | 待核 | 待核 | 线索：apps/electron/main/remote-link/controller.ts:695；探针 controller-e2e first-connect-failures 当前以「未捕获异常 — WebSocket was closed before the connection was established」退出 1 |
| A14 | controller 单测替身发送平铺 hostInfo，与真实 runtime 不一致 | 待核 | 待核 | 线索：apps/electron/main/test/fake-remote-runtime.ts:76 |
| A15 | 断线退避重连（不限次）是否属 ADR-0190 禁令中的「退避自动恢复」，需裁决 | 待核 | 待核 | 线索：AGENTS.md「时间阈值判死 / 等待机制禁令」段与保留白名单① |
| A16 | requested-restart 的自动重新拉起是否与 ADR-0122 第 ⑦ 条及「意外退出不自动重启」规则冲突，需裁决 | 待核 | 待核 | 线索：docs/adr/decisions.md 与 AGENTS.md 规则 21 |
| A17 | e2e 登记表的看护目录不含 docs/ | 待核 | 待核 | 线索：scripts/select-affected-e2e.mjs 的 watchedRoots 与 docs/testing/e2e-map.json 的 scope |
| A18 | 全仓 lint 覆盖 docs/ 下的 .mjs | 待核 | 待核 | 线索：eslint.config.mjs 的全局 ignores；对探针目录跑 eslint 退出 0（需重跑取证） |
| A19 | runtime 构建产物是 gitignore 的构建产物，探针运行前须先构建 | 待核 | 待核 | 线索：.gitignore 的 dist/ 条目与 packages/runtime/tsup.config.ts 的 outDir |
| A20 | 设计原句的 hostInfo 字段 uptime 与实现的 startedAt 不一致 | 待核 | 待核 | 线索：设计文档 §3 第 1 条与 packages/shared/src/remote-link.ts 的 RuntimeHostInfo |
| A21 | 设计原句的「在线/离线状态」在设置页未实现 | 待核 | 待核 | 线索：packages/renderer/src/components/settings/remote-link/RemoteLinkPage.vue |
| A22 | 服务端「复制连接串」入口的归属是边界歧义 | 待核 | 待核 | 线索：需求来源清单范围裁决；分支改动清单不含服务端面板 |
| A23 | runtime.status RPC 的归属需裁决 | 待核 | 待核 | 线索：设计文档 §3 第 4 条与用户裁决 ③ |
| A24 | 需求来源清单登记的第 4 笔提交 SHA 与盘上不一致 | 待核 | 待核 | 线索：git log dev-0.13.8..HEAD（盘上为 0ef612659，清单为 951d46a55） |
| A25 | 代理与控制器的告警出口是 console.warn，未注入 mainLogger | 待核 | 待核 | 线索：apps/electron/main/main.ts 的 RemoteLinkController 装配段与 apps/electron/main/remote-link/controller.ts 的 LocalProxyServer 构造 |
| A26 | dev-0.13.8 已领先分支 1 笔，评审范围应以合并基为基线（分支真实改动 55 个文件） | 待核 | 待核 | 线索：git merge-base dev-0.13.8 HEAD 与 git diff --name-only |
| A27 | config.getTimeout 与 runtime.readiness 有登记无 handler（存量，与本特性无关） | 待核 | 待核 | 线索：对真实 runtime 发帧回 unknown_type（探针开发时观察） |
| A28 | tsx 可在 node 内加载 main 侧无 electron 依赖的 TS 源；runtime-supervisor.ts 不能 | 待核 | 待核 | 线索：探针 controller-e2e 的加载方式；加载 runtime-supervisor.ts 报 electron 未提供 app 导出 |

## 外部接口核实表

| 接口 | 形态 | 依据 | case |
|---|---|---|---|

核实范围三簇（扎根第 2 步按簇并行）：

- 外部接口：auth.result 载荷形态与 hostInfo 嵌套（论据 A12）；ws close 在连接未建立时的事件语义（A13）；safeStorage 三个方法（A7）；webContents.send 与 reload（A6）；atomicWriteJsonFile 选项（A11）；classifyRuntimeExit 的入参与优先级（A9）；resolveConnectionMode 的裁决输入（A2）；core 快照仲裁的幂等基准（A5）。
- 环境论据：环境盘点四行与论据 A17、A18、A19、A24、A26、A28。
- 方案前提：论据 A1、A3、A4、A8、A10（方案 B 成立所依赖的事实），以及 A15、A16 两条需裁决的规则适用性。

每行至少被一条 case 覆盖；无法被 case 覆盖的接口写明理由并指向人工验收点。

## 未核实风险

- R1（论据 A12、A13、A14；缺陷 F1、F2）主干级缺陷，实机探针已复现。F1：main 侧 controller 从 auth.result 载荷顶层读 hostInfo 字段与 protocolVersion，真实 runtime 把它们嵌在 payload.hostInfo 下，首连恒判 version-incompatible（detail 为 server=undefined）。F2：握手超时路径的 terminateQuietly 先移除全部监听再调用 ws.close()，ws 随后异步派发的 error 事件无人接住，成为 main 进程的未捕获异常。影响 case：B1、B2、B3、B5 当前红。恢复动作：controller 的 hostInfo 提取改读 payload.hostInfo；terminateQuietly 保留 error 监听或改用 terminate；单测替身按真实 runtime 的帧形态重做；重跑 acceptance 全表。
- R2（A15、A16）：ADR 合规裁决。断线退避重连不设次数上限，与 ADR-0190 列举的「退避自动恢复」形态相近；requested-restart 的自动重新拉起与「runtime 意外退出不自动重启」的现行规则相邻。两者都以用户意图或远程网络白名单为由，是否成立需用户或评审方裁决。触发条件：评审方对两条规则适用范围提出异议。
- R3（A20）：设计原句写 uptime，实现写 startedAt。需裁决以哪边为准；若以实现为准，设计文档该句应同步。触发条件：评审逐字核对设计原句时。
- R4（A21）：设置页主机列表未做在线 / 离线状态，设计原句与基准第 6 屏都有。已在目标清单以「简化实现 + 代价」登记；需裁决是否补做。触发条件：用户在设置页找不到主机在线状态。
- R5（A22）：服务端「复制连接串」入口既不在 M1 范围清单也不在裁剪清单。已在目标清单以显式取舍登记；需裁决归属。触发条件：用户在 M1 发现无入口可复制连接串。
- R6（A23）：runtime.status RPC 在设计原句中被提及，用户裁决与范围裁决只点名 restart。已在目标清单以显式取舍登记；需裁决。触发条件：评审方要求状态查询走 server 侧帧。
- R7（A24）：需求来源清单登记的第 4 笔提交 SHA（951d46a55）与盘上（0ef612659）不一致，疑为 amend 或 rebase。本稿以盘上为准；需确认清单是否需更正。触发条件：按清单 SHA 检出失败。
- R8（A25）：代理与控制器的告警走 console.warn。若项目要求 main 进程日志经 mainLogger 落盘，这是约定违反；需核实并裁决。触发条件：main 日志目录里找不到 remote-link 告警。
- R9（A26）：评审基线。`git diff dev-0.13.8..HEAD` 混入 dev 侧 1 笔提交的改动；范围核对若以 dev-0.13.8 为基会把这些文件判进本任务。本稿按合并基登记分支真实改动 55 个文件。触发条件：范围核对报出与本特性无关的文件。
- R10（A1 至 A11、A17 至 A19、A27、A28）：其余论据未经核实，全部为推断级。设计建立在其上，须在扎根第 2 步逐条升级为事实或改写方案分支。触发条件：任一论据被核为虚构。
- R11（验收覆盖缺口）：外观类目标（目标13、目标14、目标15）与静态边界（目标11、目标18）及存档损坏容错本轮无探针 case——按续跑要求探针目录保持现状未补。root 门禁要求外观锚的基准文件被 case 引用，补前这三行预期报「外观目标 case 引用基准产物」。恢复动作：补外观静态扫描、静态边界、存档三条轻量 case 后把落点改为 case 编号。触发条件：root 报外观行红，或修剪轮攻击存档损坏路径。
- R12（真机缺口）：Electron main 进程内的行为——supervisor 的 requested-restart 分类与重新拉起、窗口重载迁移、keychain 实加密——只能在 GUI 实例观察，登记为人工验收点（见 design.md 用户可见结果清单）。触发条件：这些人工验收点在结束报告里列为未执行。
- R13（论据 A12 的覆盖边界）：B2 的版本不兼容与协议错误两类用只造首帧的 server 替身覆盖，真实旧版 server 场景未验证。触发条件：用户用旧版 taiji 作 server 连接失败且错误分类不符。
- R14（论据 A12 的覆盖边界）：重连路径上「不可收敛失败进终态」只有令牌被拒一类被 B3 覆盖；版本不兼容与协议错误在重连路径上与首连共用同一分支，未被实机 case 单独覆盖。触发条件：远端升级后重连行为与预期不符。
- R15（D1 顺读，无对应论据）：基准第 2 屏的表单校验接受大写十六进制 token（正则带 i 标志），实现的判据 `/^[0-9a-f]{64}$/` 只接受小写。属细微差异，需裁决是否对齐。触发条件：用户粘贴含大写字母的 token 被判格式错误。
- R16（探针公共件缺陷，D1 实测）：docs/remote-connect/probes/lib.mjs 的 runProbe 在成功与失败路径都先调用 process.exit 再进入 finally，登记的清理（杀 runtime、删临时目录）不会执行。后果：除 T1（runtime 自行以 193 退出）外，每跑一次探针残留 1 个 runtime 进程与 1 个临时目录；D1 实测残留 20 个进程、47 个目录，已按 PID 与目录前缀手工清理。不影响任何 PASS / FAIL 结论。恢复动作：runProbe 改为先同步执行清理再退出（把清理放在 process.exit 之前，或只设置 process.exitCode 让进程自然退出）；改后重跑一遍确认 `pgrep -f "dist/runtime/index.cjs --remote-access"` 为空。续跑要求探针目录保持现状，故本稿未改。触发条件：任一 case 跑完后仍有 runtime 进程存活。

### 编号对照

| 编号 | 含义 |
|---|---|
| A1 至 A28 | 方案依赖的论据（全文在 design.md「方案依赖的论据清单」） |
| F1、F2 | 缺陷发现：F1 = main 侧 controller 读平铺 hostInfo 致首连必败；F2 = 握手超时路径未捕获 ws error |
| R1 至 R16 | 本节「未核实风险」条目（R16 是探针公共件的清理缺陷） |
| T1 至 T5、B1 至 B5 | acceptance.md 的 case 编号（主干 / 枝） |
| 目标11、目标13 至 目标15、目标18 | design.md 目标清单的行号 |
| D1、D2 | 扎根阶段的两步：D1 种子种下（本稿所在环节）、D2 论据核实 |
