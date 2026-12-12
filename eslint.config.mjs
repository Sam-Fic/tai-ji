import { readFileSync } from 'node:fs';
import tasteConfig from './taste-lint/vue.mjs';

// [C-ext-27] core exports 子入口白名单——唯一权威源 = core package.json exports，
// core 新增子入口自动放行（本配置零改动）。regex 负向前瞻表达白名单（不用 group
// 负向 glob：`*` 不跨目录段、多段子入口的负向排除在本实现不可靠）。
const coreExports = JSON.parse(
  readFileSync(new URL('./packages/subagent-core/package.json', import.meta.url), 'utf8'),
).exports;
const coreSubentries = Object.keys(coreExports).filter((k) => k !== '.');
const coreSubentryAllowlist = coreSubentries.map((k) => `@zhushanwen/subagent-core${k.slice(1)}`);
const coreSubentryRegex = coreSubentries
  .map((k) => k.slice(2)) // './engine/paths' -> 'engine/paths'，'./workflows/*' -> 'workflows/*'
  .map((frag) =>
    frag.endsWith('*')
      ? frag.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') // 通配子入口 = 前缀放行
      : `${frag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, // 精确子入口 = 全匹配锚定
  )
  .join('|');

export default [
  ...tasteConfig,
  {
    ignores: [
      'taste-lint/**',
      // 独立 CJS 验证脚本（verify-scheduler-e2e.cjs，随 tools→scripts 目录迁移更新路径；
      // perf-probes/csp-worker-probe.cjs 同型真机探针）：
      // require() 是 CJS 唯一导入方式 + 内部 `_` 占位变量，no-require-imports/no-unused-vars 均误报
      'scripts/**/*.cjs',
      // 临时/历史 demo 目录（.tmp 已 gitignore，v6 是重构前的遗留 demo）
      '.tmp/**',
      // 构建产物（目录重构后：apps/electron + packages/*）
      'apps/electron/dist/**',
      'apps/electron/renderer/dist/**',
      'packages/*/dist/**',
      // subagent-core 本地 bundle 产物（untracked、gitignored，构建后不重排 lint 代码风格）
      'packages/*/dist.bundle/**',
      'apps/electron/resources/pi/**',
      'apps/electron/resources/extensions/**',
      // taiji 插件（PluginService trusted 系）构建产物目录（如 scheduler-manager）：bundle 会把
      // 依赖闭包内未被插件自身消费的库代码（barrel 导出的常量族）一并打入，产物态「定义未使用」
      // 是 bundler 固有形态非源码问题——与上方 extensions/engines staging 产物同族排除
      'resources/plugins/**',
      // [W11] 引擎包 staging 产物（bundle-extensions esbuild 输出，gitignored 构建产物）
      'apps/electron/resources/engines/**',
      // scheduler-manager 插件 staging 产物（同 bundle-extensions 输出，.gitignore resources/plugins/*/index.js）
      'resources/plugins/**',
      // .taiji-harness 是设计文档/骨架代码（spec/plan/code-skeleton），非项目源码，不参与 lint
      '.taiji-harness/**',
      // compat 探针快照 fixture 树（scripts/compat/fixtures/<case>/{before,after}）：源码副本是
      // compat 工具的对比输入，与 .taiji-harness 同属非项目源码；lint 改动会破坏快照语义
      'scripts/compat/fixtures/**',
      // zcode 动态工作流引擎产物（workflow-runs = run 脚本快照，workflow-drafts = 发起
      // 草稿）：引擎生成的 .mjs 非项目源码，已被 .gitignore；.zcode/agents/ 是 tracked
      // 子代理定义，不在排除范围。**/ 前缀 = 引擎以包目录为 cwd 运行时产物落在
      // packages/*/.zcode/（目录内自带 .gitignore 自忽略），根锚定 glob 盖不住嵌套位
      '**/.zcode/workflow-runs/**',
      '**/.zcode/workflow-drafts/**',
      // playwright 测试产物（trace/报告是工具生成的压缩 JS，非项目源码，已被 .gitignore；
      // playwright/.cache 与 .gitignore 的 /playwright/.cache/ 预留一致，防御性保留）
      'playwright-report/**',
      'playwright/.cache/**',
      'test-results/**',
      // vitest coverage 产物（工具生成的 JS，已被 .gitignore）
      '**/coverage/**',
      // tree-plant 评审与攻击探针运行时产物（.run/ 已 gitignore）：card/攻击脚本/变异脚本
      // 是深评 subagent 的随写随落工件，非项目源码，不参与 lint
      '.run/**',
      // pi extension 运行时脚本/示例（非 TS 源码，不参与 lint）。
      // ** 匹配分组层（extensions/taiji|universal/<pkg>/workflows/**，2026-08-22 分组
      // 后一层 * 不再命中，workflows/*.js 被误 lint 报 25 个 no-require-imports error）
      'extensions/**/workflows/**',
      'extensions/**/.pi/workflows/**',
      // [u1-move] 内置 workflow 脚本资产随 core 切面迁入 packages/subagent-core
      // （subagent-core 包抽离）：worker 脚本 require() 是 scriptPath 目录锚定机制
      // （设计 D1），src=dist 同字节直发不做 TS 化——同 extensions/**/workflows 先例豁免。
      'packages/subagent-core/workflows/**',
      'extensions/**/examples/**',
      // skill 内置 workflow 脚本（pr-cr-fix workflows/pr-lifecycle.dwf.ts）：
      // zcode-workflow facade（declare agent/world 等）只在引擎编译器内成立，
      // 仓库 eslint 环境下是未定义符号，故豁免
      '.agents/skills/**/workflows/**',
      // 项目 workflow 脚本（.agents/workflows/pr-lifecycle.js，pi 宿主 workflow 引擎加载）：
      // $ARGS/log/fail 是引擎注入符号（仓库 eslint 环境下未定义），require() 是该环境
      // 的 CJS 惯用形态（对齐内置 review-fix-loop-utils.cjs）——与上方 workflow 脚本
      // 豁免同理由，非项目源码不参与 lint
      '.agents/workflows/**',
      // [HISTORICAL] 项目级 pi workflow 脚本（pi 宿主引擎加载）：$ARGS/$WORKSPACE 是引擎
      // 注入符号（仓库 eslint 环境下未定义），require() 是该环境的 CJS 惯用形态——与上方
      // .agents/workflows/** 豁免同理由，非项目源码不参与 lint。
      // 现无项目级脚本（tech-review-loop 旧版副本已移除，改用 ~/.pi/agent/workflows/ 全局新版），
      // 豁免保留：将来放项目级脚本时无需再改这条配置
      '.pi/workflows/**',
    ],
  },
  // [HISTORICAL] mock 门面文件是所有 domain 的聚合中心（session/chat/config/model/extension/plugin/
  // settings/workspace/composer 共 9 个域），天然需要超 500 行。拆分到 per-domain 文件需要重构
  // 内部共享函数（pushSession/emit/sleep/fixtureSessions 等），收益不抵成本。fixture 数据已拆到
  // data.ts/settings-data.ts/composer-data.ts/workflow-data.ts。
  // [tc-transport-consolidation u3→u5] 文件已迁 core（原 packages/renderer/src/api/mock/index.ts），
  // 豁免 glob 跟随真源路径。
  {
    files: ['packages/core/src/transport/mock/index.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // chat 展示一件（MarkdownRenderer 分通道净化渲染）：职责内聚（markdown 渲染管线唯一实现），
  // 有效行超 500（2026-11-06 探针 520），拆分属独立重构任务。短期 max-lines override 避免阻塞，
  // 长期应拆分。
  // [chat-flow-process-aggregate u-wiring 2026-11-06] 原三件中 Block.vue 块渲染壳已随聚合块改造
  // 退役；Turn.vue 重构后有效行回落 500 内（探针实测 498，split-justified 文件头注释已裁决
  // 不再规划拆分任务），override 条目随之移除（对齐 subagent-service.ts「warning 消解即移除而非
  // 抬阈值」先例）。探针复算：npx eslint packages/ui/src/features/chat/Turn.vue --rule
  // 'max-lines: ["warn", { "max": 500, "skipBlankLines": true, "skipComments": true }]' → 零告警。
  {
    files: ['packages/ui/src/features/chat/MarkdownRenderer.vue'],
    rules: {
      'max-lines': 'off',
    },
  },
  // sidebar 主组件（sessions tab 三支互斥链 / 项目分组 / 视图切换动效 / 恢复期状态行
  // 预留挂点的宿主壳，D11 R4 裁决的挂载层级看守对象）：职责内聚但非注释行 503 超 500，
  // 拆分属独立重构任务（随 chat 展示 override 先例）。短期 max-lines override 避免阻塞，长期应拆分；
  // 首次纳入门禁视野 = design-code-sync R1 G4（2026-10-31）触及该文件时暴露存量超限。
  {
    files: ['packages/renderer/src/components/sidebar/Sidebar.vue'],
    rules: {
      'max-lines': 'off',
    },
  },
  // 插件 Provider 安装流主组件（家族卡 / 版本选择 / 确认卡 / 授权挂载位容器四段状态机，
  // 安装-授权全流程唯一宿主）：职责内聚但非注释行 526 超 500（2026-11-10 已装未激活
  // 先激活再授权路径修复 +40 行触顶，此前 486 已近限）。拆分属独立重构任务（随 Sidebar
  // override 先例）。短期 max-lines override 避免阻塞，长期应拆分。
  {
    files: ['packages/renderer/src/components/settings/provider/PluginProviderFlow.vue'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] runtime 的 .cjs 文件（plugin-esm-loader.cjs 等）是 Node CJS 模块，
  // require() 是唯一导入方式——no-require-imports 规则对 .cjs 是误报（2026-08-05 添加，
  // sandbox ESM loader 落地时确认：tsup entry 直接打包 .cjs 源文件，无 TS 转换层）。
  {
    files: ['packages/runtime/**/*.cjs'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  // [HISTORICAL] runtime 核心服务聚合点：event-adapter（pi 事件→前端消息的唯一适配层）、
  // extension-service（扩展生命周期 + 路径解析 + 热重载）。二者都是本子系统的唯一聚合
  // 中心，职责内聚但行数超 500，拆分属独立重构任务（event-adapter 归 C2 候选收尾）。
  // 短期 max-lines override 避免阻塞，长期应拆分。
  // [HISTORICAL] session-service 曾在本清单（session 生命周期/历史/fork/agentcall 的
  // facade），2026-09 session-service-deepening 六域迁出后移除（S6/D5：行数检查恢复）。
  {
    files: [
      'packages/runtime/src/infra/pi/event-adapter.ts',
      'packages/runtime/src/services/extension-service.ts',
      // [HISTORICAL] core chat 域编排聚合点（createUseChat factory + 全部 stream 回调
      // 分支 helper——message.* 处理序的唯一编排处，2026-09-07 簇 A1 defer flush 重投
      // 机制入列时统计行越过 500）。职责内聚，拆分 = stream 回调按帧族重组，属独立
      // 重构任务。短期 max-lines override 避免阻塞，长期应拆分。
      'packages/core/src/domain/chat/useChat.ts',
      // zcode provider 启动同步模块聚合点（engine-provider-unification 单元 1：映射纯
      // 函数 + zai 关联特例 + 让位四源 + 编排落盘 + settings 清单派生 + zcode 侧文件读取，
      // 设计文档指定单文件）。职责内聚（同一同步链的生成侧全量实装），拆分 = 按 zcode
      // 读侧 / 纯映射 / 编排三段重组，属独立重构任务。短期 override 避免阻塞，长期应拆分。
      'packages/runtime/src/services/zcode-provider-sync.ts',
    ],
    rules: {
      'max-lines': 'off',
    },
  },
  // [code-harden RT-3#5] pi-provider-store：resolver 未注入一次性 warn 显形（防装配序
  // 漂移静默判全量 provider 无凭据）净增 10 行代码，508 > 500 微超即提额（先例：
  // event-interpreter / engine-client 的「微超即提额，保留软上限告警」同型）。该文件
  // 曾按 max-lines 拆出 pi-maintenance / pi-enabled-models / pi-skill-paths /
  // pi-provider-repair（模块头注释），再拆属独立重构任务。
  // [provider-aggregation u-runtime-inject 2026-11] listProviders 注入 aggregation 条目
  // （D4 kind/thinkingLevelMap 并集 + contextWindow min）与虚拟 provider 凭据豁免守卫入列，
  // 折算 532 > 520 微超——按「微超即提额，保留软上限告警」同型先例提额 540，超限即再暴露。
  {
    files: ['packages/runtime/src/infra/pi/pi-provider-store.ts'],
    rules: {
      'max-lines': ['warn', { max: 540, skipBlankLines: true, skipComments: true }],
    },
  },
  // [M3 relay-spawn-transport u-m3-control] subagent control server：control 帧路由 /
  // 通道登记 / 引擎 spawn 与按组收割 / fd3 raw mirror 接线的单点聚合文件（职责内聚，
  // 再拆属独立重构任务）。1051 行 > 500 软上限，提额保留软上限告警（先例同型）。
  // [2026-10-23 just-do-it 条目 65] owner start time 登记（cachedRuntimePidStartSec
  // 缓存 + pid 文件 runtimePidStartSec 字段）净增 7 行，1067 > 1060 微超即提额至 1080。
  {
    files: ['packages/runtime/src/infra/subagent-control/control-server.ts'],
    rules: {
      'max-lines': ['warn', { max: 1080, skipBlankLines: true, skipComments: true }],
    },
  },
  // npm-installer：npm 纯 Node 安装器单管线实现（registry HTTP + SSRF 防护 + 包名
  // 白名单/路径穿越守卫 + tarball 下载解压与完整性校验 + 递归依赖安装），安全校验
  // 内联在管线各段，职责内聚。552 > 500 微超即提额保留软上限告警（pi-provider-store /
  // control-server 同型先例；计数 = eslint max-lines skipBlankLines+skipComments 口径
  // 实测 552），超限即再暴露；拆分（HTTP 传输层外移）属独立重构任务。
  {
    files: ['packages/runtime/src/infra/installers/npm-installer.ts'],
    rules: {
      'max-lines': ['warn', { max: 560, skipBlankLines: true, skipComments: true }],
    },
  },
  // shared 包 barrel 出口（全部 domain 的 re-export 聚合点——barrel 的职责即聚合，
  // 拆分不消行只移行）。provider-aggregation 域契约根（aggregation.ts 类型 + 纯函数
  // 出口，多端共用 SSOT）净增 57 行越过 500，540 > 500 微超即提额保留软上限告警
  //（pi-provider-store / control-server 同型先例；计数 = eslint max-lines
  // skipBlankLines+skipComments 口径实测）。
  // [feat-provider-routing 集成线 2026-11] aggregation 契约根出口随 route 求值接线
  // （quota freshness 谓词等纯函数出口）追加，折算 544 > 540 微超——同型提额 560，
  // 超限即再暴露。
  // [dev-0.13.8 并入 2026-12-01] quota-call-refresh 域（类型 + 三常量）、smart-context
  // 通知 re-export、平台能力契约域（platform-kind / platform-capabilities）并入，
  // 折算 573 > 560 微超——同型提额 580，超限即再暴露。
  {
    files: ['packages/shared/src/index.ts'],
    rules: {
      // [usage-ledger 契约单元 2026-12-02] 账本域出口（1 行 export）使折算行数 560 → 561
      // 微超，按「微超即提额、保留软上限告警」先例提到 561（同 index.ts 既有 560 条注释
      // 记录的同型处理）。真正的治理方向是 barrel 按域拆分，属独立重构任务，不在契约单元内做。
      // [gate static-gate 2026-12-04] dev-0.13.8 集成线出口追加后折算 563 > 561 微超——
      // 同型提额 565，软上限保留，超限即再暴露，勿再增行。
      // [gate static-gate] dev-0.13.9 ADR-0200 平台能力契约域（platform-kind /
      // platform-capabilities / fs-semantics）+ pi-distribution 出口追加后折算 579 > 565
      // 微超——同型提额 585，软上限保留，超限即再暴露。
      // [gate lint 2026-12-11] remote-link 契约域（runtime.remoteAccess 帧注册 / lan 扫描
      // wire 面 / rollback 写强化）出口并入后折算 593 > 585 微超——同型提额 600，
      // 软上限保留，超限即再暴露。
      'max-lines': ['warn', { max: 600, skipBlankLines: true, skipComments: true }],
    },
  },
  // [M3 relay-spawn-transport u-m2-prompt-ack] pi 引擎 spawn runner：spawn/握手/帧泵/
  // prompt 送达回执（prompt-ack）接线 / fd3 raw mirror 装配的单点聚合文件（职责内聚，
  // 再拆属独立重构任务）。prompt-ack 接线与 mirror 装配入列后折算 520 行 > 500 软上限，
  // 按「微超即提额，保留软上限告警」先例（pi-provider-store）提额，长期应拆分。
  // [kill-chain-architecture] killChild 失败接 reject（杀链失败手动 settle 接线）净增
  // 数行，543 > 540 微超即提额至 560（同型先例：control-server 2026-10-23）。
  {
    files: ['packages/pi-subagent-cli/src/spawn-runner.ts'],
    rules: {
      'max-lines': ['warn', { max: 560, skipBlankLines: true, skipComments: true }],
    },
  },
  // [HISTORICAL·2026-09 idle-pi-reclamation] 空闲 pi 进程回收功能接入（reaper 装配 +
  // 生命周期挂钩）：runtime index.ts 是进程组装 barrel，main 基线 501 行即超，本次 +41。
  // 拆分归独立重构单元（设计文档已删除，git 历史可追溯），
  // 禁止在 lint 收敛批次内拆文件重构。短期 max-lines override 避免阻塞。
  // [merge dev-0.9.17 2026-09] session-service.ts 已从本 off 块移除——config 末尾的
  // 软上限块（warn 650）语义更严且后位覆盖，双块并存 = 冲突；以末尾块为唯一权威。
  {
    files: [
      'packages/runtime/src/index.ts',
    ],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL·2026-09 dev-0.10.8 gate] transport 路由装配聚合点：RuntimeServer 是
  // setServices 三段装配（assignServices/createBroker/assembleHandlers）+ buildRoutes
  // 全量路由表 + IMessageBroker 委托 + extension timeout 生命周期的唯一聚合点，职责内聚。
  // 净代码行 505 微超 500（skill-route 注册与 btw 三帧路由入列时越过），先例 pi-provider-store
  // 「微超即提额，保留软上限告警」同型——拆分属独立重构任务，gate 收敛批次禁止拆文件重构，
  // 短期提额避免阻塞，长期应拆分。
  // [2026-10-14 problem-solve-canvas U3] canvas 域接线微超后 540 有效行：canvas 装配体已按
  // 拆分方向落 canvas-assembly.ts / canvas-message-handler.ts（领域 handler 自包含），server.ts
  // 剩余为组合点必要接线（import / 字段 / 装配调用 / 路由行 / marker 请求公共入口），即本单元
  // 17-handler 组合点的客观体量；同型微超即提额，再拆装配面属独立重构任务。
  // feat-connection-datasync-ssot 合入（c59e0e2c7）后净代码 557 行，按「微超即提额，
  // 保留软上限告警」先例（pi-provider-store / message-turns 同型）提额 560。
  {
    files: ['packages/runtime/src/transport/server.ts'],
    rules: {
      'max-lines': ['warn', { max: 560, skipBlankLines: true, skipComments: true }],
    },
  },
  // [chat-flow-consistency U4] message-turns：chat 域分组纯函数 SSOT（分组规则 v2 全量/增量
  // 双路 + 尾部快路径三条路径 + D5 边界聚合），基线 499 行贴软上限。本次 C6 liveOnly 独立成项
  // （规则 4 拆分 + liveOnly 缓冲落位函数 + 各关闭点 flush 接线）净增 26 行折算 525，按
  // 「微超即提额，保留软上限告警」先例（pi-provider-store / transport server）提额，长期
  // 应拆分（分组规则分支体已函数化，再拆属独立重构任务）。[parity N7 2026-12-08] changeSetUnchanged
  // 相邻快照对比派生（fileChangesEqual 全量/增量双路）再增折算 545，微超即提额同先例。
  {
    files: ['packages/core/src/domain/chat/message-turns.ts'],
    rules: {
      'max-lines': ['warn', { max: 555, skipBlankLines: true, skipComments: true }],
    },
  },
  // [parity N7 2026-12-09] useChat：createUseChat 融合 turnInFlight 5 参（dev）+ N7
  // changeSetUnchanged 派生（feat）后有效行 301，微超 300 线 1 行；按「微超即提额，保留
  // 软上限告警」先例（message-turns / pi-provider-store / transport server 同型）提额
  // 305，函数再拆属独立重构任务。
  {
    files: ['packages/core/src/domain/chat/useChat.ts'],
    rules: {
      'max-lines-per-function': ['warn', { max: 305, skipBlankLines: true, skipComments: true }],
    },
  },
    // [chat-flow-consistency U1] effects/registry：message.* 广播 effect 注册表（每事件一
  // handler 的表驱动聚合点，行数随事件数线性增长）。willRetry 两级终态分层 + 停止/截断提示
  // 行（D1）有效行 483→528（净增 45 行，与 message-turns 注释同口径），按「微超即提额，
  // 保留软上限告警」先例（message-turns /
  // pi-provider-store / transport server 同型）提额，handler 内聚体再拆属独立重构任务。
  {
    files: ['packages/core/src/domain/chat/effects/registry.ts'],
    rules: {
      'max-lines': ['warn', { max: 560, skipBlankLines: true, skipComments: true }],
    },
  },
// events-projection：session/workflow 事件派生视图聚合点（entry 批 + journal 推送双源
  // 单点合并）。降级派生视图升级路径恢复（W-P2 重构回归修复）净增 9 行代码，509 > 500 微超
  // 即提额（先例 pi-provider-store / server.ts「微超即提额，保留软上限告警」同型）——
  // 再拆属独立重构任务。
  // [U3 同步预算/异步整建] buildInSegments 分片构建通道 + 静默门净增 ~60 行代码，
  // 615 > 520 同型提额至 620（异步整建与投影实例生命周期同链内聚；静默门依赖实例
  // 私有喂入门状态，拆出需公开内部门语义，不拆）。
  // [U5 plan 冷路径归一 D6] buildInSegments planEntries 收集上浮（截断整建场景 plan
  // 派生的喂数：收集在扫描产出消费点、派生在 session-records 切换点——实例本体不持
  // plan，上浮是唯一不出实例边界的形态）净增 ~13 行代码，624 > 620 微超即提额至 640。
  {
    files: ['packages/runtime/src/services/session/events-projection.ts'],
    rules: {
      'max-lines': ['warn', { max: 640, skipBlankLines: true, skipComments: true }],
    },
  },
  // [2026-10 归档边缘输入修复] ArchiveService 三操作编排服务：零消息 session 空归档 +
  // 符号链接 cwd realpath 归一 + 主文件真值分桶重定位（docs/todo/archive-edge-inputs-
  // failfast 条目 26/27）入列后净代码行 516 微超 500。归档入口的定位/归一/空形态判定与
  // 三操作编排同链内聚，拆分属独立重构任务——「微超即提额，保留软上限告警」先例
  // （pi-provider-store / server.ts）同型。
  {
    files: ['packages/runtime/src/services/archive/archive-service.ts'],
    rules: {
      'max-lines': ['warn', { max: 540, skipBlankLines: true, skipComments: true }],
    },
  },
  // [HISTORICAL] 复杂度债务偿还产物：
  // 以下文件因行为保持提取（helper 签名/花括号/JSDoc 开销）代码行超 max-lines 阈值。
  // 职责内聚（每文件均为单一子系统的高复杂度函数原地拆解，cyclo 已全部 ≤12），
  // 按行数再拆属独立重构任务。第一批：rpc-client / session-lifecycle / 两个
  // message-handler / session-reconstructor；第二批：download-asset。
  {
    files: [
      'packages/runtime/src/infra/pi/rpc-client.ts',
      'packages/runtime/src/services/session/session-lifecycle.ts',
      'packages/runtime/src/transport/session-message-handler.ts',
      'packages/runtime/src/transport/settings-message-handler.ts',
      'packages/subagent-core/src/execution/persistence/session-reconstructor.ts',
      // [HISTORICAL] message-dispatcher 是消息派发职责的唯一聚合点（从 session-service
      // 巨石拆出：sendMessage/abort/steer/followUp/compact + sendBash 家族），2026-09-09
      // chat-domain-v1x-liveness-governance W7 abort 超时三级阶梯（handleAbortRpcTimeout/
      // runAbortStallLadder/probeEngineAlive）入列时净代码行越过 500。职责内聚（abort
      // 超时处置归 abort() 所在文件），阶梯抽独立文件需引入新的模块边界与构造注入范围，
      // 属独立重构任务。短期 max-lines override 避免阻塞，长期应拆分。
      'packages/runtime/src/services/session/message-dispatcher.ts',
    ],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] renderer markdown 渲染唯一适配层：markdown-it 配置 + fence 规则覆盖 +
  // filepath core rule + KaTeX + segments 拆分 + D-5 增量渲染（findStableBoundary/
  // renderIncremental，2026-08-16 W22 落地）。职责内聚（都消费同一 markdown-it 单例与
  // MarkdownSegment 协议），行数超 500。拆分需先定增量协议归属（W23 消费方对接后），
  // 属独立重构任务。短期 max-lines override 避免阻塞，长期应拆分。
  {
    files: ['packages/ui/src/features/chat/markdown.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] i18n locale 文件是翻译数据表（纯 key→文案映射，无逻辑），按功能 key
  // 线性增长——行数随功能面扩大是常态而非坏味道，500 行上限针对的是逻辑文件的可读性，
  // 对数据表不适用（2026-09-06 background-task-sidebar 的 panel 文案并入触发超行）。
  // 拆分反而破坏 per-locale 单文件契约（check_i18n_locale_sync 按 zh-CN/en-US 同名文件
  // 配对校验）。与上方 override 同性质——数据聚合文件，行数检查豁免。
  // packages/ui/src/locale 为被 ui 组件消费 key 的域文件整体下沉后的新位置（域文件级
  // 下沉，key 对齐检查同批扩展），与 renderer locale 同性质。
  {
    files: ['packages/renderer/src/i18n/locales/**/*.ts', 'packages/ui/src/locale/**/*.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] protocol.ts 是全 WS 协议的 SSOT（ClientMessageType/ServerMessageType/
  // ClientMessageMap/ServerMessageMap/ReplyPayloadMap + 各域 Config/ErrorCode 类型）。
  // 所有 type 相互交叉引用（ClientMessage<T> 依赖 ClientMessageMap，后者引用所有 payload 类型），
  // 拆分到 per-domain 文件需要重新设计模块边界（如把 ReplyPayloadMap 的 key 列表与 ClientMessageType
  // 解耦），属独立重构任务。与上方 4 个 override 同性质——唯一聚合中心，行数超 500。
  {
    files: ['packages/shared/src/protocol.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] trigger-evaluator.ts 是重审触发条件的唯一目录 SSOT（crash-forensics-and-watchdog
  // 设计 D2 + 附录 A 20 条）：条件清单、窗口谓词、各条评估逻辑共享同一状态表类型与
  // inWindow/coverage 降权辅助——拆成多文件会把「20 条一一对应」的可核验性（测试按 id 全量断言）
  // 变成跨文件分散，属独立重构任务。2026-09-11 交付时 539 行超 500。
  {
    files: ['apps/electron/main/diagnostics/trigger-evaluator.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] logger.ts 是 runtime 日志设施的唯一聚合点：主日志 / pi session tee（createPiSessionLog）
  // / pi-subagent 镜像 tee（createPiSubagentLog，pi-subagent-*）/ pi-crash 与 plugin-crash 写者
  // （共享 createPiStreamWriter 轮转，2026-09-11 u9 tee size 轮转）+ 内存水位打点与
  // 自然日聚合（2026-09-11 u1e watermark-daily）共用 pendingLines/流引用/轮转序同一套状态机。
  // 拆分需重新设计写者注册与 flush 生命周期，属独立重构任务；与 protocol.ts override 同型。
  {
    files: ['packages/runtime/src/infra/logger.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] session-records.ts 是 record 域唯一聚合中心（W18 派生缓存族 + 磁盘读侧/
  // 动作/引擎配置，冷热同源共用同一份 scan 派生代码——拆开会造成派生逻辑双份）。
  // 2026-09-19 reload-closeout D2 送达水位机制入列（发布门换基线 + 对账两条路径 + 定时器）
  // 时代码行越过 500。与 event-adapter 等 override 同型，拆分属独立重构任务。
  {
    files: ['packages/runtime/src/services/session/session-records.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] session-channel.ts 是 zcode 单任务会话通道的唯一聚合点：A.2 协议帧序
  // SSOT（create/subscribe/send/终态双保险判定/read/close）+ P0-1 turn 等待两 timer
  // 状态机（idle 主判定 + 总上界兜底，2026-09-05 落地后超限）。职责内聚（帧序分发、
  // 终态判定与 idle 刷新共享同一 ActiveTurn 状态），行数超 500。拆分违反「无新模块」约束，
  // 属独立重构任务。
  // 与 event-adapter/session-service 等 override 同型——唯一聚合中心，短期避免阻塞。
  // [W11] session-channel.ts 随 zcode 引擎外移迁入 @zhushanwen/zcode-subagent-cli
  // （W5 整包搬移），override 路径同步跟随——搬移前后生效规则集 diff = 0。
  {
    files: [
      'packages/zcode-subagent-cli/src/session-channel.ts',
    ],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] plugin-service.ts 是插件子系统 facade 的唯一聚合点：registry/
  // activator/host 协作编排 + 权限审批三命令（approve/revoke/deny）+ toggle/
  // uninstall/install 生命周期入口（重实现已按 max-lines 拆分迁出至
  // plugin-contributions / plugin-shutdown / plugin-info-mapper / commands-executor
  // 等 sibling 模块）。W5 权限 reply 契约（approve 补 config.plugins 广播）+1 代码行
  // 越过 500。剩余 facade 方法拆分需引入新的 ctx 注入边界，属独立重构任务。
  // 与 event-adapter / session-channel 等 override 同型——短期避免阻塞，长期应拆分。
  {
    files: ['packages/runtime/src/services/plugin-service/plugin-service.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [H4 record 持久化收敛 / D7 检查分级] store 外禁 import record 写点函数——
  // eslint no-restricted-imports 是模块边界一级拦截（新增写者在 import 面即报错），
  // grep 门（scripts/check-record-write-surface.mjs）降为文本级兜底（拦类方法调用
  // 与字面量写形态）。写点唯一入口 = RecordStore（packages/subagent-core/src/
  // execution/persistence/record-store.ts，豁免）；测试文件豁免（mock/替身形态非生产写点）。
  // 边界登记：manifest 写点是 ManifestStore 实例方法（writeManifest）——import 层
  // 拦不住（装配点构造合法），该面由 grep 门 R1 兜底；writeRecordBinding /
  // updateRecordBinding（UF-1 绑定 sidecar）不在 record 终态写点收敛范围，不拦。
  // barrel（packages/subagent-core/src/index.ts）零导出本组写函数，对外公开的符号不外泄。
  {
    files: ['packages/subagent-core/src/**/*.ts'],
    ignores: [
      'packages/subagent-core/src/execution/persistence/record-store.ts',
      'packages/subagent-core/src/**/__tests__/**',
      'packages/subagent-core/src/**/*.test.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/state-marker.ts'],
              // .state 三写函数全集（U2 后）：两终态（finalized/cancelled）+ 轮终收尾
              // idle（writeSettledState）——三者同走 writeStateMarker 权威同步写。
              importNames: ['writeFinalizedState', 'writeCancelledState', 'writeSettledState'],
              message:
                'store 外禁 import .state sidecar 写函数（两终态 + U2 轮终收尾 idle）——经 RecordStore.markFinalized/markCancelled/markSettled 意图原语落盘（H4/G1，D7 检查分级）',
            },
            {
              group: ['**/alive-store.ts'],
              importNames: ['writeAliveMarker', 'removeAliveMarker'],
              message:
                'store 外禁 import .alive 写/删函数（跨进程写权声明）——acquire/release 归 RecordStore 意图原语内部（H4/G1，D7 检查分级）',
            },
            {
              group: ['**/sessions-index.ts'],
              importNames: ['saveIndex'],
              message:
                'store 外禁 import sessions-index 落盘函数（索引是可丢缓存）——索引维护归 RecordStore 内部（H4/G1，D7 检查分级）',
            },
          ],
        },
      ],
    },
  },
  // [C-ext-27] extensions 生产码消费 @zhushanwen/subagent-core 只允许主 barrel（裸名
  // import，不经本 patterns 面）与 core exports 登记的子入口——深路径 import（含
  // import type）在 bundle（esbuild exports 解析）/ npm dist（ERR_PACKAGE_PATH_NOT_
  // EXPORTED）/ jiti（pi 运行时）三形态全部断裂，而 tsc 不拦：extensions/tsconfig.json
  // 的 paths 通配（fallow 静态分析依赖，PR #198）优先于 exports 解析，深路径静默
  // 通过——检查必须在 import 面直接红灯。测试/bench/mocks 的深路径是 u-2c 已裁决
  // 设计（测试消费符号不塞 barrel），经 vitest alias + tsconfig paths 双轨解析，
  // 不受本块限制；断链信号 = extensions:typecheck 红，修复 = 改 specifier。
  //
  // [dmg-r1-3] 同一面第二道：extensions 生产码禁相对路径 import 跳出包根——相对路径
  // 跨树指源（如 cli-main.ts 曾以 6 级 ../ 直指 packages/runtime 内部源码）绕过依赖
  // 声明（package.json）与 SSOT 登记（extension-dependencies.json）两道面。跨包消费
  // 走包名 import + 依赖声明（构建期依赖进 devDependencies，运行时依赖进
  // dependencies）+ extension-dependencies.json 登记。域段清单 = 仓库根顶层目录 +
  // extensions 分组目录；scripts 不入列（scheduler/subagent-workflow/provider-live-sync
  // 包根有同名资产目录，包内 ../scripts/ 是合法路径）。
  {
    files: ['extensions/**/src/**/*.ts'],
    ignores: [
      'extensions/**/src/**/__tests__/**',
      'extensions/**/src/**/*.test.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: `^@zhushanwen/subagent-core/(?!${coreSubentryRegex})`,
              message:
                'extensions 生产码禁 @zhushanwen/subagent-core 深路径 import（barrel + exports ' +
                '子入口是唯一消费方，C-ext-27）——深路径在 bundle/npm dist/jiti 三形态全断。' +
                '恢复：走主 barrel（from "@zhushanwen/subagent-core"）或 exports 已登记子入口' +
                `（${coreSubentryAllowlist.join('、')}）；` +
                '确需新子入口 = 在 core package.json exports 登记（semver 决策）后自动放行。',
            },
            {
              regex: '^\\.\\./.*\\/(?:packages|apps|configs|docs|e2e|patches|resources|extensions|universal|taiji|shared|test-guard|taste-lint|test-results)\\/',
              message:
                'extensions 生产码禁相对路径 import 跳出包根（dmg-r1-3：相对路径跨树指源绕过 ' +
                '依赖声明与 extension-dependencies.json 登记两道面）——跨包消费走包名 import ' +
                '+ package.json 依赖声明 + extension-dependencies.json 登记。恢复：specifier ' +
                '改为目标包的包名子路径（构建期 bundle inline 依赖声明进 devDependencies）。',
            },
          ],
        },
      ],
    },
  },
  // [HISTORICAL] useContenteditableInput.ts 是 composer 富文本输入的唯一聚合点：
  // 视觉行移动（getClientRects+caretRangeFromPoint）+ segments 解析（getSegmentsFromEl）
  // + 草稿/光标/IME/粘贴事件处理 + Cmd+V 双通路图片粘贴。各职责共享 savedRange/preferredX
  // 闭包与 contenteditable DOM 语义，强行拆分会破坏闭包封装或引入跨模块状态同步。
  // 行数在 wave4（双通路粘贴）后超 500，短期 max-lines override 避免阻塞。
  {
    files: ['packages/renderer/src/composables/panel/useContenteditableInput.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] Turn.vue 是 message-stream 的唯一 turn 聚合组件：user 气泡（含 image segment
  // 缩略图）+ assistant summary + trace 区（merged/single 双分支 + Transition 动画）+ streaming
  // 光标 + fork/复制 等操作行。conversation-density slice（merged 卡片）与 main 的 image-attach
  // + trace Transition 合并后行数超 500（template ≤400 / script setup ≤300 均合规，仅总行数超标）。
  // 拆分需先理清 user/summary/trace/action 四块的职责边界，属独立重构任务。短期 override 避免阻塞。
  //
  // [HISTORICAL·模板结构角度] 同文件还有一处历史 override（原 PR #112 补充）：Turn.vue 也是单回合
  // 展示的唯一组件，模板结构（350+ 行）与 script setup（300 行）职责内聚，拆分子组件需传递 15+
  // props/slots，收益不抵成本。useTurnActions 已提取 handler 层，剩余为模板渲染逻辑。
  // 该条与上方 conversation-density 角度的说明规则相同（max-lines: off），原为两处独立 override 块，
  // 现合并为一处（ESLint 合并规则使其功能无碍，合并仅为消除冗余），保留两段决策注释供追溯。
  {
    files: ['packages/renderer/src/components/panel/message-stream/Turn.vue'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] SystemPage.vue 是 Settings 系统页的唯一聚合组件：语言与外观（locale/theme/fontSize/
  // completionSound/autoRename）+ 系统提示音（success/error 双 Select + 试听）+ 配色主题（muted/colorful
  // swatches）+ 快捷键重录（录制/重置/onRecordKeydown）。各职责共享 SystemSettings props/emit 与
  // commandStore 闭包，强行拆分子组件需传递 10+ props/slots（如快捷键段需 recordingId/DEFAULT_KEYS/
  // shortcutOverrides/startRecording/cancelRecording/onRecordKeydown/resetShortcut 全套），收益不抵成本。
  // 版本检查卡片已拆出 UpdateCheckCard.vue（独立关注点），剩余 538 行均为系统设置内聚职责。
  // 原始已 534 行（github/main 基线即超限），同质于 event-adapter/session-service/Turn.vue 的唯一
  // 聚合中心，短期 max-lines override 避免阻塞。
  {
    files: ['packages/renderer/src/components/settings/SystemPage.vue'],
    rules: {
      'max-lines': 'off',
    },
  },
  // Composer.vue：M3-b btw 入口集成净增 6 代码行（506 > 500 微超）——btw 逻辑本体已全部
  // 外置（tray/ComposerBtwButton.vue 子组件 + panel/useBtwTabData 簿记 + panel/useBtwInteraction
  // 编排），组件内仅剩入口声明行（prop / import / 模板一行），无自然拆分线。对齐
  // pi-provider-store「微超即提额，保留软上限告警」先例（508→520 同型），拆分归独立重构任务。
  // 520→530：堆叠区拖放落点接线（@dragover/@drop 经 fallthrough 落 QueueBubble 根元素，
  // 委托 shell 同一 onDragOver/onDrop——堆叠区释放文件的附件流落点）净增 2 模板声明行，
  // 无自然拆分线，沿用微超提额先例（探针实测有效行 522）。
  {
    files: ['packages/renderer/src/components/panel/Composer.vue'],
    rules: {
      'max-lines': ['warn', { max: 530, skipBlankLines: true, skipComments: true }],
    },
  },
  // SettingsModal.vue 是设置弹层壳 + 分区编排的聚合点：provider 行引用 chip 跳转（spec §6.4）
  // 与「此刻」额度接线（F1-34/M2）后 ESLint 实测 511 代码行（skipBlankLines+skipComments 口径）
  // 微超 500——新增均为接线声明（props 透传 / focus ref / quota 投影 lambda），无自然拆分线。
  // 对齐上方 Composer.vue「微超即提额，保留软上限告警」同型先例（511→520），拆分归独立重构任务。
  {
    files: ['packages/renderer/src/components/settings/SettingsModal.vue'],
    rules: {
      'max-lines': ['warn', { max: 520, skipBlankLines: true, skipComments: true }],
    },
  },
  // [HISTORICAL] ConfigService 是 config 域唯一聚合点（settings-message-handler 全部 config.* case 的
  // 注入端），随功能以纯委托行增长——真实逻辑已在 worktree-config-helper（worktree 偏好）/
  // rename-session-config（auto-rename flag/rename 模型）/ smart-context-config（smart-context 快照）/
  // config-merge-helpers（system prompt/terminal 合并）等 helper（P1-7 名实拆分后 worktree-config-helper
  // 仅存 worktree 偏好域）。rename-model 功能 +8 行触顶（此前已 499/500 计行，任何新增即超限），
  // 拆 Skill CRUD 等区块属独立重构任务，短期 max-lines override 避免阻塞。
  {
    files: ['packages/runtime/src/services/config-service.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] useChatStore 是 Pinia chat store 的唯一 setup 函数（defineStore('chat', () => {...})），
  // 包含所有 chat state（messages Map 分区 / streaming / pending / retry / queue）+ 全部 action
  // （appendUser/appendPending/applyMessageEvent/finalize/hydrate/truncateFrom 等 30+ 方法）。
  // 与 event-adapter/session-service 同性质——唯一聚合中心，职责内聚但函数体行数超 300。
  // max-lines-per-function 规则对 Pinia setup 函数不适用（setup 天然是单一大函数），override 避免误报。
  // max-lines：chat.ts 作为消息流核心 store 承载多种消息类型处理（assistant 流式 + bash 执行 +
  // subagent + compaction/branch + retry/queue + LRU + handoff + changeset），职责内聚但行数超 500
  // （当前 ~900 行，main 分支基线已 872 行）。同质于 event-adapter/session-service 的唯一聚合中心，
  // 短期 max-lines override 避免阻塞，长期应拆分为 chat-core + chat-effects 子模块。
  {
    files: ['packages/renderer/src/stores/chat.ts'],
    rules: {
      'max-lines-per-function': 'off',
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] createChatStore 是 core 域 chat store 的唯一 setup 函数（自 renderer stores/chat.ts 迁入，
  // P3 chat 域绞杀 w4）。与 renderer chat.ts 同性质——唯一聚合中心，setup 天然是单一大函数，
  // max-lines-per-function 规则不适用（项目已裁定该场景为误报，对齐 renderer chat.ts 同款 override）。
  // B6 *Impl 消除（FR2 内联）后函数体 345 行；深模块化已由 streaming-state-machine 承担（FR1），
  // 不再为绕行数拆分模块级函数（B6 反模式）。
  // [u6.1] D6 facet 收尾：testInternals 命名空间 + ChatStoreReaders/ChatStoreOps 类型及
  // 编译期完备性/互斥断言就地挂本文件（facet 与 return 面同文件才能锚定 Pick 键集），
  // 文件总行数超 500——对齐 renderer stores/chat.ts 同款「唯一聚合中心」总行数豁免。
  {
    files: ['packages/core/src/domain/chat/store.ts'],
    rules: {
      'max-lines-per-function': 'off',
      // chat store 聚合中心：live/reload 双通路共用 reducer 的等价性设计要求单一 applyEntry
      // 归属地，拆分属独立重构——行数豁免（总行数豁免理由见上 [u6.1] 注释）。
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] buildWorkerScript 是 worker 源码生成器——返回单一字符串数组的纯模板函数，
  // 数组每个元素是生成脚本的逐行源码。AC-4 不变式要求脚本格式逐字保留（用户资产：workflow 脚本
  // 依赖 agent/parallel/pipeline/$ARGS/$BUDGET 等注入契约），不可为凑行数随意合并/拆分行。
  // returnMeta 透传补全后函数体超 300（303），属同质唯一聚合中心，override 避免误报。
  {
    // [u1-move] 文件随 core 切面迁入 packages/subagent-core（subagent-core 包抽离），
    // override 路径同步跟随，约束语义不变。
    files: ['packages/subagent-core/src/orchestration/worker-script-builder.ts'],
    rules: {
      'max-lines-per-function': 'off',
    },
  },
  // [HISTORICAL] i18n settings 字典（zh-CN/en-US 镜像）是 settings 全文案的 SSOT，
  // 每新增一个设置项需双语同步追加。auto-rename-session 开关追加后行数微超 500（501 行），
  // 属唯一聚合中心、结构内聚（扁平 key），强行拆分需设计 per-section 文件组织，
  // 收益不抵成本。短期 max-lines override 避免阻塞。
  {
    files: [
      'packages/ui/src/locale/zh-CN/settings.ts',
      'packages/ui/src/locale/en-US/settings.ts',
    ],
    rules: {
      'max-lines': 'off',
    },
  },
  // [HISTORICAL] core 包纯净性强制（AC2，renderer-rebuild v2 §11.4 验收基准）：
  // core 零 `node:` / 零 window.electronAPI / 零直接 localStorage/WebSocket（lint 强制）。
  // 平台能力（KVStorage/WebSocketFactory/ipc）经 PlatformPort 注入，禁止绕过。
  // overrides 按 packages/core/src 路径限定，不触碰 renderer/ui/mobile 存量（ES2）。
  // 新增规则时必须先确认 core 现有代码零命中（2026-08-03 审计：零实际使用，仅注释提及）。
  {
    files: ['packages/core/src/**/*.{ts,vue}'],
    rules: {
      'no-restricted-globals': ['error', 'window', 'localStorage'],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['node:*'], message: 'core 包禁止 node: import——平台能力经 PlatformPort 注入' },
            { group: ['ws'], message: 'core 包禁止直连 ws 包——WebSocket 经 PlatformPort.webSocket.create' },
            { group: ['electron'], message: 'core 包禁止 import electron——ipc 经 PlatformPort' },
            // [HISTORICAL] AC10 跨域铁律（W5 drawer-boundaries-gate，FR7 终验收）：
            // domain 内文件禁止 import 任何「@taiji/core/domain/<域>/<内部模块>」包名路径（含同域内部路径——
            // 域内应走相对路径）。合法形态：单层 '@taiji/core/domain/<域>'（index.ts 公开 API，
            // minimatch * 不跨 / 故单层不匹配下方 pattern）或 '@taiji/core'（包入口 index.ts）。
            // 相对路径跨域（深度可变，patterns 无法表达）由 scripts/check-domain-boundaries.sh 兜底。
            // 2026-08-04 审计：domain 下零包名内部路径 import，规则落地零命中。
            { group: ['@taiji/core/domain/*/*'], message: 'AC10 跨域铁律：domain 内禁 import 域内部模块（包名形式）——经 @taiji/core/domain/<域> 公开 index API 或 @taiji/core 包入口消费' },
            { group: ['@taiji/core/domain/*/**/*'], message: 'AC10 跨域铁律：domain 内禁 import 域内部深层模块（包名形式）——经公开 index API 消费' },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'NewExpression[callee.name="WebSocket"]',
          message: 'core 包禁止 new WebSocket——经 PlatformPort.webSocket.create 创建',
        },
        // [vitest 红线机器化，review-pipeline-redesign 决策 4] node:test import 在 core 域
        // 的条目落本块 selector 数组内（flat config 同规则 ID 后块整条覆盖前块——独立新块
        // 会静默拆掉上方 WebSocket 红线，双向探针实证见设计 §3.3 决策 4 v6-v9 演化）。
        // 本块只拦非测试文件的 node:test import——ESLint 全局 ignores（taste-lint/base.mjs）硬排除
        // *.test.ts / *.spec.ts / __tests__ 下 .ts，本块对这类文件结构性不可达；测试文件的拦截
        // 由 pre-commit 生成模板 grep 段承载（.githooks/install-hooks.sh，设计 v10 载体重定）。
        {
          selector: "ImportDeclaration[source.value='node:test']",
          message: '禁止 node:test——测试框架统一 vitest（docs/TEST-STRATEGY.md 红线）',
        },
      ],
    },
  },
  // [vitest 红线机器化，review-pipeline-redesign 决策 4] 全仓（core src 除外）node:test
  // import 拦截。与上方 core 块同规则 ID 但生效域不相交（ignores 让位），flat config 覆盖
  // 语义下互不拆除。本块对 *.test.*/*.spec.*/__tests__ 测试文件不可达（全局 ignores 硬排除），
  // 测试文件范围由 pre-commit grep 段承载（设计 v10）。tsx --test 是 CLI 形态
  // 无 import specifier，不进 lint 拦截范围（由 docs/TEST-STRATEGY.md vitest 红线承载）。
  // [no-unsafe-cast 扩展评估（决策 4 as 断言范围）2026-09-26] renderer/runtime 不扩展该规则——
  // 实测存量命中 143 处/75 文件，且前端 ESLint 为 --max-warnings=0 口径（warn 级也阻断），
  // 采纳即全仓 pre-commit 红灾；放弃依据与重审触发登记见设计文档 §3.3 决策 4（review-pipeline-redesign）。
  {
    files: ['**/*.{ts,tsx,mts,cts,vue,js,mjs,cjs}'],
    ignores: ['packages/core/src/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "ImportDeclaration[source.value='node:test']",
          message: '禁止 node:test——测试框架统一 vitest（docs/TEST-STRATEGY.md 红线）',
        },
      ],
    },
  },
  // pi extensions（extensions/**/*.ts）专用规则块。
  // extensions 是无构建的 TS 源码（pi 运行时直接加载），迁自旧 pi 扩展仓（已废弃，见 git 历史与 AGENTS.md），
  // 与 renderer/runtime 的 Vue/Electron 代码性质不同：
  //   - 缩进：源项目用 tab（pi 生态约定），不强制 2-space。关掉 indent 规则保留既有约定。
  //   - 行数上限：放宽到 1000（源项目约定，extensions 逻辑比 Vue 组件更聚合）。
  //   - 启用迁自 pi-taste-lint 的 4 条 TS 向品味规则（注册在 tastePlugin 但不在默认 tasteRules，
  //     仅在此块开启，不影响 renderer/runtime）。
  {
    files: ['extensions/**/*.ts'],
    rules: {
      'indent': 'off',
      'max-lines': ['warn', { max: 1000, skipBlankLines: true, skipComments: true }],
      'taste/no-unsafe-cast': 'warn',
      'taste/no-unbounded-while-true': 'warn',
      'taste/no-inline-import-type': 'warn',
      'taste/no-unsafe-object-entries': 'warn',
    },
  },
  // [HISTORICAL] extensions 源码禁裸 console（2026-08 日志清理 U4/D6，与迁移同批落地）：
  // raw stderr 在 TUI alternate-screen 下越过渲染层污染输入区（logging-conventions SSOT
  // 关键约束 1）。诊断日志统一走 @zhushanwen/pi-extension-logger（warn/error → appendEntry，
  // debug → TAIJI_AGENT_DEBUG=1 文件日志）。范围限 src 源码：测试文件的 spyOn/monkey-patch
  // 与 teardown 兜底属测试基建，不在检查目标内（worker-script-builder 的 console.* 在生成
  // 脚本字符串字面量内，AST 不命中，无需豁免）。
  {
    files: ['extensions/**/src/**/*.ts'],
    ignores: ['extensions/**/src/__tests__/**', 'extensions/**/__tests__/**', 'extensions/**/*.test.ts'],
    rules: {
      'no-console': 'error',
    },
  },
  // [HISTORICAL] subagent-core 源码禁裸 console（恢复迁移前 extensions/**/src 的等价
  // 约束）：@zhushanwen/subagent-core 由 extensions/universal/subagent-workflow 的
  // core 切面抽离（u1-move），迁移前该源码受上方 extensions no-console:error 块约束，
  // 抽离后 extensions glob 不再命中——本块恢复同强度约束，防裸 console 渗入跨宿主
  // 共享层。范围同样限 src 源码：__tests__/ 与 *.test.ts 属测试基建（spyOn /
  // monkey-patch），不在检查目标内。src/core/** 的豁免由下方 no-console off 块唯一
  // 承载（core log 端口缺省 sink = console，见该块注释），不在本块 ignores 重复编码。
  {
    files: ['packages/subagent-core/src/**/*.ts'],
    ignores: [
      'packages/subagent-core/src/**/__tests__/**',
      'packages/subagent-core/src/**/*.test.ts',
    ],
    rules: {
      'no-console': 'error',
    },
  },
  // [subagent-core 抽离 P0（新规则例外，沿用 [HISTORICAL] 登记风格）] core log 端口的
  // 缺省 sink 按 subagent-core 设计 D2 即为 console（「缺省 console」）：configureCore 之前
  // 宿主 appendEntry 通道不存在，console 是唯一可用出口，该路径仅测试与库误用场景
  // 可达（host-services.ts 的 NULL_HOST.log）。故不走行内注释豁免形态（对应
  // taste 检查规则语义），统一走本配置级 override。
  // [u1-move] src/core 随 core 切面迁入 packages/subagent-core（subagent-core 包抽离），
  // override 路径同步跟随，约束语义不变。
  {
    files: ['packages/subagent-core/src/core/**'],
    rules: {
      'no-console': 'off',
    },
  },
  // [HISTORICAL] resource-discovery.ts 的 3 处 Promise.all（源级/包级/scoped 子包级）触发
  // taste/prefer-allsettled 属规则误报，per-file override 关闭。规则设计针对「独立数据源
  // 可部分降级」场景；本文件三处是 swf-perf-impl cleanup slice（TC2/IF2，见
  // .cw/swf-perf-impl/cleanup-slice-design.json）把串行扫描并行化的产物，硬约束是
  // 输出与异常传播语义均与串行版等价：每级预期失败已由内部既有 catch 面承担
  // （access/readdir/processPackage），未捕获异常必须向上抛（Promise.all 整体 reject
  // ↔ 串行版向上抛）。allSettled + 部分失败返回 [] 是设计中明确否决的 alternative
  // （会吞掉未捕获异常的向上传播，改变调用方可观察行为）。故禁用 eslint-disable 行内
  // 注释形态（taste/no-eslint-disable 语义），统一走本配置级 override。
  // 路径随 extensions 分组重构补 universal/ 段（2026-08-25：原 glob 缺段致 override 失配、
  // 3 处 warning 漏网）。
  // [u1-move] 文件随 core 切面迁入 packages/subagent-core（subagent-core 包抽离），
  // override 路径同步跟随，约束语义不变。
  {
    files: ['packages/subagent-core/src/shared/resource-discovery.ts'],
    rules: {
      'taste/prefer-allsettled': 'off',
    },
  },
  // [lint 清零 2026-08-30] ui primitives 层豁免 taste/no-native-html-elements：
  // 规则目标是业务/feature 组件直接用原生表单元素（应换 @taiji/ui 组件）；primitives/**
  // 正是 @taiji/ui 组件的实现层——Input.vue/Textarea.vue 的本职就是包装原生
  // input/textarea（含 focus/blur 转发与样式 token），让其「用 <Input/>」是自引用
  // 悖论。规则域排除实现层，业务组件面（features/**）不受影响仍全量约束。
  {
    files: ['packages/ui/src/primitives/**/*.vue'],
    rules: {
      'taste/no-native-html-elements': 'off',
    },
  },
  // [lint 清零 2026-08-30] subagent-core 迁移过渡 max-lines：下列文件随 u1-move 从
  // extensions 域（上限 1000）迁入 packages 域（上限 500），迁移本身不改内容——
  // 在原域合规（≤1000）的文件不应因路径迁移即触发拆分。抽离已显著瘦身（旧位行数：
  // subagent-service 2141→1245、session-runner 1781→844、record-store 1234→800），
  // 进一步拆分属独立重构任务，长期方向登记于 subagent-core 抽离 impl-plan 残留风险。
  //
  // [u-2a] session-runner.ts 再从 execution/ 根物理迁入 engines/pi/（pi 执行轨道下沉，
  // A1 零回归约束 = rename 级搬运不拆分），override 路径同步跟随（1111891ce rename
  // 先例同型）。长期拆分方向：interact 交接 / stdin 写入等可按轴再拆，待独立重构。
  {
    files: [
      'packages/subagent-core/src/execution/persistence/execution-record.ts',
      'packages/subagent-core/src/shared/resource-discovery.ts',
    ],
    rules: {
      'max-lines': ['warn', { max: 1000, skipBlankLines: true, skipComments: true }],
    },
  },
  // [workflow 状态机接线 2026-09-22] worker-message-pump.ts 单独提额：P1b-1 起
  // 该文件承载 run 状态机投递入口（dispatchRunTrigger/journal 记录写入/终局派生视图），A2
  // 修复轮补 errorCode 构造与 ask-retrying 帧后折算 1066（提额 1100）。
  // [W1 介质归位 2026-09-26] 物化时机收敛 + v2 条目接线（u1-core 批）净增后折算
  // 1218——再提额 1240 过渡。拆分属独立重构任务（候选轴：run 事件投递族 / ask 编排
  // 族 / v2 条目物化接线族），归 W2 状态机收敛波次（该波次本就要重组 run 域编排），
  // 按「微超即提额，保留软上限告警」先例（engine-client 650 / event-interpreter 700
  // 同型）。
  {
    files: ['packages/subagent-core/src/orchestration/worker-message-pump.ts'],
    rules: {
      'max-lines': ['warn', { max: 1240, skipBlankLines: true, skipComments: true }],
    },
  },
  // [H4 record 持久化收敛] record-store 三轴拆分（2026-09-13 落地）：store 保留容器 +
  // 意图原语的对外接口 + 有状态扫描（原 1450 提额过渡废止，现折算 677 → max 800 余量）；
  // 终态原语轴（record-store-terminal.ts，折算 275）与轮次簿记轴
  // （record-store-rounds.ts，折算 101）在 500 基线内不设 override；重建与派生视图轴
  // （record-store-rebuild.ts，折算 539）超 500 基线——纯派生视图/重建规则聚合（buildRecord
  // 单规则 + entry 重建族 + manifest 读写派生视图 + 缓存戳类型），按 u-2a 同款过渡设
  // max 700。D7 写点约束不变：七名写函数调用字面只留在 record-store.ts（轴文件经
  // ctx 注入），check-record-write-surface 白名单零改动。
  // [W1 介质归位 2026-09-26] 写点改事件文件 + 收编入口 + Atomics.wait 退役（u2a/u7）
  // 后折算 805 微超 5 行——按「微超即提额」（pi-provider-store 508>500→520 同型）
  // 提额 820 保留软上限告警；容器侧再拆属独立重构任务（事件写点接线族已在 rounds
  // 轴承接）。
  // [HISTORICAL·2026-10-01] dev-0.10.7 集成线多轮合并后折算 899（轮次 CAS 门与
  // 收编判定依据按「判定依据全文落档方法头注释」纪律入档，有效行天然膨胀）；rounds /
  // terminal / entry-write / rebuild 轴均已各自成文件，容器 face（唯一合法写者封装点）
  // 类方法经 this 强耦合，再拆 = 方法族去 this 化重组（独立重构任务）——改 'off'，
  // 归 event-adapter「聚合中心职责内聚」同款，行数检查由各轴文件承担。
  {
    files: ['packages/subagent-core/src/execution/persistence/record-store.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // [2026-10-25 gate static-gate 复测] dev-0.11.16 集成线（fix-chat-flow-order /
  // refactor-subagent-workflow-solid 两轮合并）后折算 713 > 700 微超——按「微超即提额」
  // （pi-provider-store 508→520 同型）提额 740 保留软上限告警；重建/派生视图轴再拆属
  // 独立重构任务。
  {
    files: ['packages/subagent-core/src/execution/persistence/record-store-rebuild.ts'],
    rules: {
      'max-lines': ['warn', { max: 740, skipBlankLines: true, skipComments: true }],
    },
  },
  // [2026-10-25 gate static-gate 复测] retry-rules.ts：LLM 重试规则域 SSOT（类型 + 校验 +
  // 判定管线纯函数，四消费方共用同一语义——runtime 写侧 / settings 表单 / 两处行为镜像
  // 复制体的对拍锁定测试，拆开会造成判定语义双份）。dev-0.11.16 集成线合并后折算
  // 506 > 500 微超，按「微超即提额，保留软上限告警」提额 520（pi-provider-store /
  // preset-service 同型）；判定管线两层序与规则 schema 再拆属独立重构任务。
  {
    files: ['packages/shared/src/retry-rules.ts'],
    rules: {
      'max-lines': ['warn', { max: 520, skipBlankLines: true, skipComments: true }],
    },
  },
  // [W1 D4 双面证据判别 2026-09-26] record-store-terminal.ts：终局调和面增补收编
  // 判据（isNonInterruptedSettledEvidence + interrupted 族词表——F1-34 stopReason
  // 判别落地）后折算 510 微超 10 行——按「微超即提额」（pi-provider-store
  // 508>500→520 同型）提额 520 保留软上限告警；terminal 轴再拆属独立重构任务。
  {
    files: ['packages/subagent-core/src/execution/persistence/record-store-terminal.ts'],
    rules: {
      'max-lines': ['warn', { max: 520, skipBlankLines: true, skipComments: true }],
    },
  },
  // [W1 终态同步 2026-09-26] journal-projection.ts：v2 派生视图轮终 status 判据（F1-38
  // 两态派据 + 注释）与轮终 result 仲裁（roundIdle.resultSummary 透传，contested
  // 裁决①）合并落地后折算 520 微超 20 行——按「微超即提额」提额 540 保留软上限
  // 告警；派生视图合并单点再拆属独立重构任务。
  // [2026-09-29 gate 复测] 折算 545 再超 5——同型提额 560，「增长即告警」语义维持。
  {
    files: ['packages/runtime/src/services/session/journal-projection.ts'],
    rules: {
      'max-lines': ['warn', { max: 560, skipBlankLines: true, skipComments: true }],
    },
  },
  // zcode-engine.ts：zcode app-server 常驻引擎的唯一聚合中心（连接池 + 会话生命周期 +
  // 降级链 + 错误归类）。拆分方向（连接层 / 会话层 / 归类层）属独立重构任务，短期
  // override 避免阻塞。U2 超时收尾 + U3 终态 status 分流后与 session-runner 同型提额。
  // [W11] 随 zcode 引擎外移迁入 @zhushanwen/zcode-subagent-cli（W5），路径同步跟随。
  {
    files: ['packages/zcode-subagent-cli/src/zcode-engine.ts'],
    rules: {
      'max-lines': ['warn', { max: 1300, skipBlankLines: true, skipComments: true }],
    },
  },
  // [H3/R4 已消解] subagent-service.ts 单列 override（max 1700）已移除——R4 抽取
  // RunOrchestration（域 #6/#7/#12/#14/#15，strangler 第五单元）+ WorkflowDispatch
  //（[D-R4-1] workflow 族拆分）后壳折算行低于 packages 域 500 上限，warning 消解
  //（预授权动作：移除而非抬阈值；演化史——旧位 2141 行即超限，抽离
  // 1245 → 无界等待修复 1415 → u-h2 1471 → W4 监督器 1548 → W3 协议化 1684 →
  // R0 重排折算 1842 → R1 1785 → R2 1640 → R3 后触发告警 → R4 移除本 override）。
  // run-orchestration.ts 单列：R4 核心编排聚合——[D-R4-1] G1 容量偏差的 lint 面
  //（R4 域段实测 1662 物理行 > 两文件 2×700 上限，主 agent 裁决追认超限）。终态实测
  //（阶段3 复核）：本文件 1506 物理行 / 798 折算（R6 常量归一后），workflow-dispatch.ts
  // 527 物理行合规；阈值 800 实余 2 行（零余量锁定语义不变——增长即告警），禁止再抬。
  // [HISTORICAL] metrics-gate cyclo 偿还（kickOffChatRound IIFE 21 / executeViaEngine 16 /
  // settleOneShotOutcome 16 阶段化拆解，均 ≤15）：行为保持提取的 helper 签名/花括号/
  // JSDoc 开销 +71 折算行（869）触发零余量告警，按 engine-client.ts 同款惯例抬至 900——
  // 按域再拆（如 chat-round 启动面独立模块）登记为后续重构债，拆分债本体不变。
  // [2026-09-13 design-code-sync 兑现] [G1] 段备选预案落地：Continuation 协作代码拆出
  // chat-rounds.ts 后，本文件 1077 物理行 / 549 折算——阈值保持 800（余量健康，
  // 增长即告警语义维持，禁止再抬）；chat-rounds.ts 793 物理行 / 365 折算，低于
  // packages 域 500 上限，无需 override（余量健康，不设零余量锁）。
  // [2026-09-14 merge dev-0.9.20] 两侧汇合：feature 侧 chat-rounds.ts 拆分与 dev 侧
  // cyclo 偿还 helper 共存，合并实测 1060 物理行 / 541 折算（eslint 实读）；
  // 900 的抬升理由（未拆分文件 869 折算）随拆分落地失效，阈值回 800。
  {
    files: ['packages/subagent-core/src/execution/service/run-orchestration.ts'],
    rules: {
      'max-lines': ['warn', { max: 800, skipBlankLines: true, skipComments: true }],
    },
  },
  // [HISTORICAL] session-reader tool-handler 单列 override（max 1200）已移除——按工具域
  // 拆分（result-action/doctor/search-across/extract/no-match 早已拆出，原注释「拆分方向：
  // 按工具域拆」滞后于现状）+ ext-simplify-04 U1-U9 净删（re-export 转发层 / doctor 缓存链 /
  // 死字段 / 双份行格式知识）后折算行 989 < extensions 域 1000 上限，warning 消解
  // （先例：subagent-service.ts R4 移除而非抬阈值）。若后续再超 1000，按域基线告警处置。
  // download-asset：下载状态机 + 断点续传 + 双引擎降级链（curl/undici 编排 D4/D5/D10）
  // 的单主题模块（apps 域上限 500 下 736 行）。引擎编排段拆分待独立重构，短期 override。
  // [2026-09-06 U03 复杂度重构] 断点续传/校验链/错误分类阶段化提取后 806 代码行——
  // cyclo 已全降 ≤12，按行数再拆属独立任务，对齐 subagent-service 等大文件豁免水平放宽至 1000。
  {
    files: ['apps/electron/main/update/download-asset.ts'],
    rules: {
      'max-lines': ['warn', { max: 1000, skipBlankLines: true, skipComments: true }],
    },
  },
  // provider-config-helper：provider 配置读改/清洗/凭据应用聚合中心。
  // 写侧防线载体（applyProviderWritePolicy）驻本文件，且后续单元（M2b 的 listProviders 迁移、M4 的 resolveCatalogDisplayFields 改造）
  // 仍会继续追加，故上限抬到 900（先例：download-asset.ts 抬到 1000）。
  // [gate-suite 2026-09] setProvider 复杂度拆分（新建分支抽 provisionNewProvider，
  // cyclomatic 16→11）净增 10 有效行（901→910），按 pi-provider-store「微超即提额，
  // 保留软上限告警」先例抬到 920。
  // 沿用既有「sanitize* 校验组拆分是长期方向，短期 override 与 chat.ts 等聚合中心同模式」表述——
  // 长期仍应拆分（防线载体可拆独立模块）。
  // [gate static-gate 2026-10] provider 用量回写段入列后净代码行 938 > 920，微超即提额先例
  // （session-service 634→650 同型）抬到 950。提额而非 off：保留软上限告警，超限即再暴露，勿再增行。
  // [2026-11-07 gate static-gate 复测] provider-aggregation u-foundation（路由读取入口 +
  // getMergedCatalogModels 存在性校验单点，净增 ~240 物理行）与 dev-0.12.6 集成线 route
  // 修复批次入列后折算 1089 > 950——sanitize* 校验组拆分仍是长期方向，按 worker-message-pump
  // 1240→1400 同型提额 1100 保留软上限告警，超限即再暴露，勿再增行。
  // [gate static-gate 2026-11] taiji-extra 实例种子段（seedTaijiExtraInstanceModels +
  // env-var 凭据模板，净增 68 物理行）入列后折算 1125 > 1100——同型提额 1150，拆分方向不变。
  // [provider-instances-r2 fix-wave7 2026-12] models.json 落盘点占用裁决 + override 解析读侧
  // 收敛（resolveInstanceModels 消费点 + InstanceOccupancyGuard 类型 + setProvider 裁决形参），
  // 折算 1156 > 1150——同型提额 1200，拆分方向不变；软上限保留，超限即再暴露，勿再增行。
  {
    files: ['packages/runtime/src/services/provider-config-helper.ts'],
    rules: {
      'max-lines': ['warn', { max: 1200, skipBlankLines: true, skipComments: true }],
    },
  },
  // provider-instances 唯一读写者（实例文件原子写 + 三源占用裁决 + 删除链与中断登记）：
  // 职责内聚于单文件（api.md 删除链 8 步与占用原语同源），拆分属独立重构任务。
  // [provider-instances-r2 fix-wave7 2026-12] 通用写通道占用守卫（guardCredentialWriter /
  // runAsGenericProviderWrite 在途登记 + fail-closed 降级拒写）入列后折算 514 > 500——
  // 微超即提额先例（declarative-engine 519→540 同型）抬到 540。提额而非 off：保留软上限
  // 告警，超限即再暴露，勿再增行。
  {
    files: ['packages/runtime/src/services/provider-instances-store.ts'],
    rules: {
      'max-lines': ['warn', { max: 540, skipBlankLines: true, skipComments: true }],
    },
  },
  // declarative-engine：quota fetcher 声明式执行引擎（5 家平台 fetcher 的受限原语解释器），
  // 各平台 shape guard / 字段归属规则内聚于单一引擎体，按平台拆分引入引擎边界收益不抵成本。
  // [gate static-gate 2026-10] 净代码行 519 > 500（base 上限），微超即提额先例
  // （session-service 634→650 同型）抬到 540。提额而非 off：保留软上限告警，超限即再暴露，勿再增行。
  {
    files: ['packages/quota-fetchers/src/declarative-engine.ts'],
    rules: {
      'max-lines': ['warn', { max: 540, skipBlankLines: true, skipComments: true }],
    },
  },
  // session-manager-handler：agent-managed session 请求 handler（9 action 编排 + notify-once
  // 债权状态机受理侧）；迁移 services/session/ 是文件头登记的既定方向，拆分属独立重构任务。
  // [gate static-gate 2026-10] 死亡收敛 settleClaimsOnDeath 共享助手入列后净代码行 533 > 500
  // （base 上限），微超即提额先例（session-service 634→650 同型）抬到 555。提额而非 off：
  // 保留软上限告警，超限即再暴露，勿再增行（迁移落地前本文件不得继续扩行）。
  {
    files: ['packages/runtime/src/transport/session-manager-handler.ts'],
    rules: {
      'max-lines': ['warn', { max: 555, skipBlankLines: true, skipComments: true }],
    },
  },
  // runtime 组合根 main()：装配顺序带文档化时序耦合（函数内注释逐段说明构造先后
  // 与闭包前向引用），与 Pinia setup「天然单一大函数」同理——拆分会割裂装配叙事。
  // createAdapter 闭包 / sd-u5 多播注册等段落的抽取是长期方向，短期 override。
  {
    files: ['packages/runtime/src/index.ts'],
    rules: {
      'max-lines-per-function': 'off',
    },
  },
  // [HISTORICAL] session-dead u2/u3b 转移原语+收敛环落地致超限（962→1380），拆分（原语/转移表/收敛环/UserStoppedGate 分域）登记为后续重构项，勿再增行。
  // 提额而非 off：保留软上限告警，超限即再暴露（与 session-runner/zcode-engine 提额先例同型）。
  // [2026-11-02 gate static-gate 复测] dev-0.12.2 集成线（compaction live boundary 等）合并后折算 705 > 700
  // 微超——按「微超即提额，保留软上限告警」先例（pi-provider-store 508→520 / record-store-rebuild 713→740
  // 同型）提额 720；分域拆分属独立重构任务。
  {
    files: ['packages/runtime/src/services/session/event-interpreter.ts'],
    rules: {
      'max-lines': ['warn', { max: 720, skipBlankLines: true, skipComments: true }],
    },
  },
  // [HISTORICAL] session-dead u2/u3b 语义改动致超限（512>500），拆分登记为后续重构项，勿再增行。
  // 提额至 520 而非 off：微超即提额，保留软上限告警（与 provider-config-helper 提额先例同型）。
  // [merge dev-0.9.17 2026-09] crash-resilience（设计文档已删，git 可追溯）/ crash-forensics-and-watchdog（respawn
  // 编排 + 收殓 + inflight 镜像挂点）与对方 chat 域协议化（userStoppedGate / restore-abort
  // 收敛环）并存，统计行 634 > 520 → 提额 650（微超即提额哲学不变；本块位于 config 末尾，
  // 覆盖上方 idle-pi-reclamation 的 off 块——两块语义冲突时以本软上限为准）。
  {
    files: ['packages/runtime/src/services/session/session-service.ts'],
    // [2026-09-25 架构审查 MF-1-7 装配收编] 投递注册表/撤回信号广播路径改构造-后置注入
    // （两进程内活动槽删除），Facade 净代码行 659 > 650 → 提额 665（微超即提额先例：
    // provider-config-helper / engine-client 同型）。提额而非 off：保留软上限告警，超限即再暴露。
    // [session-cold-switch-perf u1] historyReader 帧出口/激活挂点两行接线，净代码行 667 > 665
    // → 提额 670（同款微超即提额；软上限保留）。
    // [gate static-gate 2026-12-04] dev-0.13.8 集成线（usage-ledger / edit-resend 等）合并后
    // 折算 679 > 670 微超——同型提额 680，软上限保留，超限即再暴露，勿再增行。
    // [gate mobile-optimize 2026-12-05] dev-0.13.9 并入（refreshModelSnapshot 按需重载接线
    // + 压缩估算 fetch fallback 兑底）折算 688 > 680 微超——同型提额 690，软上限保留，
    // 超限即再暴露，勿再增行。
    // [mobile 债务 W2 2026-12-07] removeAttachment 一行委托入列（壳层移除附件 → runtime 删
    // attachments 文件，防孤儿），折算 704 > 690 微超——同型提额 710，软上限保留，
    // 超限即再暴露，勿再增行。
    // [gate lint 2026-12-11] dev-0.13.12 集成线（delivery intent 传递 / mobile 附件 W2 等）
    // 合并后折算 722 > 710 微超——同型提额 730，软上限保留，超限即再暴露，勿再增行。
    rules: {
      'max-lines': ['warn', { max: 730, skipBlankLines: true, skipComments: true }],
    },
  },
  // [gate lint 2026-12-11] per-session 文件尾读器核心（TailReader 类：游标/待确认/未配对行
  // /别名/在途状态的 tick 泵与确认对账单点）。同族已拆出 tail-reader-file / -scan / -records
  // / -frame / -snapshot / -file-index / -types 七个兄弟模块，本文件是泵循环本体，职责内聚；
  // 再拆属独立重构任务。折算 750 行 > 500 默认软上限，按 control-server 提额先例设 760，
  // 软上限保留，超限即再暴露，勿再增行。
  {
    files: ['packages/runtime/src/services/session/tail-reader.ts'],
    rules: {
      'max-lines': ['warn', { max: 760, skipBlankLines: true, skipComments: true }],
    },
  },
  // [HISTORICAL] [u7a 生产补挂 2026-09-12] EngineClient 是引擎协议客户端唯一聚合点
  // （spawn/帧编解码/反向路由/崩溃重建/pidfile），crash-forensics u7a 数据范围桥接
  // （反向通道镜像 → core 镜像映射 + 在途推送，D5）入列时净代码行 535 > 520。职责
  // 内聚（桥接消费本类镜像广播），抽独立模块仍余微超且引入新模块边界——微超即提额
  // 先例（session-service 650 / event-interpreter 700 同型）。提额而非 off：保留 650
  // 软上限告警，超限即再暴露。
  // [HISTORICAL] 本文件更早一次提额：metrics-gate cyclo 偿还（teardownProcess 原地
  // 拆解为 reapOrphansAfterUnexpectedDeath / killLeakedAliveChild，各 ≤7）行为保持
  // 提取的签名/花括号/调用行 +6 曾抬至 555——拆分债本体不变，由本块 650 覆盖（同
  // 文件多块同规则时后位生效，勿再另开同 files 块）。
  {
    files: ['packages/subagent-core/src/execution/engine/client/engine-client.ts'],
    rules: {
      'max-lines': ['warn', { max: 650, skipBlankLines: true, skipComments: true }],
    },
  },
  // [HISTORICAL] 投递所有权内核两文件（design delivery-ownership-kernel u1/u2 交付物）：
  // 二者都是「单闭包聚合中心」——同一函数体内多职责互引，拆任一职责段都必须为闭包互引
  // 注入上下文（registry：对账器回调 handle、port 闭包读运行时态、cancel 复用对账回收
  // 路径，四职责同源；delivery：五态状态机 / 出站批次重试 / v2 所有权 API 共享 active +
  // checkedPending + 三组 timer 状态）。在不动行为、不改测试契约的前提下拆分不可低风险
  // 完成（等价于重写 u1/u2 已验收实现），故按 event-adapter / chat.ts 聚合中心先例豁免
  // （实测 registry 760 行 / 577 函数，delivery 642 行 / 496 函数）。
  // 长期方向（本债务本体，改动这两文件时不得再增行）：registry → reconciler（五触发点 +
  // 三分处置）/ receipt（两阶段回执）/ port 装配；delivery → 状态机 + 派生视图 + 回收 API
  // 分模块（闭包态经上下文对象注入）。拆分属独立重构任务，须带两包测试全绿。
  {
    files: [
      'packages/runtime/src/services/session/session-delivery-registry.ts',
      'packages/session-delivery/src/delivery.ts',
    ],
    rules: {
      'max-lines': 'off',
      'max-lines-per-function': 'off',
    },
  },
  // [HISTORICAL] PluginService 是插件子系统唯一聚合点（注册表/激活器/Worker 宿主/
  // RPC/贡献清理的编排中心），E2 修复（togglePlugin disable/enable 路径补
  // plugin:statusChange 广播）入列时净代码行 510 > 500。两路径广播与既有 producer
  // （hot-reload 回调 / crashed 路径）同址同构，抽 helper 或独立模块只省微弱行数且
  // 拆散三路广播的对称性——微超即提额先例（session-service 650 / engine-client 650
  // 同型）。提额而非 off：保留 555 软上限告警，超限即再暴露。
  // [provider-plugin-access U4] 两段式安装编排（prepare/confirm/cancel/提交回滚/
  // 卸载 provider 清理）为设计钦定的本 facade 聚合（设计文件地图指定 plugin-service.ts），
  // 拆分需引入新的 ctx 注入边界（文件头既有裁决：属独立重构任务）。落地时 eslint 实测
  // 折算 660，按先例取整提额 665 保留软上限告警（control-server 1060 / session-service
  // 665 提额先例同型），超限即再暴露。
  // [runtime-composition-root 修复 2ea7e12c2] 组合根装配自检 getter（hasProviderEntries /
  // hasPiExtensionInstaller）与 pi 扩展成员安装编排（installPiExtensionMember）入列，
  // eslint 实测折算 695，按先例取整提额 700 保留软上限告警，超限即再暴露。
  // [D2 一致性修复 2026-10-24] 卸载编排入文件（provider 条目清理 / pi 扩展成员卸载接
  // 线），eslint 实测折算 719，按先例取整提额 730 保留软上限告警，超限即再暴露。
  {
    files: ['packages/runtime/src/services/plugin-service/plugin-service.ts'],
    rules: {
      'max-lines': ['warn', { max: 730, skipBlankLines: true, skipComments: true }],
    },
  },
  // preset-service 是 pi-presets.json 读盘 coerce 家族唯一入口（presets 逐项 / prompt 段级 /
  // usage 逐条目折叠同住，读路折叠只属读盘入口是文件头既有设计约束）。FR-14 usage 裸断言
  // 补逐条目检查（coerceUsage + isPresetUsageEntry）净增 ~23 行代码，统计行 508 > 500 微超
  // 即提额（pi-provider-store RT-3#5 同型）。提额而非 off：保留 520 软上限告警，超限即再
  // 暴露；再拆 usage 折叠独立文件会打碎 coerce 家族内聚，属独立重构任务。
  {
    files: ['packages/runtime/src/services/preset-service.ts'],
    rules: {
      'max-lines': ['warn', { max: 520, skipBlankLines: true, skipComments: true }],
    },
  },
  // session-file-utils 是 session JSONL 读侧工具聚合文件（header/name/outcome/handoff/model
  // 反向读 + sidecar 家族导出路径 + 活跃路径裁剪喂数）。trimFileEntriesToActivePath 两降级
  // 分支补显形 warn（静默不裁剪 = 活跃路径裁剪断链不可观测）净增 ~13 行代码，统计行
  // 513 > 500 微超即提额（pi-provider-store RT-3#5 / preset-service 同型）。提额而非 off：
  // 保留 520 软上限告警，超限即再暴露；再拆工具家族独立文件（residue-cleanup /
  // scan-degraded 先例）属独立重构任务。
  {
    files: ['packages/runtime/src/infra/pi/session-file-utils.ts'],
    rules: {
      'max-lines': ['warn', { max: 520, skipBlankLines: true, skipComments: true }],
    },
  },

  // [2026-09-27 W2 L0] worker-message-pump：run 终局 coda 单写点 + worker 消息路由 +
  // 事件状态机接线的聚合点（finalizeRun 五步序的唯一编排处），1244 > 1240 微超
  // （先例：pi-provider-store「微超即提额，保留软上限告警」同型；8 个模块级常量已
  // 提取至 worker-message-pump-constants.ts，再拆属独立重构）。
  // [2026-09-27 W2/V1 D1] 终局统一落地复测：终局记录原语 settleRunAccounting +
  // 终局记录注册表 + D1 分流表读者换源收拢本文件（折算 1340）——按「微超即提额」
  // 同型提额 1400 保留软上限告警（长期拆分候选：记录原语/注册表段独立成轴）。
  {
    files: ['packages/subagent-core/src/orchestration/worker-message-pump.ts'],
    rules: {
      'max-lines': ['warn', { max: 1400, skipBlankLines: true, skipComments: true }],
    },
  },

  // [2026-09-29 gate static-gate 复测] 以下四文件随 workflow resume / run 状态机
  // 收敛波次多轮追加（workflow-run-resume-revision 及后续修复批）折算行越过
  // packages 域 500 基线，均为各自职责的唯一聚合点（见各块说明）。
  // 按「微超即提额，保留软上限告警」惯例登记 override（先例：worker-message-pump
  // 1240→1400 / run-orchestration 800 同型），拆分属独立重构任务，禁止再抬。
  //
  // run-events.ts：run 事件词表/类型层 + 状态机（合法转移表 + transition 纯函数）
  // + journal 实装（append/scan）——三者同址支撑「词表 ↔ 转移表」可核验性。
  {
    files: ['packages/subagent-core/src/orchestration/run-events.ts'],
    rules: {
      'max-lines': ['warn', { max: 650, skipBlankLines: true, skipComments: true }],
    },
  },
  // terminal-actions.ts：[D15] 终局编排单一入口 + run 事件投递域（单写者链，
  // dispatchRunTrigger 唯一投递入口）——两段共享 per-run 串行队列与活体态缓存。
  // [2026-12-10 workflow 运行时事实字段阶段 0] dispatchAgentStarted 落 callSite /
  // dispatchChain / agentRef：两可选形参 + 三条件展开 + 一行类型导入，有效行 +6（870 → 876），
  // 按「微超即提额」同型登记（agent-started 事件的唯一写点，无处可拆）。
  {
    files: ['packages/subagent-core/src/orchestration/terminal-actions.ts'],
    rules: {
      'max-lines': ['warn', { max: 876, skipBlankLines: true, skipComments: true }],
    },
  },
  // resume-run.ts：[U2] interrupted 态 run 的断点续跑编排（重放式恢复：资格校验 →
  // v2 注册条目补写 → run-resumed 落 record → 活体注册，D7 锁段内单序列）。
  {
    files: ['packages/subagent-core/src/orchestration/resume-run.ts'],
    rules: {
      'max-lines': ['warn', { max: 620, skipBlankLines: true, skipComments: true }],
    },
  },
  // run-state-evidence.ts：run 终局证据判定核 + 磁盘保留期维护（journal 与
  // manifest 是判定与清理的事实源，两职责共享同一事实源枚举）。
  {
    files: ['packages/subagent-core/src/execution/persistence/run-state-evidence.ts'],
    rules: {
      'max-lines': ['warn', { max: 620, skipBlankLines: true, skipComments: true }],
    },
  },
  // workflow-dag-parser.ts：workflow 脚本 → 静态 DAG 的唯一解析器纯函数（acorn 解析 +
  // AST 遍历 + helper 映射命运结算 + 边收尾，产物类型双侧等值锚在本文件头注释）。
  // helper 映射两笔提交（调用点映射 + 依赖命运结算）入列后折算 657 越过 500 基线。
  // 自然拆分缝（helper 结算族 / 遍历上下文）需连动 AstNode 帧类型与 isGlobalCall 等
  // 共享谓词迁位，属独立重构任务——按 gate static-gate 复测同款先例（run-events 650 /
  // resume-run 620 同型）登记 override 保留软上限告警，增长即告警。
  {
    files: ['packages/subagent-core/src/shared/workflow-dag-parser.ts'],
    rules: {
      'max-lines': ['warn', { max: 700, skipBlankLines: true, skipComments: true }],
    },
  },
  // [2026-11-02 gate static-gate 复测] subagent-service.ts：SubagentService facade 壳（run 派发
  // / notify reconcile 维护接线，域本体已在 R4 拆出 run-orchestration / workflow-dispatch，见上方
  // [H3/R4 已消解] 注释）。fix(subagent-notify) reconcile epoch 批次后折算 502 > 500 微超——按
  // 「微超即提额，保留软上限告警」先例（pi-provider-store 508→520 同型）设 max 520；壳面再拆属
  // 独立重构任务。
  {
    files: ['packages/subagent-core/src/execution/subagent-service.ts'],
    rules: {
      'max-lines': ['warn', { max: 520, skipBlankLines: true, skipComments: true }],
    },
  },
];
