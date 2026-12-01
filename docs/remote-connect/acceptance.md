# 实机验收 case：桌面端远程互连 M1（运行 rl-m1）

每条 case 在真实 runtime 构建产物上执行（主干五行直起产物；枝五行另经 tsx 在进程内驱动 main 侧真实源码，注入端口按生产装配形态，不以 mock 顶替实现）。命令不得是单测 runner 形态。预期判据用分号分隔：`exit:0`、`contains:子串`、`not-contains:子串`。关联列 = `trunk` 或枝名（与 design.md 树形拆分一致）。

运行前置：

1. 先构建 runtime：`pnpm --filter @taiji/runtime run build`（产物 apps/electron/dist/runtime/index.cjs 是 gitignore 的构建产物；缺失时探针以 `RL-PROBE FAIL ... runtime 构建产物缺失` 退出 1）。
2. 全部命令以任务仓根为 cwd。探针自带夹具：每个 runtime 实例落 mkdtemp 临时数据目录并显式注入 `TAIJI_AGENT_DATA_DIR`，端口由内核分配，不触碰真实数据目录。已知缺陷：探针公共件的清理在退出路径上不执行（fact-check.md 的 R16），除 T1 外每跑一次残留 1 个 runtime 进程与临时目录——跑完后用 `pgrep -fl "dist/runtime/index.cjs --remote-access"` 核对并按 PID 清理，修掉 R16 前不要把本表放进并发或无人值守的重跑。
3. 枝五行需仓库依赖 `tsx` 与 `ws`（均已在 node_modules）。

| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 资源 |
|---|---|---|---|---|---|---|---|---|
| T1 | 主干冒烟链：真 runtime 以 --remote-access 起动 → remote token 握手得 hostInfo（协议 v1、runtimeId、hostname、osVersion、appVersion、startedAt）→ 发 runtime.restart → ack 原样回填请求 id → runtime 受控退出码 193 | node docs/remote-connect/probes/runtime-upstream.mjs handshake-restart | exit:0;contains:RL-PROBE PASS runtime-upstream/handshake-restart;contains:exit code=193 | trunk |  | 真机 |  |  |
| T2 | 错误 remote token 握手：auth.result ok:false 带 reason、关闭码 1008；server 存活且随后正确 token 仍握手成功并携带 hostInfo | node docs/remote-connect/probes/runtime-upstream.mjs auth-rejected | exit:0;contains:RL-PROBE PASS runtime-upstream/auth-rejected;contains:close=1008 | trunk |  | 真机 |  |  |
| T3 | 未认证连接发 runtime.restart：不回 ack、进程不退出；丢弃后正常握手仍成功 | node docs/remote-connect/probes/runtime-upstream.mjs restart-preauth | exit:0;contains:RL-PROBE PASS runtime-upstream/restart-preauth;contains:无 ack、进程存活 | trunk |  | 真机 |  |  |
| T4 | server 心跳：不回 pong 的连接在连续 2 次 ping 无应答后被 server 断开（至少收到 2 次 ping）；同一 server 上正常回 pong 的对照连接保持打开 | node docs/remote-connect/probes/runtime-upstream.mjs heartbeat-terminate | exit:0;contains:RL-PROBE PASS runtime-upstream/heartbeat-terminate;contains:静音连接被断开 | trunk |  | 真机 | 60000 |  |
| T5 | 裸跑形态（不注入 TAIJI_RUNTIME_ID）：握手 ok、runtimeId 为 null、不回传 hostInfo（不造残缺形态） | node docs/remote-connect/probes/runtime-upstream.mjs bare-no-hostinfo | exit:0;contains:RL-PROBE PASS runtime-upstream/bare-no-hostinfo;contains:ok=true runtimeId=null hostInfo=undefined | trunk |  | 真机 |  |  |
| B1 | main 网关全链：首连四相位推送（resolving、connecting、authenticating、loading、connected）+ hostInfo + 迁入触发 1 次 + save 落存档且列表视图无 token + 快照装饰（代理端口、mode、seq 原样透传、RUNTIME_PORT 广播）+ 代理下游 spawn token 握手与 session.list 回包透传 + 下游错误 token 拒绝 1008 → runtime.restart 受理、远端退出 193、重连换实例不触发迁移 → 断开迁回、代理端口关闭、local 快照零变化 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs connect-restart-disconnect | exit:0;contains:RL-PROBE PASS controller-e2e/connect-restart-disconnect;contains:reply type=session.list;contains:phase=idle migrations=2 proxy closed local 零变化 | main-gateway |  | 轻量 |  |  |
| B2 | 首连失败五分类：令牌被拒（真 runtime）、超时（只接 TCP 不应答）、版本不兼容（server 版本不等与旧 server 缺字段两种替身）、协议错误（首帧非 auth.result）、对端断开（无监听端口）；全部不落存档、不触发迁移、不进退避（替身只收到首连一次） | node --import tsx docs/remote-connect/probes/controller-e2e.mjs first-connect-failures | exit:0;contains:RL-PROBE PASS controller-e2e/first-connect-failures;contains:server=2 | main-gateway |  | 轻量 |  |  |
| B3 | 断线退避与终态：杀 runtime 后进 reconnecting 且 attempt 从 1 递增、代理仍监听；重连中远端重启显式失败且不回落本机；上游未就绪时带 id 的 RPC 回 upstream_unavailable；同端口换实例后重连成功且不触发迁移；存档 token 轮换热生效；重连遇令牌被拒进 failed 终态并迁回 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs reconnect-backoff-terminal | exit:0;contains:RL-PROBE PASS controller-e2e/reconnect-backoff-terminal;contains:code=upstream_unavailable;contains:migrations=2 | main-gateway |  | 轻量 |  |  |
| B4 | 非 remote 活跃时 rl:restart-runtime 委托本机重启：成功形态调用一次且远程相位不变；本机重启失败透传 ok:false 与真因 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs restart-local-delegation | exit:0;contains:RL-PROBE PASS controller-e2e/restart-local-delegation | main-gateway |  | 轻量 |  |  |
| B5 | 心跳 RTT：连上后 rttMs 入状态快照（非负数）并经状态推送到达；断开后清空 | node --import tsx docs/remote-connect/probes/controller-e2e.mjs rtt-ping | exit:0;contains:RL-PROBE PASS controller-e2e/rtt-ping;contains:RTT 心跳 | main-gateway |  | 轻量 |  |  |

## 当前已知红项

D1 实测（HEAD 401af9346）：T1 至 T5 与 B4 绿；B1、B2、B3、B5 对盘上 controller 为红，原因是两处缺陷（发现号 F1、F2，证据与恢复动作见 fact-check.md 的未核实风险 R1）。B1、B2、B3、B5 的探针逻辑已在修正这两处的副本上跑通，预期列写的是契约，不是当前输出。

## 覆盖缺口（待补 case，未入表）

下列目标按续跑要求未落探针（探针目录保持现状），在 design.md 目标清单里登记为「不可机验」。补齐后把落点改为 case 编号：

- 外观类（目标13、目标14、目标15）：补一条对照 docs/remote-connect/baseline/taiji-remote-connect-prototype.html 取值的静态扫描 case（原型选择器的样式值对组件类名），形态轻量。root 门禁要求外观锚的基准文件被 case 引用，补上前这三行预期报「外观目标 case 引用基准产物」。
- 静态边界（目标11、目标18 与枝 shared-contracts、security-boundary）：补 CSP 指令原值、renderer 非测试源码无非 localhost 的 ws 字面量、preload 8 方法面、rl:* 通道常量、连接串编解码纯函数的断言 case。
- 存档（design.md 开关与状态转移表的「表外登记」两行）：补存档 round trip、0600 权限、密文 envelope、损坏容错的 case（safeStorage 以替身注入；真实 keychain 加密走人工验收点）。

## 人工验收点

界面外观、Electron 窗口重载、server 侧 supervisor 分类、keychain 实加密只能 GUI 观察，共 11 处，逐条的核对方法见 design.md 的「用户可见结果清单」落点为「人工验收点」的行。

### 编号对照

| 编号 | 含义 |
|---|---|
| T1 至 T5 | 主干 case（真机：直起 runtime 构建产物，裸 ws 客户端） |
| B1 至 B5 | 枝 case（轻量：进程内驱动 main 侧真实源码，上游为真实 runtime；版本与协议错误两类用只造首帧的 server 替身） |
| F1、F2 | 缺陷发现：F1 = main 侧 controller 读平铺 hostInfo 致首连必败；F2 = 握手超时路径未捕获 ws error |
| R1 | fact-check.md 未核实风险条目（F1、F2 的证据与恢复动作） |
| D1 | 扎根阶段「种子种下」环节（本 case 表的出卷环节） |
| 目标11、目标13 至 目标15、目标18 | design.md 目标清单的行号 |
