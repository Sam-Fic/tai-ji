# 交付完成证明

- 终态：delivered
- root 基线 commit：f0c7317fedac5cf31007ff3442eaa816e1fba80d

## 实机 case 终态重跑（13 条，13 绿；M1 交付基线时点）

> 时点限定：本节结论出自 M1 交付基线（dev-0.13.x 时代）。M2（设置页远程连接单页合并）落地后，B6/B8 曾因读已删组件 / 断言旧方法面 / 基线 ref 缺失而必红，已在 M2 收尾批次修复到 M2 现实并实跑绿；逐探针归宿与说明见 acceptance.md「M1 探针归宿登记（M2 合并后）」节。

- ✓ T1（trunk）exit=0
- ✓ T2（server-protocol）exit=0
- ✓ T3（server-protocol）exit=0
- ✓ T4（server-protocol）exit=0
- ✓ T5（server-protocol）exit=0
- ✓ B1（main-gateway）exit=0
- ✓ B2（main-gateway）exit=0
- ✓ B3（main-gateway）exit=0
- ✓ B4（main-gateway）exit=0
- ✓ B5（main-gateway）exit=0
- ✓ B6（renderer-ui）exit=0
- ✓ B7（shared-contracts）exit=0
- ✓ B8（security-boundary）exit=0

## 任务根与禁改清单核对

- main-gateway：✓ 改动在任务根内
- renderer-ui：✓ 改动在任务根内
- security-boundary：✓ 改动在任务根内
- server-protocol：✓ 改动在任务根内
- shared-contracts：✓ 改动在任务根内

## 验收修订

- 修订 15 次（每次因改验收表或设计文档重跑 root 时留痕）
- f0c7317f 未注明
- f0c7317f 未注明
- f0c7317f 未注明
- f0c7317f 未注明
- f0c7317f 未注明
- 4f262d5c 未注明
- f2037228 未注明
- f3755368 修剪波次与两回合定向复审的文档同步：api.md 第 1/4/5/8 节随实现修正（记录降级语义、keep-open 关闭行、CLOSING 信封、graceful 链 ack、存储权限与副本位语义、长度上界判据）、acceptance.md 实测记录补波次证据；实现行为以 1e748f24e/d2720b168/f3755368c 为准，prune 记录当前有效，交付内容未变
- d7d2b548 路径引用可解析性修订：证据引用断开粘联并指向入库路径（docs/remote-connect/evidence/ 两份 D2 git 取证副本入库）、gitignore 构建产物与 .run 内部条目清单引用改为不入库形态表述、任务根陈旧路径更新、B6 contains 断言收窄到判别前缀
- d7ad9d66 任务根补登记三个波次触及点：runtime transport 测试目录（回归测试落位）、test-extremes 门禁登记（FIFO 夹具豁免）、eslint 配置（评审产物忽略目录）——均为波次交付的合法改动面
- aa182244 六项裁决登记与 A20/A21/A22 补丁（aa91dfab8/aa182244d）：设计文档四处裁决落定、acceptance T1 字段补 uptime、zh/en 词条改写指向启动日志、hidden-surface 白名单行号随词条漂移更新、remote-access 域切片登记新测试与 connection-hints 触发面
- e957298b 任务根补登记五个裁决落实改动面（规则/ADR 登记、connection-hints 工具与测试、域切片登记）
- e0763179 对抗式审查波次（20 条发现全部处置）：P0-1 连接串落盘掩码与输出面登记（stdout 直写+supervisor 掩码+安全边界行）、双时长本地推算与已连接弹层落点、徽标随相位刷新、取消在途握手立即生效、failed 清场、record-not-found 失败分类、连接串格式化单源、T1 三断言扩展、文档同步（api/design/acceptance）与行号引用改函数名
- 72cd8a10 审查修复波次收尾：路径引用断开（全角括号粘连路径防证据解析）
- 2b34eccc 任务根补登记 process-control（P0-1 掩码落点）；粘连路径断开一处

## 人工验收点（未执行，交用户核对）

- 侧栏「远程主机」分组空态 CTA「连接远程主机…」的外观与位置——人工验收点：起 dev 实例，截侧栏会话列表尾部，对照 docs/remote-connect/baseline/taiji-remote-connect-prototype.html 第 1 屏 .empty-cta（虚线框 + 加号 + 同一文案）
- 连接对话框表单面板（地址 / 令牌两字段、「粘贴连接串」/ 取消 / 连接）——人工验收点：点空态 CTA 后截图，对照基准第 2 屏 .dlg（宽 460、两字段说明文案、按钮次序）
- 连接进度面板外观（四步图标、主机身份卡、「进入主机」在 connected 前禁用）——人工验收点：填入一个用单机回环起的 runtime 的地址与 token 后点连接，截图对照基准第 3 屏 .steps 与 .hostcard；connected 前确认「进入主机」为禁用态
- 错误面板外观与恢复文案（三类主错误各配文案；版本不兼容无「重试」钮；输入保留）——人工验收点：故意填错 token 连接，截图对照基准第 4 屏 .errcard；点「返回修改」确认输入仍在；以协议版本不等的 server 连接，确认无「重试」钮
- 侧栏连接状态条、主机面板与断开确认弹窗的外观——人工验收点：连接成功后截侧栏 Brand 下方状态条，点开面板截图，对照基准第 5 屏 .connbar 与 .pop；点「断开连接」确认弹窗文案与基准 b-confirm 一致
- 设置「远程主机」页：导航「新增」小标、主机列表行（名称 / 地址 / 最后连接时间 / 连接 / 编辑 / 移除）、添加主机卡、安全说明卡——人工验收点：打开设置 → 远程主机，截图三张卡，对照基准第 6 屏 hostCards；确认安全卡文案含「完全控制权」
- 窗口重载切换本机与远程（迁入重载一次、断开重载一次、远端重连往返不重载）——人工验收点：连接成功瞬间观察窗口重载一次，重载后状态条在位且会话列表来自远端数据目录；断开后再观察一次重载；远端重启期间不重载
- 存档文件 remote-hosts.json 的加密形态与权限——人工验收点：在 dev 实例保存一台主机后读数据目录下该文件，确认 encrypted 为 true、payload 为 base64、文件内搜不到 token 明文、权限位 600
- server 侧 supervisor 的受控重启（不报「runtime 失败」、崩溃日志记 requested-restart 自动拉起）——人工验收点：以完整桌面端作 server 并开远程访问，从客户端发远端重启，观察 server 端 runtime 回到就绪且无失败横幅，崩溃日志新增 auto-respawn / requested-restart 行
- 粘贴连接串一键填入与非法串整串拒绝——人工验收点：复制一条 taiji-connect:// 串到剪贴板，点「粘贴连接串」确认地址与令牌两框被填入；再粘贴半截串，确认显示整串拒绝提示且两框不变
- 远程会话在桌面全功能打开（终端 / 文件树 / git 面板）——人工验收点：连接后打开一条远端会话，依次展开终端、文件树、git 面板确认可用

## 修剪发现摘要

- fixed 38 / refuted 0 / registered 29
- 不修 P-甲1-2：首连在途的硬取消需要可中断握手（断 TCP + 丢弃回执 + 存档不落），M1 连接生命周期只有串行 opChain；乙3-3 修复后取消钮已把「本次打开的在途连接」纳入 rl:disconnect，迟到回执由代数核对（丙2-1/丙2-4 修复）保证不串台，残余只是握手白跑到底。
- 不修 P-甲2-3：stop() 无上界的挂起前提是下游 socket 半开不关——下游均为本机 renderer 连接，正常路径必关；僵死 socket 只在 renderer 进程强杀场景出现（进程退出即内核回收）。D4 第二回合 R2-复审-1 为其下游侧同义再发现（stop 对下游 graceful close、哑下游拖 30s closeTimeout），并入本条不另开出口。
- 不修 P-甲2-4：「客户端连续无 pong 判死并转重连」是新增存活判定机制——设计 §4 只声明 main 心跳测 RTT，改状态机行为属设计裁决而非缺陷修复；server 侧已有心跳判死（T4 锁定）。
- 不修 P-甲2-6：强杀残留的 remote-hosts.json.<pid>-<n>.tmp 无功能影响（每回合写用新名，不冲突不读取），属卫生项；四文档未登记是文档缺口，实现清扫（启动扫 *.tmp）与登记一并做才完整。
- 不修 P-甲2-7：代理绑 127.0.0.1 回环，信任边界 = 本机进程（设计 §4 明示）；未认证连接洪泛只能来自本机进程，威胁模型内不设防（server 侧跨网络故有心跳判死）。与 P-乙3-5 同主题同读法。
- 不修 P-甲3-1：多写方并发的前提是多进程同时存活——main 有单实例锁（apps/electron/main/main.ts:237 requestSingleInstanceLock），应用形态下唯一写方成立；多写方只在绕锁手工双开（open -n 等，RM6 已知边界）出现。
- 不修 P-甲3-2：去重语义是产品裁决（同 host:port+token 算同一台？同名不同 token 算不算？）且需要 UI 提示面（覆盖或提示已存在），超出 M1 最小面；重复项无功能危害（每条独立可用）。与 P-乙1-5 同主题同读法。
- 不修 P-甲3-6：rename 后的目录 fsync 在 macOS/APFS 上增益有限（rename 元数据随事务持久），掉电窗口 ms 级且后果 = 存档回退到上一版完整 envelope（有损非损坏）；目录 fsync 跨平台语义差异大（Linux 需目录句柄）。
- 不修 P-乙1-3：hostInfo 字符串来源是 token 握手保护后的远端（用户自己配置的主机），用途是身份卡展示；超长/控制字符的最坏形态是 UI 布局问题（Vue 文本插值不解析 HTML，无注入面；CSS truncate 兜底）。落存档路径已收窄：直连 save=true 的 name 在波次 1 截到展示上界再落盘（archiveConnectedState，超长不再触发读侧 all-or-nothing 降级）。
- 不修 P-乙1-4：判据统一到 shared 单谓词是跨包重构（parseConnectionString / isValidRemoteHost / dialog / page 四处）；M1 已把 renderer 两处镜像对齐 main（乙3-4/丙1-11 修复），分叉面从四处缩到「shared parse vs main validators」两处且注释互指锚定。
- 不修 P-乙1-5：同 P-甲3-2（重复保存不去重）：去重语义与 UI 提示面是产品裁决，超出 M1 最小面。
- 不修 P-乙2-3：remote-access.json 热读路径是存量代码，不在本分支 diff 内；同构守卫（lstat 前置检查，乙2-2 修复同款）已有可复制修法。
- 不修 P-乙2-5：「损坏降级空表 + 响亮告警」的告警出口在 M1 实现为 console（GUI 调试可查，打包版不可见）；UI 显形需要 store 降级状态读口 + IPC + 组件三层，超出 M1 范围。与 P-丙3-3 同主题同读法。
- 不修 P-乙2-8：同 P-甲2-6（强杀残留 tmp 无清理通道）：无功能影响的卫生项 + 文档缺口。
- 不修 P-乙3-2：「远程会话与本机 runtime 独立」是方案 B 架构事实，但代理下游鉴权热读本机 spawn token，使「本机 runtime 未起 + 连远程」形态半可用（connect ok、下游 auth 全拒 1008）；补齐需产品裁决：connect 前置检查直接失败，或 spawn-on-demand 拉起本机 runtime。
- 不修 P-乙3-5：同 P-甲2-7（本地代理下游未认证连接无上限/无时限）：回环信任边界内不设防，server 侧跨网络才有心跳判死。
- 不修 P-丙1-3：WHATWG 解析改写形态（userinfo / 查询串 / 片段）的根治是收紧 host 字符集，但收紧会拒绝合法少见形态（纯数字名、下划线、多级 .local）；「显示目标 ≠ 实连目标」的锚定需要协议层统一显示实连目标，超出校验层。
- 不修 P-丙1-7：同 P-甲2-4（客户端心跳只测 RTT 不判死）：新增存活判定机制属设计裁决。
- 不修 P-丙1-8：「替身从真实源生成」需类型级契约测试或代码生成，M1 替身面 3 个、字段 5 个，工程成本不划算；漂移风险已被 T/B 两层对照吸收——T 类真机 case（T1-T5）锁真实形态，假远端漂移时 B 类绿而 T 类红即暴露。
- 不修 P-丙1-9：formatConnectionString 的生产消费点是「服务端复制连接串」入口，被 M1 范围裁决裁掉（设计 §5 未含）；函数 + B7 保留是契约先行取舍（连接串格式是协议面，B7 锁往返恒等）。【裁决项 A22】
- 不修 P-丙1-10：mode / hostInfo / linkStatus 三字段是设计 §3 统一目标模型的过渡面（renderer M1 经 rl:get-status 消费同源数据，快照装饰给 M2 目标迁移承载）；只写不读是过渡形态而非死代码——字段 wire 形态在 B1 有断言。【裁决项 A21/A23 族】
- 不修 P-丙2-1：P3-7 落地后断开/改连在入队前同步终止在途握手 socket，旧尝试的迟到结果（无论成败）不再产生——本条防护的「迟到失败污染新会话」路径被终止机制前置消化；复现（late-failure-kills-new）摘守卫后转绿，变异验证失去判别力。同锚（重连代数守卫）的可测性由 P-丙2-4/P-甲1-3 的复现承担（摘行后仍红）。
- 不修 P-丙2-2：同 P-丙2-1 的机制变化：teardown 同步终止使「握手成功返回时 generation/phase 已换」的窗口不复存在（socket 已死，handshakeOnce 以 error settle 走 catch）；复现（stale-host-info）摘守卫后转绿，变异验证失去判别力。同锚可测性由 P-丙2-4/P-甲1-3 承担。
- 不修 P-丙2-3：已连 A 时连 B 的切换语义是 UX 裁决：隐式断开 A + 直切 B（现状，一次性重载到 B）与先确认再切换都成立；连接对话框在已连接态无确认层。
- 不修 P-丙2-5：设计 §2 方案 B 的明确取舍：renderer 恒连 localhost 代理，「连的是谁」核对锚 = 本机 spawn token（回环信任边界），远端身份经快照装饰面呈现；透传远端凭据会让 token 进 renderer，违反「token 不出 main」红线。
- 不修 P-丙2-6：B2 阴性断言（首连失败不进退避，计数恒 1）的正对照在同探针文件 B3（杀 runtime 后 attempt 递增）与 B1（迁移计数 2）建立，同一观测通道（status 推送）跨子命令复用；B2 内再建对照是重复保险。
- 不修 P-丙2-7：runtimeId 重启感知锚的消费点（远端换实例提示）在 M1 UX 范围裁决中裁掉（静默更新 hostInfo）；锚随协议 v1 固化（契约先行），controller 已消费（迁移/重连判定）。【裁决项 A16/A20 族】
- 不修 P-丙3-3：同 P-乙2-5 主题（凭据三类告警——明文兜底/解密失败/加密降级——唯一出口 console）；差异只在点名面，共用「降级状态 UI 显形归 M2」的出口。
- 不修 R2-复审-1：与 P-甲2-3 同根同入口（stop 的无上界关闭等待），已并入该条登记合并裁决，不单独开修复出口。

## 编号对照

- P-甲1-1 = card-01 的修剪发现：failConnect / failCurrent 用 fire-and-forget 的 teardownRemoteState()，其 `await proxy.stop()` 之后的共享状态复位（target / activeToken / activeSubagentId / proxy / proxyPort）不复查代数：失败后同 tick 接上的下一个 connect 已建好的新会话被上一会话的迟到复位清空——状态显示 connected，但首次上游断开（远端重启 / 网络抖动）即终态 failed「重连目标缺失，请重新发起连接」并迁回本机，远端重启恢复能力在该会话上失效
- P-甲1-2 = card-01 的修剪发现：首连在途时 disconnect（关闭）不取消握手：opChain 串行让 doDisconnect 排在 doConnect 之后，awaitOpen / awaitFirstFrame 的 stale 只在注册时判一次；关闭后握手照常完成并继续执行剩余动作（置 connected、触发迁入迁移 = 窗口重载、save=true 时落存档、回写 lastConnectedAt），随后才迁回再重载一次；disconnect 的 Promise 悬挂到握手剩余超时，用户看到的失败分类是 timeout 而非取消
- P-甲1-3 = card-01 的修剪发现：attemptReconnect 不在 opChain 上，其 catch 分支不复查代数与相位：重连尝试在途时 disconnect 或改连别的主机后，迟到的重连失败回调仍改写当前状态——(a) 已 idle 的控制器被打成 failed 并显示旧主机的失败分类；(b) timeout / closed 类迟到失败在 idle 态再推一次状态并留下退避定时器，违反「idle 不持有定时器」红线；(c) 改连 B 后 A 的迟到失败（auth-rejected）直接 failCurrent 撕掉 B 的健康会话并停掉 B 的代理
- P-甲2-1 = card-02 的修剪发现：runtime.restart 的「受控退出」绕过 runtime 自己的 graceful shutdown 链：handleRuntimeRestart 在 ack 后 100ms 直接 process.exit(193)，不调用 SIGTERM 所走的 shutdown()（cancelAllPendingRespawns / btw dispose / recentWorkspaces 与 project 的 flushAll / watcher dispose / claimLedger / PTY 销毁 / server.stop→destroyAll（pi 子进程 session_shutdown）/ closeCrashJournal / closeLogger）——同一「重启」动作，本机走 supervisor 的 SIGTERM 是优雅退出，远端走协议帧是带特殊退出码的硬退出
- P-甲2-2 = card-02 的修剪发现：restart ack 等待只有超时一个出口：上游在 ack 到达前断开时 pendingRestartAck 不被拒绝（onUpstreamClosed 不触碰它），restartRuntime 挂满 restartAckTimeoutMs（生产 10s）才报「远端未回应 ack」，期间 opChain 上的 disconnect / connect 全部排队；ack 帧在远端退出窗口丢失时，重启实际已完成且已重连到新实例，restartRuntime 仍返回 ok:false 的超时失败
- P-甲2-3 = card-02 的修剪发现：LocalProxyServer.stop() 没有自有上界：httpServer.close(cb) 要等全部连接关闭才回调，而 wss.close() 不 terminate 在册下游，下游若不应答关闭帧就要等 ws 库缺省 closeTimeout（30s）；teardownRemoteState 在 opChain 上 await 它，disconnect 悬挂 30s，期间 connect / restart / disconnect 全部排队——「未连远程时不持有 socket 与定时器」的清场本身可能卡半分钟
- P-甲2-4 = card-02 的修剪发现：客户端（main 控制器）对无 pong 的上游没有判死：startPing 只测 RTT，连续无 pong 不终止连接也不转 reconnecting；对端休眠 / 网络路径消失后状态条恒显 connected、rttMs 冻结在最后一个样本，代理仍认为上游就绪，下游带 id 的 RPC 既无回包也不回 upstream_unavailable——「降级统一出口」在这一形态下失效
- P-甲2-5 = card-02 的修剪发现：上游已收到关闭帧但 TCP 尚未断开（readyState=CLOSING）的窗口里，代理仍判 upstreamReady，带 id 的下游请求帧经 sendUpstream 发送失败后被静默丢弃（返回 false 被调用方忽略），不回 upstream_unavailable 信封——renderer 的 pending RPC 悬挂，直到上游 'close' 事件到达才恢复显式失败出口
- P-甲2-6 = card-02 的修剪发现：kill -9 落在存档写中途：恢复不被阻碍（每回合重读都是完整 envelope、零撕裂读，rename 原子性成立），但每次命中都在数据目录残留一个 remote-hosts.json.<pid>-<n>.tmp 孤儿文件且永不清理——atomic-write-json 的 *.tmp 孤儿清扫兜底只对 update 工作目录声明，数据目录没有对应清扫；孤儿文件承载整份密文（safeStorage 不可用时是明文 token，权限 0600）
- P-甲2-7 = card-02 的修剪发现：代理下游连接没有鉴权时限：连上后不发首帧 auth 的连接永久留在下游池（Map 条目 + socket），直到代理停止；server 侧 runtime 同样无认证墙钟（已随 ADR-0122 退役，注释写明由心跳兜底），代理侧既无认证时限也无心跳
- P-甲3-1 = card-03 的修剪发现：多进程并发写同一存档的终态语义未声明（登记级）：rename 原子性成立、读方零撕裂，但每个进程持有各自的内存表并整表回写，末位写者通吃——4 个写者各写 20 条互异记录，终态只剩末位写者内存表里的那一份，其余全部丢失且无任何告警
- P-甲3-2 = card-03 的修剪发现：同内容重复写入不做查重：同一条 host:port + token 的主机记录连存 5 次得到 5 条记录、5 个不同 id，存档按 id 寻址、无内容键——连接串重复粘贴、设置页重复「添加主机」会堆叠出多条同名同址记录（连接时选哪条无提示）
- P-甲3-3 = card-03 的修剪发现：编辑在用记录的地址后重连仍打旧目标（登记级）：按存档连接的会话只在重连时热取 token（currentToken），目标 host / port 在首连时拷进 controller.target 后不再回读存档——用户把在用记录改成新地址并保存成功，断线重连依旧连旧地址，界面无法自愈；api.md 只声明「token 轮换热生效」，地址变更语义未声明
- P-甲3-4 = card-03 的修剪发现：存档写盘失败后内存表已被改动且不回滚：save / remove 都是先改内存再 persist，persist 抛错时 invoke 拒绝（界面报错）但内存表保留新值——列表刷新与按 id 连接都用未落盘的新值，重启后回退旧值；内存与盘在同一进程内分叉
- P-甲3-5 = card-07 的修剪发现：实机探针公共件的 safeStorage 替身不可逆：docs/remote-connect/probes/lib.mjs 的 standInSafeStorage.encryptString 返回 base64 字符串而非 Buffer（适配器契约 SafeStorageAdapter.encryptString → Buffer），host-store 随后的 payload.toString('base64') 对字符串是空操作，读侧 decryptString 又把已解码的明文当 base64 解——用它落盘后任何「重新读盘」都是「解密失败 → 空表」；实机 case B1–B5 因此只验证到内存表，真实解密分支在实机路径上从未被执行，lib.mjs:291-295 注释「替身只做可逆编码，让真实加解密分支与落盘分支被真实执行」与 fact-check.md 外部接口核实表「B1 经 host-store 真实加解密分支」均不成立
- P-甲3-6 = card-09 的修剪发现：「0600 + fsync 原子写」的掉电防护不完整（静态读码，未复现）：atomicWriteJsonFile 只对 tmp 文件 fsync，rename 之后不 fsync 父目录——掉电时 rename 可能未落定，存档回退到旧内容或整文件消失（读侧降级空表 + 告警，不撕裂），非功能表「凭据文件半写损坏导致全部主机丢失」所列的防护对这一形态不覆盖；存量工具（MF-1-9），本分支 host-store 两处新调用依赖它
- P-乙1-1 = card-04 的修剪发现：runtime 收到未认证连接发来的 4 字节文本帧 `null`：handleRawMessage 对 JSON.parse 结果不判空就读 .type，TypeError 逃逸为 uncaughtException，进程走关停（端口立即拒绝服务，退出码 1）——任何能连上 WS 端口的客户端无需 token 即可打停 server 端 runtime，全部会话失去管理。
- P-乙1-2 = card-04 的修剪发现：按存档连接的会话在重连时地址沿用 connect 时刻冻结的 this.target、token 却从存档热取：用户在「重连中」编辑该主机记录只改地址 → 重连仍拨旧地址（改址不生效、连回旧主机）；改地址并换 token → 新 token 被发给旧地址（凭据泄露给用户已迁离的地址）；全程迁移不触发、界面无任何提示。
- P-乙1-3 = card-04 的修剪发现：远端 ws 帧里的字符串（auth.result 的 reason、首帧 type、hostInfo 的 hostname / platform / osVersion / appVersion）只判 typeof，无长度上界也不压平：1 MiB 的 reason / type 被原样拼进 failure.detail 推给 renderer 错误面板；1 MiB 的 hostname 与含换行、NUL、U+202E 的字段进入每次 rl:status-updated 推送和每个装饰快照（RUNTIME_PORT 推送与快照读口），连接一次即广播 6.4 MB，此后每次 RTT 推送再带约 1.3 MB。
- P-乙1-4 = card-04 的修剪发现：host 判据四处实现不同源：parseConnectionString 与 main isValidRemoteHost 只拦空白 / 斜杠 / 冒号，放行 `?` `#` `\` `@` `%` 等 URL 元字符，实际落点随之改变（`?` `#` `\` 使端口落缺省 80、`@` 前段成为 userinfo、`%2E` 被解码），状态条与存档显示的仍是校验串；连接对话框 validateAddr 与设置页编辑表单用 `/[\s/]/`（无冒号判定），放行 `[::1]` 这类含冒号 host，随后被 main 以原始内部错误串拒绝。
- P-乙1-5 = card-04 的修剪发现：同一 host:port 重复保存不去重、不提示：连接对话框勾选保存连 3 次得 3 条同名记录，rl:hosts:save 新建路径同样不查重，主机列表随连接次数累积。
- P-乙2-1 = card-05 的修剪发现：控制器把存档记录写盘失败当成连接失败：数据目录只读（磁盘满同形态）下，按存档首连时 recordConnected 抛错 → rl:connect 以 EACCES reject 而非 {ok:false}，main 相位却已 connected 并已触发迁移；已建立的会话遇上游断开、重连握手已成功后，recordConnected 抛错被 catch 判为 protocol-error → 会话终止并迁回本机（窗口再重载一次）。
- P-乙2-2 = card-05 的修剪发现：remote-hosts.json 被换成 FIFO（或指向 FIFO 的 symlink）时读路径直接 readFileSync，无非常规文件前置检查，构造 RemoteHostStore 永久阻塞；main.ts:305 在模块顶层同步构造该 store——应用启动卡死、无窗口，直到用户手动删除该文件。
- P-乙2-3 = card-05 的修剪发现：存量路径（不在本分支 diff 内，任务书点名的攻击面）：runtime 侧 remote-access.json 热读同样无非常规文件检查——开态下一次 WS 握手触发 readFileSync(FIFO)，同步阻塞整个 runtime 事件循环，/health 不再应答，全部会话停摆。
- P-乙2-4 = card-05 的修剪发现：存档降级为空表后的首次写盘整文件覆盖原存档、不留隔离副本：启动时一次瞬态解密失败（如钥匙串未解锁）后，用户随手保存一台主机，原有多台主机的记录即永久丢失——不保存直接重启本可完整读回。
- P-乙2-5 = card-05 的修剪发现：非功能表声明的「损坏降级空表 + 响亮告警」在用户面不成立：告警只有 console.error 一条出口（打包版不可见），store 无降级状态读口，rl:hosts:list 对「损坏降级」与「从未保存过主机」返回逐字相同的空数组，用户只会看到主机列表变空。与 fact-check R8 相邻但不是一回事：R8 讲告警可追溯性，本条讲声明的必要非功能项在用户面未达成。
- P-乙2-6 = card-05 的修剪发现：RemoteHostStore 四个写入口（save 新建 / save 编辑 / remove / recordConnected）都先改内存表再写盘，写盘失败不回滚：只读目录下调用抛 EACCES 后，rl:hosts:list 仍显示未落盘的新记录、改名与删除，重启后这些变化消失。
- P-乙2-7 = card-05 的修剪发现：带 BOM 的合法存档被误判为「非法 JSON」降级空表（readFileSync 不去 BOM、JSON.parse 直接报错），全部主机丢失；另 0644 的明文 envelope 读侧照收、不归位权限，而告警文案称「以 0600 明文落盘」。
- P-乙2-8 = card-05 的修剪发现：存档写到一半被杀会残留 remote-hosts.json.<pid>-<n>.tmp，无清理通道且四文档未登记（仓内唯一的 *.tmp 清扫只扫 update 目录）；明文兜底形态下残留文件含 token 明文（0600）。原子性本身成立：写到一半 / 写完未 rename × 明文 / 加密四种杀点，正式文件字节均不变。
- P-乙2-9 = card-05 的修剪发现：既有探针夹具 standInSafeStorage 不可往返：encryptString 返回字符串而非 Buffer，store 侧 `payload.toString('base64')` 对字符串是空操作，解密不是加密的逆运算，凡重载必报「解密失败」；现有 B1–B5 的 store 都是新建临时目录的单实例、无重载路径，故未暴露——实机探针从未执行过解密分支，fact-check「B1 经 host-store 真实加解密分支」只覆盖加密半边。
- P-乙3-1 = card-06 的修剪发现：controller 的上游 WebSocket 未设 maxPayload（ws 库缺省 100 MiB），MAX_WS_PAYLOAD_BYTES（16 MiB）只加在代理的下游 server 上：远端可推送超过标尺的单帧并完整透传到 renderer，入站上限在远端方向失效。
- P-乙3-2 = card-06 的修剪发现：本机 runtime 未起（supervisor 快照为 null）时 rl:connect 仍报 ok 并触发迁移重载窗口，但代理下游鉴权取不到本机 spawn token 一律拒绝（1008）、快照读口返回 null——远程不可达却无任何提示；此状态下 rl:restart-runtime 打到远端，不拉起本机 runtime，用户没有恢复入口。
- P-乙3-3 = card-06 的修剪发现：连接对话框的「取消」只收起对话框、不调 rl:disconnect，连接在途界面没有断开入口；即便调用 disconnect，它排在 opChain 的 connect 之后，在途握手照等满超时才收敛；连接成功后仍迁移重载。连带：「进入主机」的主机身份确认步在 connected 即重载面前不可操作——此半边为静态读码，未做 GUI 复现。
- P-乙3-4 = card-06 的修剪发现：IPC 可控字符串无长度上界：10 万字符的 host 校验放行，连接失败信息把整串原样回显进 failure.detail 送进错误面板；1 MiB 的主机名被 rl:hosts:save 接受落盘（存档 1.8 MB）、重载照收、每次 rl:hosts:list 整串进 renderer。
- P-乙3-5 = card-06 的修剪发现：本地代理的下游未认证连接无数量上限、无认证超时、无心跳：300 条不发 auth 的连接 1.2 秒后全数保持打开；runtime 侧同形态由心跳约 30 秒终结，代理侧没有对应机制。
- P-丙1-1 = card-07 的修剪发现：api.md 第 4 节「关闭」行与 proxy-server.ts 头注释（15-17 行、174 行）仍写「上游断开 → 代理以 1000 关闭全部下游」，实态（F3 修复 96d1ce482 后）是上游断开时下游保持 OPEN，B1 断言的也是保持 OPEN。F3 修复只改了实现与 B1，同簇声明（api.md、同文件两处注释）没有同步；proxy-server.ts 198-203 行的新注释与 15-17 行旧注释在同一文件互相矛盾。
- P-丙1-2 = card-07 的修剪发现：api.md 第 8 节与编号对照仍把已修复的 R16（runProbe 退出路径不清理）写成现行「已知缺陷」，要求「修掉前跑完须按 PID 清理」；fact-check.md 已消除段、acceptance.md 运行前置第 2 条、lib.mjs 实态（failExit 与 finally 都先 sweep 再退出）三处都说已修复。交付文档教用户做已无必要的清理，并与同目录另两份文档矛盾。
- P-丙1-3 = card-07 的修剪发现：host 判据（validators.isValidRemoteHost 与 parseConnectionString 同款：非空且不含空白 / 斜杠 / 冒号）放行会被 WHATWG URL 解析改写的地址：`shown.example@127.0.0.1`（userinfo 形态：校验与状态 target 显示这整串，实际连 127.0.0.1，握手成功）；`127.0.0.1\x`、`127.0.0.1?q`（实际端口变成 80，校验端口被丢弃）；`127.0.0.1#`（ws 库拒绝，落 protocol-error「连接异常：The URL contains a fragment identifier」）。连接串与表单两入口同一判据，保存的记录 host 就是这类串——列表显示的目标与实际连接目标可以不是一回事。
- P-丙1-4 = card-07 的修剪发现：降级路径错位：存档写盘失败被当作协议错误。重连握手已成功、上游已接回代理，随后 hosts.recordConnected → persist 抛错（EACCES / 磁盘满同形态），落在 attemptReconnect 的 catch 里被归类成 failCurrent('protocol-error', '重连异常：…')：一条健康连接被终结成 failed 并触发迁回（窗口重载）。回写「最后连接时间」只是记录，不应有权力杀连接。
- P-丙1-5 = card-07 的修剪发现：首连建立后落存档（直连 save=true）写盘抛错：connect() 以 EACCES reject，但此时相位已是 connected、迁移已触发。renderer 的 startConnect 把 reject 当通道异常 → 显示「closed」错误面板与 main 的英文报错原文，而状态条同时显示已连接；pushStatus 与 RUNTIME_PORT 广播被跳过。连接结果与存档结果被混在一个 Promise 里。
- P-丙1-6 = card-07 的修剪发现：rl:hosts:remove 写盘失败时内存与盘面分叉：records 先删再 persist，persist 抛错后不回滚——rl:hosts:list 已不列这台主机（用户认为凭据已清），盘上 remote-hosts.json 仍含该 token；此后任一次成功写盘才会真正清掉，若不再写盘则 token 留到下次重写。
- P-丙1-7 = card-07 的修剪发现：客户端心跳只测 RTT、没有判死：上游不应答 pong（网络半开 / 对端休眠，TCP 不断）时约 16 次心跳后相位仍 connected、rttMs 无样本、代理仍按「上游就绪」转发——带 id 的 RPC 被送进死 socket，800ms 内没有任何回包（连 upstream_unavailable 都没有），请求悬挂而界面显示已连接。server 侧同款机制是连续 2 次无 pong 即 terminate；客户端侧的代价（断网 / 休眠唤醒后长时间假在线）未在设计或 fact-check 登记。 renderer 侧的 pending RPC 按 ADR-0190 无超时兜底（packages/core/src/transport/api/pending.ts register 注释「runtime 不回 = 挂住」），所以假在线期间请求不是慢，是无限期挂住。
- P-丙1-8 = card-07 的修剪发现：三处替身（单测 FakeRemoteRuntime、探针 stubServer、fake / standIn safeStorage）都是手写字面量，不从真实源生成，仓内也没有常驻的机械对账（fact-check A14 已登记为「修剪 card-07 的对账点」）。本次机械对账（真实 runtime 构建产物实跑取帧 vs 三处替身，逐帧比递归键结构）当前 0 漂移：auth.result ok / reject、runtime.restart.ack、裸跑形态、旧 server 形态（对照合并基源码）全对上。唯一时序差异：真实 runtime 拒绝后关 1008，单测替身不关连接（controller 读 ok:false 即分类，不受影响）。对账探针可升格为 case，替身再漂移即红。
- P-丙1-9 = card-07 的修剪发现：零引用导出 / 死成员（diff 新增范围，清单式全量 grep）：formatConnectionString 生产零调用（只有 barrel 再导出、单测与 B7——服务端「复制连接串」入口不进 M1，函数先于消费方落地）；LocalProxyServer.listeningPort 全仓零引用；downstreamCount、RemoteHostStore.fileMode 只有测试引用；rawDataToText 只在 frames.ts 内使用却导出；REMOTE_HOSTS_FILENAME 只有测试引用；8 个导出类型只在本文件使用（RlConnectOutcome / RlRestartOutcome / RemoteLinkControllerDeps / SafeStorageAdapter / RemoteHostSaveInput / ProxySpawnAuthSource / SendLikeWebContents / RlHostsSaveInput），其中 RemoteHostSaveInput 与 RlHostsSaveInput 是同一载荷的两份同构类型。
- P-丙1-10 = card-07 的修剪发现：RuntimeTargetSnapshot 的三个扩展字段 mode / hostInfo / linkStatus 只写不读：生产源码读取点为零（renderer 的远端身份与相位全走 rl:get-status / rl:status-updated；字面量 remote-proxy 只出现在 controller.ts 的写入点和一条 main 单测）。protocol.ts 注释「远程代理目标由 main RuntimeLink 在快照上补齐，renderer 据此判读差异面」不成立；linkStatus 与 rl:get-status 是同一份状态的两个出口。快照装饰实际起作用的只有 port 一个字段。
- P-丙1-11 = card-07 的修剪发现：renderer 表单判据与 main 校验器分叉：对话框 validateAddr 按最后一个冒号切分且不拒冒号（设置页行内编辑同款），`a:b:8718` 被表单放行并提交 {host:'a:b'}；main 的 isValidRemoteHost 拒冒号 → parseRlConnectInput 返回 null → invoke rejection → 对话框按「closed」显示 main 的英文编程错误原文。RemoteLinkDialog.vue 与 validators.ts 都自称「判据同源 / 由两处注释互指锚定」，实际三处（parseConnectionString 取首个冒号、表单取末个冒号、main 拒冒号）对同一输入三种结果。
- P-丙1-12 = card-07 的修剪发现：validators.ts 93-94 行与 host-store.ts 212-213 行注释声称「validators 对无 id 且无 token 的输入返回 null」，实态是 parseRlHostsSaveInput 放行（返回 {name,host,port}），到 RemoteHostStore.save 才抛 'token is required for a new record'。行为仍是拒绝，只是守卫位置与注释不符——读注释会以为 store 里的兜底 throw 是死代码。
- P-丙1-13 = card-07 的修剪发现：探针公共件 lib.mjs 的 safeStorage 替身不可逆：encryptString 返回 base64 字符串，而真实契约是 encryptString(plainText): Buffer（electron.d.ts:11804）。host-store 写侧的 payload.toString('base64') 对字符串是空操作，盘上 payload = base64(明文 JSON)；读侧把解码后的明文 Buffer 交给 decryptString，又被 base64 解码一次成乱码，JSON.parse 抛错落「解密失败 → 空表」。实测：用该替身落盘的加密存档，新实例读回 0 条。lib.mjs 注释「替身只做可逆编码，让真实加解密分支与落盘分支被真实执行」不成立；B1 的「save 落存档」只在同一实例的内存表上成立（controller-e2e 只建一次 store，从不新实例读盘）。对照：单测替身 fakeSafeStorage 是 Buffer 型、对称，读回 1 条——host-store 对真实 safeStorage 的写读对称没有问题，缺陷只在探针替身。后果：加密存档「落盘 → 新进程读回」这条路径没有任何实机 case 覆盖，日后补这条 case 必红。
- P-丙2-1 = card-08 的修剪发现：重连尝试在途时切到另一台健康主机 B，旧尝试的迟到 auth 拒绝把 B 的新连接打成 failed 终态并触发迁回（窗口重载）：attemptReconnect 的 catch 分支（auth-rejected / version-incompatible / protocol-error → failCurrent）没有代数核对，成功分支有（generation !== this.generation 即丢弃）。时序前提：旧上游对 auth 应答慢于切到 B 的握手耗时（断网唤醒、服务重启中的慢应答形态；默认 authTimeoutMs 10s 窗口内都可能）。
- P-丙2-2 = card-08 的修剪发现：重连尝试在途时切到主机 B，旧尝试迟到成功会把 hostInfo 覆盖成旧主机 A：handshakeOnce 在调用方做代数核对之前就写 this.hostInfo（状态单点），代数失配只丢弃 ws、不回滚已写入的 hostInfo。结果连着 B（target=B 的端口）却 getStatus().hostInfo 与装饰快照 hostInfo 都是 A——状态条主机名与快照里的远端身份串台，且这次覆盖不产生状态推送（静默），下一次 RTT 推送才把 A 的主机名推给 renderer。
- P-丙2-3 = card-08 的修剪发现：已连接 A 时连接 B（设置页主机列表「连接」钮无已连接禁用态，打开对话框即 startConnect）不触发目标迁移：doConnect 开头的 teardownRemoteState 不复位 migrationActive，连上 B 时 migrationActive 仍为 true 而跳过 onTargetMigration。代理已换端口、旧下游被 1000 关闭，但窗口不重载——设计「迁移 = 窗口重载」在换主机路径失效，renderer 留着主机 A 的内存态。连接本身能恢复只因 core 仲裁对 failed 态豁免同 seq 快照（切换瞬间下游被关进 failed），不是迁移机制在起作用。
- P-丙2-4 = card-08 的修剪发现：重连尝试在途时用户断开，旧尝试超时后的收尾没有代数核对：timeout / closed 分支照常 reconnectAttempt+1、pushStatus、scheduleReconnect——idle 态再收到一条 {phase:idle} 推送并留下一个 200ms 退避定时器（到期后 attemptReconnect 因相位不符空转返回）。违反 controller 自述的「idle 态不持有任何 socket / 定时器」红线；同一缺口在 P-丙2-1 是致命形态，这里是空转形态。
- P-丙2-5 = card-08 的修剪发现：remote 活跃期的下游身份凭据取自本机 runtime：代理下游 auth 比对的是本机 spawn token、回执 runtimeId 是本机实例 id。本机 runtime 一旦退出或重启（supervisor 把快照清 null），远端上游再健康，代理也拒绝 renderer 下游（bad_token + 1008），decorateSnapshot(null) 返回 null、RUNTIME_PORT 广播被跳过。设计目标16「两角色互不影响」在这个方向不成立：本机 runtime 的生命周期直接决定远程会话可用性。renderer 侧同向：core 的 use-connection 在 remote-proxy 形态仍监听本机 supervisor 的 runtime-restarting / runtime-failed 并置 restarting / failed 态。
- P-丙2-6 = card-08 的修剪发现：B2 的阴性断言「首连失败不进重连退避（替身只收到首连一次）」没有正对照：只断言计数恒为 1，未证明同一观测通道在确有重连时会增长。补测：退避期每个 attempt 恰好一次握手（上游侧 auth 数与连接数相等、随 attempt 增长），观测通道有效、无重复劳动——B2 自身缺这次正对照。
- P-丙2-7 = card-08 的修剪发现：hostInfo.runtimeId 这个「重启感知锚」没有消费方：shared 契约、protocol.ts 两处、useRemoteLink 注释、design 目标5、api.md 第 3/4 节都声明「重启完成感知 = 重连后 hostInfo.runtimeId 变化」，生产源码对它的读取为零——controller 在 handshakeOnce 里直接覆盖 this.hostInfo（不比较新旧），renderer 组件、store、composable 都不读。识别分支并不存在：远端重启后窗口不重载、缓存不刷新，旧实例的内存态（会话列表、运行中任务）原样保留；P-丙2-2 的身份串台也因此无人能察觉。信号来源本身是真的（supervisor 经 env TAIJI_RUNTIME_ID 签发，process-control.ts:427），缺的是读取侧。
- P-丙3-1 = card-09 的修剪发现：连接对话框关闭后 token 残留并跨会话回显：直连成功后关闭对话框，再从设置页「手动输入」以空表单打开，令牌输入框仍显示上一次的 token 原文（输入框是明文文本型，非密码型）；粘贴连接串预填的 token 同样在关闭后残留。对话框实例在 AppShell 常驻挂载，token ref 在应用生命周期内不清（打开时只在带 parts 预填才赋值，从不置空；注释只交代了失败重试要保留输入）。renderer 侧对「保存过的 token 不回显」做得干净（RemoteHostView 剥 token、编辑框留空保留），但直连输入的 token 走了另一条路。
- P-丙3-2 = card-09 的修剪发现：设置页「添加主机」粘贴框派发对话框后不清空：含 token 明文的整条连接串（taiji-connect://host:port/<token>）留在输入框里，设置页不关就一直可见。
- P-丙3-3 = card-09 的修剪发现：【加深 R8】明文兜底、解密失败、加密降级三类涉及凭据的告警，唯一出口是 main 的裸 console（host-store.ts 10 处 console.warn / error，0 处 mainLogger）；shared 契约里没有存档形态字段，renderer 无从得知；打包版 main 的 console 无落盘通道（main-logger.ts 头注释自述「打包版 stdout 无人收集」）。design 目标12 声明的「响亮告警」在生产形态下没有人能听到：token 以明文落盘、或已加密凭据因解密失败整表清空，用户都收不到任何提示。R8 把 remote-link 告警记为可追溯性缺口，这里把它落到具体的安全告知缺口上。
- P-丙3-4 = card-09 的修剪发现：存档父目录权限依赖缺省 0755（atomicWriteJsonFile 用 mkdirSync recursive 的缺省 mode），api.md 第 5 节与 design 非功能表只声明文件 0600，没有声明目录取舍。文件 0600 在场时同机其他用户只能看到文件名与大小（含 pid 的 tmp 文件名），读不到内容——取舍本身可接受，但属未登记的依赖缺省。
- P-丙3-5 = card-09 的修剪发现：加密 → 明文的降级路径未登记：盘上是密文、safeStorage 变为不可用时，读侧解密失败清空整表（已登记）；此后任一次保存把密文文件整体改写成明文形态（encrypted:false、token 明文、0600），原文件里其余主机的记录随之丢失。api.md 第 5 节只写了「不可用平台的明文兜底」与「恢复后自动转加密」的升级方向，没有写降级方向及其两个后果。
- R-复审-1 = card-05 的修剪发现：quarantineCorruptFile 的备份位被换成 FIFO / symlink-to-FIFO 时 copyFileSync 打开写端阻塞，store 构造卡死——P-乙2-2 同构漏口经波次 1 新增的备份路径复发，且同在 main 顶层构造。
- R-复审-2 = card-05 的修剪发现：远端可控 hostname 为空串（extractHostInfo 只判类型）时落 name 为空串的记录，下次启动读侧复检按 all-or-nothing 降级整表——波次 1 修复只封「超长」维度，空值维度同构漏口。
- R-复审-3 = card-07 的修剪发现：api.md 曾无条件声明「父目录 0700」，实现 mkdirSync 对已存在目录 no-op——声明为假。审查修复波次裁决文档改轨：0700 目录声明删除，改为「文件 0600 唯一防线 + 明文形态读侧权限归位」；新声明面锚定读侧归位实现（plaintext 路径 restoreFileMode 调用行，摘行则文档声明失去实现支撑）。
- R-复审-4 = card-02 的修剪发现：detachUpstream 对 OPEN 上游仍 ws.close()：不应答关闭帧的远端使 disconnect 后 idle 态残留半开 socket + 30s closeTimeout 定时器——terminateQuietly 不变量（波次 1 立起）的同构入口漏网。
- R-复审-5 = card-08 的修剪发现：p2-2b 修订判定对「挂满 ack 超时才收敛」形态不判别（restartAt < 7000ms 界宽于注入的 800ms 超时，未修复代码同样通过）；所引 api.md §4「契约内诚实失败」无对应明文。收紧为 restartAt < 注入超时后，摘 甲2-2 修复行时 p2-2b 与 p2-2a 双双转红（已实测）。
- R2-复审-1 = card-02 的修剪发现：proxy.stop() 对下游走 graceful close（closeDownstream 1000）：哑下游残留 CLOSING + 30s closeTimeout，httpServer.close 回调被拖住，stop() promise 至多挂 30s——P-甲2-3 的下游侧同义再发现。
- R2-复审-2 = card-07 的修剪发现：archive-connected 测试「只读目录」腿前提失真：beforeEach 的 mkdtemp 目录可写，save 腿实际写盘成功，「失败不传播」是无错形态下的空洞断言。修正为真只读目录（chmod 0500）+ 告警断言。

## git status 快照（clean=true）

- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）
