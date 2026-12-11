# 实机验收 case：桌面端远程互连 M1（运行 rl-m1）

每条 case 在真实 runtime 构建产物上执行（主干五行直起产物；枝五行另经 tsx 在进程内驱动 main 侧真实源码，注入端口按生产装配形态，不以 mock 顶替实现）。命令不得是单测 runner 形态。预期判据用分号分隔：`exit:0`、`contains:子串`、`not-contains:子串`。关联列 = `trunk` 或枝名（与 design.md 树形拆分一致）。

运行前置：

1. 先构建 runtime：`pnpm --filter @taiji/runtime run build`（构建产物落在 apps/electron/dist/runtime 之下，gitignore 不入库；缺失时探针以 `RL-PROBE FAIL ... runtime 构建产物缺失` 退出 1）。
2. 全部命令以任务仓根为 cwd。探针自带夹具：每个 runtime 实例落 mkdtemp 临时数据目录并显式注入 `TAIJI_AGENT_DATA_DIR`，端口由内核分配，不触碰真实数据目录；探针公共件在一切退出路径（含失败与未捕获异常）先清扫再退出，跑完后可用 pgrep 按「remote-access」关键词复核零残留。
3. 枝 case 需仓库依赖 `tsx` 与 `ws`（均已在 node_modules）。

| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 资源 |
|---|---|---|---|---|---|---|---|---|
| T1 | 主干冒烟链：真 runtime 以 --remote-access 起动 → remote token 握手得 hostInfo（协议 v1、runtimeId、hostname、osVersion、appVersion、startedAt、uptime 秒级非负，上界 1h 排 epoch-ms 混入）→ 发 runtime.restart → ack 原样回填请求 id → runtime 受控退出码 193 → 连接串凭据判据：stdout 直出完整 taiji-connect:// 串、runtime-*.log 在场（覆盖启动窗口）且不含完整 token | node docs/remote-connect/probes/runtime-upstream.mjs handshake-restart | exit:0;contains:RL-PROBE PASS runtime-upstream/handshake-restart;contains:exit code=193;contains:"uptime":;contains:RL-PROBE step ok: 连接串 stdout 直出;contains:RL-PROBE step ok: 连接串不进持久化日志 | trunk |  | 真机 |  |  |
| T2 | 错误 remote token 握手：auth.result ok:false 带 reason、关闭码 1008；server 存活且随后正确 token 仍握手成功并携带 hostInfo | node docs/remote-connect/probes/runtime-upstream.mjs auth-rejected | exit:0;contains:RL-PROBE PASS runtime-upstream/auth-rejected;contains:close=1008 | server-protocol |  | 真机 |  |  |
| T3 | 未认证连接发 runtime.restart：不回 ack、进程不退出；丢弃后正常握手仍成功 | node docs/remote-connect/probes/runtime-upstream.mjs restart-preauth | exit:0;contains:RL-PROBE PASS runtime-upstream/restart-preauth;contains:无 ack、进程存活 | server-protocol |  | 真机 |  |  |
| T4 | server 心跳：不回 pong 的连接在连续 2 次 ping 无应答后被 server 断开（至少收到 2 次 ping）；同一 server 上正常回 pong 的对照连接保持打开 | node docs/remote-connect/probes/runtime-upstream.mjs heartbeat-terminate | exit:0;contains:RL-PROBE PASS runtime-upstream/heartbeat-terminate;contains:静音连接被断开 | server-protocol |  | 真机 | 60000 |  |
| T5 | 裸跑形态（不注入 TAIJI_RUNTIME_ID）：握手 ok、runtimeId 为 null、不回传 hostInfo（不造残缺形态） | node docs/remote-connect/probes/runtime-upstream.mjs bare-no-hostinfo | exit:0;contains:RL-PROBE PASS runtime-upstream/bare-no-hostinfo;contains:ok=true runtimeId=null hostInfo=undefined | server-protocol |  | 真机 |  |  |
| B1 | main 网关全链：首连四相位推送（resolving、connecting、authenticating、loading、connected）+ hostInfo + 迁入触发 1 次 + save 落存档且列表视图无 token + 快照装饰（代理端口、mode、seq 原样透传、RUNTIME_PORT 广播）+ 代理下游 spawn token 握手与 session.list 回包透传 + 下游错误 token 拒绝 1008 → runtime.restart 受理、远端退出 193、下游跨重启保持连接且重连后透传恢复、重连换实例不触发迁移 → 断开迁回、代理端口关闭、local 快照零变化 → 存档同目录重载读回 1 条且 token 一致 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs connect-restart-disconnect | exit:0;contains:RL-PROBE PASS controller-e2e/connect-restart-disconnect;contains:reply type=session.list;contains:phase=idle migrations=2 proxy closed local 零变化;contains:存档重载 | main-gateway |  | 轻量 |  |  |
| B2 | 首连失败五分类：令牌被拒（真 runtime）、超时（只接 TCP 不应答）、版本不兼容（server 版本不等与旧 server 缺字段两种替身）、协议错误（首帧非 auth.result）、对端断开（无监听端口）；全部不落存档、不触发迁移、不进退避（替身只收到首连一次） | node --import tsx docs/remote-connect/probes/controller-e2e.mjs first-connect-failures | exit:0;contains:RL-PROBE PASS controller-e2e/first-connect-failures;contains:server=2 | main-gateway |  | 轻量 |  |  |
| B3 | 断线退避与终态：杀 runtime 后进 reconnecting 且 attempt 从 1 递增、代理仍监听；重连中远端重启显式失败且不回落本机；上游未就绪时带 id 的 RPC 回 upstream_unavailable；同端口换实例后重连成功且不触发迁移；存档 token 轮换热生效；重连遇令牌被拒进 failed 终态并迁回 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs reconnect-backoff-terminal | exit:0;contains:RL-PROBE PASS controller-e2e/reconnect-backoff-terminal;contains:code=upstream_unavailable;contains:migrations=2 | main-gateway |  | 轻量 |  |  |
| B4 | 非 remote 活跃时 rl:restart-runtime 委托本机重启：成功形态调用一次且远程相位不变；本机重启失败透传 ok:false 与真因 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs restart-local-delegation | exit:0;contains:RL-PROBE PASS controller-e2e/restart-local-delegation | main-gateway |  | 轻量 |  |  |
| B5 | 心跳 RTT：连上后 rttMs 入状态快照（非负数）并经状态推送到达；断开后清空 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs rtt-ping | exit:0;contains:RL-PROBE PASS controller-e2e/rtt-ping;contains:RTT 心跳 | main-gateway |  | 轻量 |  |  |
| B6 | 外观静态扫描：基准原型 docs/remote-connect/baseline/taiji-remote-connect-prototype.html（七屏）的关键选择器与契约文案（空态 CTA / 状态条 / 对话框两字段 / 四步进度 / 身份卡 / 错误态 / 设置页三卡 / 安全警示 / 「新增」小标）在实现源码中逐一有对应锚 | node --import tsx docs/remote-connect/probes/appearance-static-scan.mjs | exit:0;contains:RL-PROBE PASS appearance-static-scan;contains:baseline=docs/remote-connect/baseline | renderer-ui |  | 轻量 |  |  |
| B7 | 连接串编解码：format→parse 往返、parse→format 恒等、域名 host、11 类非法输入整串拒绝（坏前缀 / http 形态 / 缺段 / 大写 token / 位数不足 / 非 hex / 端口越界 / 缺端口 / 缺 host / 空串）、IPv6 括号形式按登记取舍拒绝 | node --import tsx docs/remote-connect/probes/parse-connection-string.mjs | exit:0;contains:RL-PROBE PASS parse-connection-string | shared-contracts |  | 轻量 |  |  |
| B8 | 静态边界：CSP connect-src 原值未放宽；分支未改 packages/renderer/index.html；renderer 远程连接源码无出站 WS 字面量；preload 暴露的 rl 方法面恰为 8 个且无额外 rl* 方法 | node --import tsx docs/remote-connect/probes/static-boundary.mjs | exit:0;contains:RL-PROBE PASS static-boundary | security-boundary |  | 轻量 |  |  |

## 实测记录

D1 出卷时（HEAD 401af9346）B1、B2、B3、B5 为红，根因是两处实现缺陷（F1 hostInfo 契约漂移、F2 握手清理未捕获异步 error）与一处探针竞态；D2 核实期间修复（提交 0349b1924），D2 乙路核实另发现 renderer 一腿恢复缺口（上游断开关下游致 core ws-client 停在 failed 终态），修复为「下游跨上游重启保持连接」（提交 96d1ce482）。13 条 case 全绿（T1-T5、B1-B8）的结论出自 M1 交付基线（dev-0.13.x 时代）；M2（设置页远程连接单页合并）落地后 B6/B8 曾失修必红（B6 读已删的 settings/remote-link/RemoteLinkPage.vue、B8 断言 preload 恰 8 个 rl 方法而 M2 后为 10 个、基线 ref dev-0.13.8 本地不存在、出站 WS 扫描清单不含 M2 新组件），已在 M2 收尾批次修复到 M2 现实并实跑绿（B6 设置页锚改指 ui locale footerWarning；B8 方法面 8→10、扫描清单补 settings/remote-connection/ 四组件、基线 ref 改 github/dev-0.13.8）；逐探针归宿见下节。

修剪（prune）波次 1 落地（提交 1e748f24e 起三个提交；处置表随 tree-plant 运行记录落盘：fixed 40 / registered 27，完成证明携带发现摘要）后复测：13 条 case 全绿 + 官方门禁全绿（pre-merge 类型与 lint）；34 条 fixed 的复现探针全部转绿（NOT-REPRODUCED / PASS，退出码 0），26 条 registered 为登记裁决项、不要求转绿。

定向复审（D4）发现 5 条（R-复审-1..5，波次 2 修复）：备份位 FIFO 挂起、空 hostname 落档降级整表、api.md 父目录权限声明过期、detachUpstream 对哑端残留 CLOSING、p2-2b 判定界不可判别——全部修复（记账挂起面收窄到唯一副本位、空值回退 host、文档改为「新建时 0700」、作废 socket 一律 terminate、p2-2b 收敛界取注入超时使超时/断开形态可判别），单测 +3 条（副本位 FIFO、archive 记账语义、detach terminate）。

对抗式审查（D4 后置波次）20 条发现（P0×1 P1×1 P2×3 P3×15），关键发现逐条核实后全部修复：P0-1 连接串落盘掩码（runtime 启动时 stdout 直出完整串、桌面形态 main 日志转写前掩码 token 段、诊断包不含完整 token）、P3-13 连接串格式化单源（runtime formatConnectionHints 复用 shared formatConnectionString）、P2-1/P2-3 双时长本地推算（「服务端已运行」= uptime + 到达后流逝秒，两行均语言中性 h:mm:ss）、P2-2/P3-3 已连接徽标随连接相位自动重拉 + 直连落档成功回写当前连接记录、P3-7 断开 / 改连取消在途握手立即生效、P3-9 failed 终态清 target/hostInfo（远端重启终局路径同清 rttMs）、P3-11 失败分类闭集新增 record-not-found、探针 T1 断言扩展（uptime 秒级 / stdout 完整串 / 日志无完整 token）。单测 +15 条（stdout 掩码 3、archive 落档 id 回写 1、controller 取消 / 改连 / record-not-found 6、徽标刷新与 uptime 推算 3、连接串单源与视图类型 2），存档单测归属 = remote-link-host-store 21 条 + remote-link-archive-connected 4 条。P3 文档类发现由本波次（文档同步）收口。修复后复测：13 条 case 全绿（T1 三项新断言实际生效：uptime 秒级、连接串 stdout 直出、持久化日志无完整 token）；全量单测 runtime 9030 / renderer 3542 / electron main 1510 / shared 27 全绿；pre-merge 类型与 lint 绿。

## M1 探针归宿登记（M2 合并后）

M1 六探针（docs/remote-connect/probes/，13 case）在 M2（单页合并）后的归宿登记（消除「既不跑也不归档」的第四态；TEST-STRATEGY 三态纪律）：

| 探针 | case | M2 后归宿 | 说明 |
|---|---|---|---|
| runtime-upstream.mjs | T1-T5 | 仍有效（按改动范围触发） | 真 runtime 产物握手 / 重启 / 心跳 / bare 形态，机制面未被 M2 推翻；runtime 传输层改动时重跑 |
| controller-e2e.mjs | B1-B5 | 仍有效（按改动范围触发） | main 网关链（相位推送 / 首连分类 / 退避 / RTT），controller 域改动时重跑 |
| appearance-static-scan.mjs | B6 | 仍有效（已修复到 M2 现实） | 原「第 6 屏设置页」锚读已删 RemoteLinkPage.vue 必红；已改指 ui locale footerWarning（文案在场锚）；设置页外观逐值对照由 M2 探针 M7 / M10 替代承载 |
| parse-connection-string.mjs | B7 | 仍有效 | 纯函数编解码，连接串契约 M2 未变 |
| static-boundary.mjs | B8 | 仍有效（已修复到 M2 现实；安全边界机器锚） | 桥方法面 8→10（+rlDiscover / rlOnDiscoverResult）；出站 WS 扫描清单补 settings/remote-connection/ 四组件；基线 ref 改 github/dev-0.13.8 |
| lib.mjs | — | 共享件 | 随上述探针加载，无独立 case |

## 覆盖缺口（登记，未入表）

- 存档行为（design.md「开关与状态转移」表的表外登记其一：round trip、0600 权限、密文 envelope、损坏容错、token 保留语义与落档回写）：由 remote-link-host-store 单测 21 条 + remote-link-archive-connected 单测 4 条覆盖（进程内，共 25 条），未升格为独立实机 case；真实 keychain 加密走人工验收点。表外登记其二（相位转移：connected 改连清场、failed disconnect 回 idle）由 remote-link-controller 单测覆盖，同样未升格独立 case。
- 外观逐值核对（样式值、尺寸、布局）：B6 只锁结构 / 文案 / testid 锚；逐值对照由人工验收点承担（对照基准原型）。

## 人工验收点

界面外观、Electron 窗口重载、server 侧 supervisor 分类、keychain 实加密只能 GUI 观察，共 11 处，逐条的核对方法见 design.md 的「用户可见结果清单」落点为「人工验收点」的行。

### 编号对照

| 编号 | 含义 |
|---|---|
| T1 至 T5 | 主干 case（真机：直起 runtime 构建产物，裸 ws 客户端） |
| B1 至 B5 | 枝 case（轻量：进程内驱动 main 侧真实源码，上游为真实 runtime；版本与协议错误两类用只造首帧的 server 替身） |
| B6 至 B8 | 枝 case（轻量：静态扫描与纯函数驱动——外观锚 / 连接串编解码 / 静态边界） |
| F1、F2 | 缺陷发现：F1 = main 侧 controller 读平铺 hostInfo 致首连必败；F2 = 握手超时路径未捕获 ws error（均已修复） |
| F3 | 缺陷发现（D2 乙路核实）：上游断开时代理关闭下游，renderer 一腿停在 failed 终态无法恢复（已修复为下游保持连接） |
| D1、D2 | 扎根阶段两步：D1 出卷、D2 论据核实 |
| 目标11、目标13 至 目标15、目标18 | design.md 目标清单的行号 |
