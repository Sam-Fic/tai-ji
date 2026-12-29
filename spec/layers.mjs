// 统一升级域交付：层级、任务根、禁改路径、设计锁定文件（tree-plant 7.0 唯一权威源）。
// 层序 = 执行顺序（L0 契约骨架 → L7 集成收尾）；同层并发；每节点一个可派发任务。
// ── 目标架构一句话（设计依据 = .tmp/runtime-update/upstream-findings.md §5，事实锚点均已在本 worktree 源码核实）──
// 升级入口统一到 runtime：新增 WS update 域（status/check/download/install RPC + progress/error 广播），
// 检查/下载/preloaded/状态机/autocheck 单源迁入 runtime 纯 Node；main 收缩为薄安装执行器（换装 + app.quit
// + pi-only 分支 + self-healer 留 main），经既有 Node IPC 通道（spawn stdio 第 4 项 'ipc'，runtime-ready
// 同通道）扩展 B1 消息族。语义矩阵：update 域 = 「升级你连着的这个 app」——移动端→服务端、桌面直连→本机、
// 桌面 remote→WS 域升级服务端 + IPC 面升级本机（分流范式先例 = remote-link/controller.ts:395-403
// restartRuntime 的 local/remote 路由）。
// ── ADR-0190 合规锚（最高优先级）──
// 升级链路禁止任何「等 N 时间就判死/终止/放弃」：安装请求发出后 runtime 的收终依据 = main 回执（加速路径）
// / WS 断连信号 / <dataDir>/update/ 磁盘状态（update-result.json 跨进程 SSOT，apps/electron/main/update/
// constants.ts:34 注释明示），三者为确定性事实，无超时判死分支。移动端升级触发改位后的退避重连
// （1s 起步倍增 8s 封顶）= 白名单⑥「远程互连会话保活」同族，l5-docs-sync 节点同批登记。
// ── probe 测试壳协调契约（给 tests.mjs 环节：case 命令形态 node spec/probes/<name>.mjs 或 verify-taiji 入口）──
// 前缀按节点域认领：shared 契约 → shared-update-contract-*.mjs；runtime 升级域 → runtime-update-*.mjs；
// main/B1 → b1-install-*.mjs；桌面 renderer → desktop-update-*.mjs；移动端 → mobile-update-*.mjs；
// 集成层 → trunk-*.mjs（端到端主路径，G12 先行登记）与 integration-*.mjs；docs 节点通常无 probe。
// 层首注释的 branch 标签 = case 关联层标签（一层一个，与 layers 下标无机器绑定，宿主保持一致）。

export const layers = [
  // ── L0 branch:shared-contract（契约骨架，probe 前缀 shared-update-contract-*）────────
  // 契约先行：WS 域帧与 B1 IPC 消息族是全部后续节点的接口锚，实现期不改（类型 + 常量 + 字段注释
  // 即代码单源，不新建规约文档——AGENTS.md「约定优先落在代码里」）。
  [
    {
      // WS 域走业务路由：runtime.restart 是传输层拦截（进程退出码语义归连接生命周期，
      // protocol.ts:536-544 + connection-manager.ts:484 拦截位），update 域是业务职责
      // （升级编排不涉进程生死——换装与 quit 由 main 执行），故走 server.ts 业务 handler
      // 注册（24 域同形），不新增拦截位。
      id: "l0-ws-update-contract",
      goal: "定 WS update 域契约：status/check/download/install 四 RPC 与 progress/error 广播帧的字面量常量、payload/reply 形状、升级状态枚举（status 快照含当前版本/远端最新/preloaded 在场/阶段/错误，下载中阶段快照含进度值——百分比必需、字节量可选，页面重载/重连后经 status 拉取仍可见，progress 广播与快照同源；download 受理即返——后台进行，进度经广播与 status 双通道可见；SSOT = shared 单文件，帧登记先例 protocol.ts:536-544 runtime.restart）",
      writes: [
        "packages/shared/src/update-domain.ts",
        "packages/shared/src/protocol.ts",
        "packages/shared/src/index.ts",
        "packages/shared/src/__tests__/update-domain.test.ts",
        "spec/probes/shared-update-contract-ws-frame.mjs",
        "scripts/shared-module-registry.json",
        "scripts/check-session-hidden-surface.mjs",
        "packages/runtime/test/route-coverage.test.ts",
      ],
      tests: ["packages/shared/src/__tests__/update-domain.test.ts"],
      sourceRefs: ["intent-02", "intent-20"],
    },
    {
      // B1 通道载体已存在：process-control.ts:438 spawn stdio 第 4 项 'ipc'（runtime-ready
      // 通知在用），:470-476 child.on('message') 当前仅透传 'runtime-ready' 其余忽略——
      // 扩展受理消息族即可，不新建通道。方向说明：check/download 是 main→runtime 委托
      // （remote 态桌面本机升级时 renderer 只有 IPC 面可达 main，而检查下载单源在 runtime），
      // install 是 runtime→main 请求（换装 + quit 是 main 独有能力）。
      id: "l0-b1-ipc-contract",
      goal: "定 B1 Node IPC 消息契约：main→runtime 的 check/download 委托请求、runtime→main 的 install 请求/受理凭据/终态回执/进度事件（消息类型常量与形状 SSOT = shared 单文件，通道先例 process-control.ts:438/:470-476）；同节点在 ipc-channels.ts update:* 族（:263-269）登记通道分工语义注释——WS 域 = 升级所连 app、IPC 面 = remote 态本机升级",
      writes: [
        "packages/shared/src/update-b1-ipc.ts",
        "packages/shared/src/ipc-channels.ts",
        "packages/shared/src/index.ts",
        "packages/shared/src/__tests__/update-b1-ipc.test.ts",
        "spec/probes/shared-update-contract-b1-ipc.mjs",
        "scripts/shared-module-registry.json",
        "scripts/check-session-hidden-surface.mjs",
      ],
      tests: ["packages/shared/src/__tests__/update-b1-ipc.test.ts"],
      sourceRefs: ["intent-02", "intent-20"],
    },
  ],
  // ── L1 branch:runtime-update-domain（runtime 升级域内核，纯 Node，probe 前缀 runtime-update-*）──
  // 迁移语义：release-checker 族自 apps/electron/main/ 迁入 packages/runtime/src/services/update/，
  // 剥 electron 依赖（纯 Node：undici ProxyAgent + node:crypto sha256 + spawn curl 兜底 +
  // buildOutboundChildEnv 出站契约——upgrade-fetch.ts:27 现行同契约）。迁移后 main 侧删除
  // （l2-b1-main-side 节点执行删除），单源 = runtime。
  [
    {
      id: "l1-update-check",
      goal: "承接 l0-ws-update-contract：多源版本检查迁入 runtime 纯 Node（release-checker.ts + update/ 的 release-sources/source-resolver/registry-sources/validate-release 迁移；15min 正/负缓存 + 403/429 per-source 2h 退避语义保持；检查结果形状 = l0 status payload，检查触发供 RPC 与 autocheck 与 B1 委托三路复用）",
      writes: [
        "packages/runtime/src/services/update/check/**",
        "packages/runtime/src/services/update/net/**",
        "packages/runtime/src/services/update/__tests__/**",
        "spec/probes/runtime-update-check-sources.mjs",
        "scripts/check-real-tests-map.mjs",
        "test-guard/integration-fs-pool.json",
        ".githooks/check_pi_type_leak.py",
        ".githooks/check_platform_divergences.py",
      ],
      tests: ["packages/runtime/src/services/update/__tests__/check-sources.test.ts"],
      sourceRefs: ["intent-20"],
    },
    {
      // pi 预取联动：pi-prefetch/pi-runtime-cache 迁 runtime（缓存目录 <dataDir> 树，
      // shared/paths 单源两端可达）；disposition 判定与换 pi 执行留 main（l2-b1-main-side）。
      id: "l1-update-download",
      goal: "承接 l0-ws-update-contract：下载与 preloaded 管理迁入 runtime（download-asset 断点续传 + undici ProxyAgent 代理 + sha256 校验 + curl 兜底引擎 + pick-platform-asset + preloaded 保留最新 3 份（现行 PRELOADED_INSTALLER_KEEP_COUNT 语义）+ pi 预取联动（pi-prefetch/pi-runtime-cache 迁移）；产物落 <dataDir>/update/——getUpdateDir 现行即 shared/paths getDataDir 单源（update/constants.ts:29），跨进程磁盘 SSOT 无迁移问题；进度事件形状 = l0 progress 帧）",
      writes: [
        "packages/runtime/src/services/update/download/**",
        "packages/runtime/src/services/update/preloaded/**",
        "packages/runtime/src/services/update/pi/**",
        "packages/runtime/src/services/update/__tests__/**",
        "spec/probes/runtime-update-download-preloaded.mjs",
        "scripts/check-real-tests-map.mjs",
        "test-guard/integration-fs-pool.json",
        ".githooks/check_pi_type_leak.py",
        ".githooks/check_platform_divergences.py",
        "packages/runtime/package.json",
        "packages/runtime/tsup.config.ts",
        "pnpm-lock.yaml",
      ],
      tests: [
        "packages/runtime/src/services/update/__tests__/download-asset.test.ts",
        "packages/runtime/src/services/update/__tests__/preloaded.test.ts",
      ],
      sourceRefs: ["intent-20"],
    },
    {
      // autocheck 宿主迁移是「入口挪 runtime」的直接推论：调度在 runtime 才能让移动端
      // （无 renderer 调度层）吃到自动检查。30s 首查 + 15min 周期是产品功能定时
      // （ADR-0190 白名单④类目，use-app-update-autocheck.ts 头注释既有例外登记），迁移
      // 不改语义只换宿主；visibility 补查不迁（visibility 是客户端事件，runtime 无对应物），
      // 客户端恢复可见即拉 status（拉为主 ADR-0097），15min 服务端缓存兜底防频刷。
      id: "l1-update-state",
      goal: "承接 l0-ws-update-contract：升级状态机与 autocheck 调度（状态判定以磁盘为事实源：preloaded-update.json / pending-update.json / update-result.json 读取与快照推导，形状 = l0 status 快照；快照推导含下载中阶段进度值——源 = runtime 内存下载状态，与 progress 广播同源推进，页面重载后进度可见的承载点；autocheck 宿主自 renderer 迁入：30s 首查 + 15min 周期 + 静默预下载（下载成功写 preloaded 不推 progress 的现行语义保持））",
      writes: [
        "packages/runtime/src/services/update/state/**",
        "packages/runtime/src/services/update/__tests__/**",
        "spec/probes/runtime-update-state-disk-recovery.mjs",
        "spec/probes/runtime-update-autocheck.mjs",
      ],
      tests: [
        "packages/runtime/src/services/update/__tests__/update-state.test.ts",
        "packages/runtime/src/services/update/__tests__/autocheck.test.ts",
      ],
      sourceRefs: ["intent-20"],
    },
    {
      // 收终纪律（ADR-0190）：install 请求发出后 runtime 等三态——main 回执（加速路径）/
      // WS 断连信号（main quit 连带）/ 磁盘 update-result.json——任何一条到达即可收终并
      // 广播客户端，无超时判死分支；main 崩溃 = 客户端断线重连后重查磁盘。
      id: "l1-update-orchestrator",
      goal: "承接 l0-ws-update-contract 与 l0-b1-ipc-contract：升级编排与 B1 runtime 侧（install 编排：状态迁移 → process.send 请求 main → 以回执/断连信号/磁盘终态三态收终并广播，禁超时判死；受理 main 的 check/download 委托转发内核并向 main 推进度事件；装配点 = runtime index.ts process.send({type:'runtime-ready'}) 同位（index.ts:2219），B1 发送端与受理端同节点内聚）",
      writes: [
        "packages/runtime/src/services/update/orchestrator.ts",
        "packages/runtime/src/services/update/b1-bridge.ts",
        "packages/runtime/src/index.ts",
        "packages/runtime/src/services/update/__tests__/**",
      ],
      tests: [
        "packages/runtime/src/services/update/__tests__/update-orchestrator.test.ts",
        "packages/runtime/src/services/update/__tests__/b1-bridge.test.ts",
      ],
      sourceRefs: ["intent-02", "intent-20"],
    },
  ],
  // ── L2 branch:main-b1（出口面装配：WS RPC 门面 + B1 main 侧，probe 前缀 runtime-update-* / b1-install-*）──
  // 本层是 runtime 域对外出口的收口：RPC 门面（runtime 侧）与 IPC 面缩薄（main 侧）并行，
  // 接口锚 = L0 契约 + L1 内核导出面。
  [
    {
      id: "l2-update-rpc",
      goal: "承接 l1-update-orchestrator 与 l1-update-state 与 l1-update-check 与 l1-update-download：WS RPC 门面与广播（transport/update-message-handler.ts 新建，形态对齐 quota-message-handler.ts 的 handles/switch + HandlerContext 注入；server.ts 装配注册；progress/error 广播发全员 WS 客户端——桌面 renderer 与移动端是直连 runtime 的平级客户端（server.ts:786 注释），服务端升级进度双端同见）",
      writes: [
        "packages/runtime/src/transport/update-message-handler.ts",
        "packages/runtime/src/transport/server.ts",
        "packages/runtime/src/transport/__tests__/**",
        "spec/probes/runtime-update-rpc-facade.mjs",
        "packages/runtime/test/route-coverage.test.ts",
        "packages/runtime/src/services/update/__tests__/**",
        "packages/runtime/src/services/update/b1-bridge.ts",
        "packages/runtime/src/services/update/orchestrator.ts",
      ],
      tests: ["packages/runtime/src/transport/__tests__/update-message-handler.test.ts"],
      sourceRefs: ["intent-02", "intent-20"],
    },
    {
      // main 缩薄边界：删除 release-checker.ts 与 update/ 的检查下载源文件族（单源已迁
      // runtime），保留安装执行面（platform-updater/updater-script/win-updater-cmd/
      // orchestrator 的 installUpdate/compat-ingest/compat-restart/pi-upgrade-disposition/
      // manual-claim/startup-error-queue/update-self-healer/error-log）——换装与 app.quit
      // 与 pi-only 分支（update-handlers.ts:626 triggerRestart:false）与 self-healer
      // （app 启动序绑定）是 main 独有能力。旧 main/test/ 的 release-checker*.test.ts
      // 随源删除，检查逻辑测试由 L1 runtime 侧新测承接。
      id: "l2-b1-main-side",
      goal: "承接 l0-b1-ipc-contract 与 l1-update-state：B1 main 侧受理与桌面 IPC 面缩薄（process-control.ts child.on('message') 扩展消息族受理、runtime-ready 单类型语义保持；update-handlers.ts 缩薄：check/download IPC → B1 委托 runtime、install IPC → 本地执行器（orchestrator.installUpdate + pi-only 分支 + scheduleQuit=setImmediate(app.quit()) 现行编排 :649 保持）、self-healer 与 compat-restart 留 main、换装复用 platform-updater.ts（设计锁定不改）；旧 release-checker.ts 与 update/ 检查下载源删除（迁 runtime）+ 对应 main/test 旧测试删除；委托请求契约演化：check/download 委托请求携带 main 解析的 proxyUrl（safeStorage 加密凭证在 runtime 读不可解的跨进程解决通道——runtime 检查/下载链 options.proxyUrl 注入覆盖内部读取，不发明第二通道））",
      writes: [
        "apps/electron/main/supervisor/process-control.ts",
        "apps/electron/main/gateway/update-handlers.ts",
        "apps/electron/main/update/**",
        "apps/electron/main/release-checker.ts",
        "apps/electron/main/test/**",
        "apps/electron/main/main.ts",
        "spec/probes/b1-install-message-family.mjs",
        "packages/shared/src/update-b1-ipc.ts",
        "packages/runtime/src/services/update/b1-bridge.ts",
        "packages/runtime/src/services/update/orchestrator.ts",
        "packages/runtime/src/services/update/check/release-checker.ts",
        "scripts/validate-runtime-bundle.sh",
        ".githooks/check_path_ref_drift.py",
        ".githooks/check-test-extremes.mjs",
        "eslint.config.mjs",
        "spec.json",
        "apps/electron/main/utils/read-regular-file.ts",
        "apps/electron/main/utils/**",
        "apps/electron/tsconfig.main.json",
        "scripts/compat/probe/compat-ingest-build-info.mjs",
        "scripts/compat/probe/compat-ingest-lazy.mjs",
        "packages/dom-core/tsconfig.json",
      ],
      tests: ["apps/electron/main/test/update-b1-handlers.test.ts"],
      sourceRefs: ["intent-20"],
    },
  ],
  // ── L3 branch:desktop-renderer（桌面客户端接入，probe 前缀 desktop-update-*）────────
  // core api 面与 useAppUpdate 改造并行：前者按 L0 帧契约写客户端域 API，后者按 L2 出口
  // 语义写分流。两节点文件不相交。
  [
    {
      id: "l3-update-client-api",
      goal: "承接 l2-update-rpc：core transport api update 域消费面（api/domains/update.ts 新建（形态对齐 config.ts 请求 + 订阅分类：getStatus/check/download/install 动作 + onProgress/onError 订阅）、api/index.ts 导出、mock update 域实现；@taiji/core 消费面是桌面 renderer 与移动端共用的唯一客户端入口——移动端不经 renderer composables 直消费此层）",
      writes: [
        "packages/core/src/transport/api/**",
        "packages/core/src/transport/mock/**",
        "packages/core/src/index.ts",
        "spec/probes/desktop-update-core-api.mjs",
      ],
      tests: ["packages/core/src/transport/api/__tests__/update-domain.test.ts"],
      sourceRefs: ["intent-02", "intent-20"],
    },
    {
      // 分流判据照抄 restartRuntime 先例（remote-link/controller.ts:395-411）：「remote
      // 活跃」先行，活跃但上游未就绪（重连中）不能回落本机——同款判据防止「远端升级中
      // 误打本机」镜像错误。local 态全走 WS 域（本机 runtime 即所连 app，install 经 B1
      // 到 main 执行）；remote 态双路并存：WS 域 = 服务端、IPC 面 = 本机（preload 面
      // RL_*/update:* 通道不变）。
      id: "l3-use-app-update-rewire",
      goal: "承接 l2-update-rpc 与 l2-b1-main-side：useAppUpdate 改造（WS update 域为主数据源 + remote 态本机 IPC 分流——路由判据照 controller.ts:395-403 restartRuntime 的「remote 活跃先行，上游未就绪不回落本机」范式；9 轴文件改造，9 态状态机导出面保持；autocheck 轴退役换「恢复可见即拉 status」；进度/错误消费走 WS 广播；本机 IPC 轴保留为 remote 态客户端升级通路）",
      writes: [
        "packages/renderer/src/composables/features/settings/**",
        "packages/renderer/src/lib/ipc.ts",
        "packages/renderer/src/__tests__/composables/**",
        "spec/probes/desktop-update-composable-split.mjs",
      ],
      tests: ["packages/renderer/src/__tests__/composables/useAppUpdate.test.ts"],
      sourceRefs: ["intent-20"],
    },
  ],
  // ── L4 branch:client-uis（多端 UI 接入：桌面 UpdatePage + 移动端，probe 前缀 desktop-update-* / mobile-update-*）──
  // UI 层并行：桌面双按钮按 L3 分流语义写，移动端按 L3 core api 写。probe 前缀仍按节点域
  // （desktop-update-*/mobile-update-*），与层标签独立。
  [
    {
      id: "l4-update-page-remote",
      goal: "承接 l3-use-app-update-rewire：桌面升级 UI（UpdatePage remote 模式双版本双按钮——客户端版本对本机 IPC 面、服务端版本对 WS 域，语义区分「升级本机 app」vs「升级所连服务端」；UpdateCheckCard 9 态适配 WS 域数据源与确认 Dialog、UpdateButton 侧栏入口；i18n zh-CN/en-US 双侧文案同批）",
      writes: [
        "packages/renderer/src/components/settings/update/**",
        "packages/renderer/src/components/settings/UpdateCheckCard.vue",
        "packages/renderer/src/components/sidebar/UpdateButton.vue",
        "packages/renderer/src/i18n/locales/**",
        "packages/renderer/src/__tests__/components/**",
        "spec/probes/desktop-update-page-dual-button.mjs",
      ],
      tests: ["packages/renderer/src/__tests__/wave3/happy-dom-13-submit-firstmessage-createflow-useappupdate-manual-channel.test.ts"],
      sourceRefs: ["intent-20"],
    },
    {
      // 退避重连形态（ADR-0190 白名单⑥同族，登记由 l5-docs-sync 承接）：只在「本页发起过
      // 升级 install 且未离开设置页」的改位在场时，onclose 任何形态启动退避循环（1s 起步
      // 倍增 8s 封顶，与 remote-link 会话保活同参数族）调 retryConnection（connection-view.ts:195
      // 编排骨架复用）；connected 即清位并拉 status 确认新版本。不依赖 close 1001 可读性
      // （ws-client.ts:184 已登记其为条件形态），任何断连形态都进循环；循环无超时上限
      // （重连直至成功或用户离开页面，无判死）。core ws-client 的 failed 终态设计不动
      // （退避循环在壳层编排，非 core 自动重连）。
      id: "l4-mobile-update",
      goal: "承接 l3-update-client-api：移动端一键升级（SettingsScreen 升级段：版本展示 + 检查/下载/安装触发与确认框 + 进度/错误状态展示——现无入口（r2-s3 G5 刻意不留假入口），本次以真实能力面接入；升级触发改位 + 断线退避重连：1s 起步倍增 8s 封顶循环调 retryConnection、connected 清位拉 status 确认（不按用户原话字面 10s 单次实现——升级全程 15-65s 单次 10s 不满足恢复，意图 = 升级后自动恢复连接）；与 onGoingAway restarting 文案态协同（connection-view.ts:77-106）；mobile locales 双侧文案）",
      writes: ["packages/mobile-renderer/src/**", "spec/probes/mobile-update-settings-screen.mjs", "spec/probes/mobile-update-backoff-reconnect.mjs"],
      tests: ["packages/mobile-renderer/src/screens/__tests__/settings-screen.test.ts"],
      sourceRefs: ["intent-02"],
    },
  ],
  // ── L5 branch:docs-sync（文档同步，通常无 probe）──────────────────────────────────
  [
    {
      // ADR-0190 登记位置：docs/adr/decisions.md 的白名单段（⑥「远程互连会话保活」扩展
      // scope 或并列新条目，裁决措辞归实现期，登记义务由本节点锁定）；AGENTS.md 对应段
      // 同批（「时间阈值判死/等待机制禁令」白名单清单）。升级域若引入新架构级约束
      // （如 B1 通道单向语义），先登记 docs/constraints.json 再写代码（AGENTS.md 架构约束
      // 登记表纪律），登记后跑 node scripts/validate-constraints.mjs 结构校验。
      id: "l5-docs-sync",
      goal: "承接 l4-update-page-remote 与 l4-mobile-update：ADR-0190 白名单登记与文档同步（docs/adr/decisions.md：移动端升级触发改位后退避重连 1s 起步倍增 8s 封顶——仅升级触发会话态生效、退出收终归人，与 desktop-remote-connect 会话保活⑥同族；AGENTS.md 禁令段白名单清单同步；docs/constraints.json 按需登记升级域新架构约束并过 validate-constraints）",
      writes: ["docs/**", "AGENTS.md", "spec/probes/integration-adr-whitelist-registry.mjs"],
      sourceRefs: ["intent-02", "intent-20"],
    },
  ],
  // ── L6 branch:tests-probes（测试与探针资产收口，probe 壳本体在本节点落地）────────────
  [
    {
      id: "l6-tests-probes",
      goal: "承接 l5-docs-sync 与 l4-update-page-remote 与 l4-mobile-update：测试与探针资产收口（spec/probes/*.mjs 测试壳按前缀契约落地并核对全域认领无缺口：shared-update-contract-*/runtime-update-*/b1-install-*/desktop-update-*/mobile-update-*/trunk-*/integration-*；各包单测补齐与旧测试清理的对账（含 ADR 登记在场核对）；测试分层判据按 docs/TEST-STRATEGY.md——mock 型逻辑进单测，真进程/真 IO 进 case 与 gated 真测）",
      writes: [
        "spec/probes/**",
        "packages/shared/src/__tests__/**",
        "packages/runtime/src/services/update/__tests__/**",
        "packages/runtime/src/transport/__tests__/**",
        "packages/core/src/transport/api/__tests__/**",
        "packages/renderer/src/__tests__/**",
        "packages/mobile-renderer/src/screens/__tests__/**",
        "apps/electron/main/test/**",
      ],
      sourceRefs: ["intent-02", "intent-20"],
    },
  ],
  // ── L7 branch:integration（全量收口与真实集成，probe 前缀 trunk-*.mjs 端到端主路径）────
  [
    {
      id: "l7-integration-closeout",
      goal: "承接 l6-tests-probes：全量收口与真实集成（全仓单测 node scripts/run-unit-tests.mjs + pnpm -r run --if-present typecheck + bash scripts/validate-runtime-bundle.sh——runtime 新增依赖 undici 已进 tsup noExternal 后的 bundle 深度验证；跨进程契约单源核对：shared/update-domain.ts 与 update-b1-ipc.ts 常量被 runtime/main/core 三端同源 import 无字面量复制；verify-taiji 真机场景由 tests.mjs case 承载不在本节点内）",
      writes: ["scripts/validate-runtime-bundle.sh"],
      sourceRefs: ["intent-02", "intent-20"],
    },
  ],
];

// 改动范围白名单（路径段级；规格目录 spec/ 由门禁自动计入，不重复声明）。
// 收窄原因同上一交付：tree-plant 注释基线扫描器不解析正则字面量，任务根收窄到本次真实
// 改动面，排除含引号正则的无关文件（apps/electron/main 下只圈六个真实改动子面）。
// pnpm-lock.yaml：l1-update-download 迁移使 runtime 新增 undici 依赖，install 后 lock 的
// 机械变更须在范围内，否则范围核对红。
export const taskRoots = [ // oe-exempt:20261228:framework:tree-plant 规格导出由外部 gate.mjs 动态加载
  "packages/shared/src/",
  "packages/runtime/src/services/update/",
  "packages/runtime/src/transport/",
  "packages/runtime/src/index.ts",
  "packages/runtime/tsup.config.ts",
  "packages/runtime/package.json",
  "packages/runtime/test/route-coverage.test.ts",
  "packages/core/src/transport/",
  "packages/core/src/index.ts",
  "packages/renderer/src/composables/",
  "packages/renderer/src/components/",
  "packages/renderer/src/i18n/locales/",
  "packages/renderer/src/lib/ipc.ts",
  "packages/renderer/src/__tests__/",
  "packages/mobile-renderer/src/",
  "apps/electron/main/supervisor/",
  "apps/electron/main/gateway/",
  "apps/electron/main/update/",
  "apps/electron/main/release-checker.ts",
  "apps/electron/main/test/",
  "apps/electron/main/main.ts",
  "apps/electron/main/utils/read-regular-file.ts",
  "apps/electron/tsconfig.main.json",
  "docs/",
  "AGENTS.md",
  "scripts/shared-module-registry.json",
  "scripts/validate-runtime-bundle.sh",
  "scripts/check-session-hidden-surface.mjs",
  "scripts/check-real-tests-map.mjs",
  "test-guard/integration-fs-pool.json",
  ".githooks/check_pi_type_leak.py",
  ".githooks/check_platform_divergences.py",
  ".githooks/check_path_ref_drift.py",
  ".githooks/check-test-extremes.mjs",
  "eslint.config.mjs",
  "spec.json",
  "scripts/compat/probe/compat-ingest-build-info.mjs",
  "scripts/compat/probe/compat-ingest-lazy.mjs",
  "packages/dom-core/tsconfig.json",
  "pnpm-lock.yaml",
];

// 禁改路径：extensions 本交付不触（升级域不涉 pi extension）；resources 是打包产物目录；
// pi 源码不在仓内（node_modules 已禁）。任务根与禁改路径交集必须为空——已核对无交叠。
// 注意：protocol.ts / ipc-channels.ts / server.ts / process-control.ts / update-handlers.ts
// / ws-client 邻接面等契约落点都是实现期必然要改的文件，不得进本清单（锁了会造成 root
// 重跑循环）；ws-client.ts 本身零改动（帧透传）但也不锁不禁——留实现期自由度。
export const forbiddenPaths = [ // oe-exempt:20261228:framework:tree-plant 规格导出由外部 gate.mjs 动态加载
  "extensions/",
  "apps/electron/resources/",
  "node_modules/",
  "dist/",
  ".bare/",
];

// 设计锁定文件：实现期复用不改的既有机制件（root 逐文件哈希冻结，每条已核实命中现存文件）。
// 不锁契约落点（protocol.ts / ipc-channels.ts / update-domain.ts 等 L0 写入面）。
export const lockedGlobs = [ // oe-exempt:20261228:framework:tree-plant 规格导出由外部 gate.mjs 动态加载
  // 换装脚本生成器：mac detached bash（hdiutil attach → ditto → backup mv → rename 原子换装
  // → 后台 spawn 新 .app）——安装执行器复用其产物，本交付只改调用方不改生成器本体。
  "apps/electron/main/update/platform-updater.ts",
  // remote-link 本地代理纯透传（头注释明示「不做协议理解」）：update 域帧经它天然送达
  // 远端 runtime，remote 服务端升级零新增通道——锁住防止实现期顺手改透传层。
  "apps/electron/main/remote-link/proxy-server.ts",
  // mobile token 每握手热读（免重启）：升级换装重启后移动端重连即拿新 token 的既有机制，
  // 本交付不改。
  "packages/runtime/src/infra/remote-access.ts",
  // ENV SSOT（ENV_WHITELIST_PREFIXES 等）：升级域不新增 env，锁住防实现期绕 SSOT 加键。
  "packages/shared/src/constants.ts",
];

// 整份规格对应的 intent 消息标识（run/intent.json 全集；intent-25 tree-plant 承载方式、
// intent-44 独立会话承接为执行方式约束，节点级不逐条挂）。
export const sourceRefs = [
  "intent-02",
  "intent-20",
  "intent-25",
  "intent-44",
];

export const goals = [
  "升级入口统一到 runtime：新增 WS update 域（status/check/download/install RPC + progress/error 广播），检查/下载/preloaded/状态机/autocheck 单源迁入 runtime 纯 Node 实现（intent-20 入口挪 runtime + intent-02 移动端触发）",
  "main 收缩为薄安装执行器：经既有 Node IPC 通道（runtime-ready 同通道）扩展 B1 消息族双向委托——安装/换装/pi-only 分支/self-healer 留 main，检查下载单源在 runtime（intent-20）",
  "remote 模式桌面双版本双按钮：客户端升级走本机 update:* IPC 面、服务端升级走 WS update 域，分流判据照 rl:restart-runtime 的「remote 活跃先行，上游未就绪不回落本机」范式（intent-20）",
  "移动端一键升级：SettingsScreen 升级入口 + 确认框 + 状态展示 + 升级触发后断线退避重连（1s 起步倍增 8s 封顶，与 remote-link 会话保活同族，ADR-0190 白名单⑥同批登记；不按字面 10s 单次实现——升级全程 15-65s，单次 10s 不满足恢复，用户意图 = 升级后自动恢复连接）（intent-02）",
  "升级状态以磁盘为事实源（<dataDir>/update/ 下 preloaded-update.json / pending-update.json / update-result.json，shared/paths 单源推导），失败显式上报回执帧，无超时判死；autocheck 唯一宿主 = runtime（30s 首查 + 15min 周期沿用现行产品参数，ADR-0190 白名单④类目），客户端恢复可见即拉 status、visibility 7.5min 阈值逻辑退役（intent-02/20）",
];

export const exclusions = [
  "真实安装包换装（DMG/NSIS/AppImage 落盘换装）的端到端自动验证不做——case 断言边界 = 安装请求受理 + 执行器入参正确 + 回执与磁盘终态，真实换装复用既有 platform-updater.ts 及其现行测试；代价：换装脚本的平台回归依赖既有测试与人工真机验收。",
  "旧 update:* IPC 通道立即退役不做——remote 态本机升级仍由 IPC 面承接（check/download 经 B1 委托 runtime、install 直达 main 执行器）；代价：WS 域与 IPC 双通道并存，通道分工语义靠 ipc-channels.ts 注释单源维护。",
  "remote-link 代理层改动不做——proxy 纯透传天然送达 update 域帧（proxy-server.ts 已锁定佐证），remote 服务端升级零新增通道；代价：无。",
  "npm 发布线与 CI 发布管线改动不做——本交付不触版本发布、tag 与 workflow 文件；代价：无。",
  "升级包签名校验机制新增不做——沿用既有 sha256 校验（asset.digest 或 manifest 来源）；代价：维持现状校验强度，无新增。",
  "移动端「和桌面端一样」的对齐边界 = 升级核心链（检查/下载/安装触发/进度/错误/断线恢复连接）——桌面壳专属周边（update:openManualDir 手动打开安装目录、备用下载页跳转、launch 结果查看等桌面文件系统能力）不迁移移动端，浏览器环境无对等 OS 能力；代价：移动端异常恢复依赖升级域内状态与重连，无手动目录打开入口。",
  "升级历史多版本回滚 UI 不做——preloaded 保留最新 3 份现状不变，UI 只展示最新可升级版本；代价：回滚仍走既有 update:openManualDir 手动通道。",
];
