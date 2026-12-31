# taiji AGENTS.md

Electron + Vue 3 + Node.js Runtime 的 AI Agent 桌面工作台。架构分层：

- **Electron 主进程** (`apps/electron/main/`)：窗口管理、runtime 子进程生命周期、快捷键
- **Preload** (`apps/electron/preload/`)：安全桥接，暴露 `electronAPI`
- **渲染进程** (`packages/renderer/src/`)：Vue 3 + TS + Pinia + Tailwind v3 + @taiji/ui（太极纯灰设计系统）
- **Runtime** (`packages/runtime/src/`)：Node.js WebSocket 服务（transport/services/infra 三层），子进程 RPC 与 pi 通信
- **共享类型** (`packages/shared/src/`)

## 文档索引

**重要文档资产（2026-09-13 收尾）**：根目录只留 `AGENTS.md` + 2 个 README；一级资产全大写命名收在 `docs/` 下。下表前 9 行是资产登记（读取阶段 + 更新触发）——closeout 文档同步纪律见 dev-flow `flow/acceptance.md` 收尾节；本表即资产清单 SSOT。

| 文档 | 主题 | 谁在什么阶段读 | 什么触发时同 commit 更新 |
|------|------|---------------|------------------------|
| [docs/PRODUCT.md](docs/PRODUCT.md) | 产品愿景/用户画像 | tech-design 设计期（产品边界核对） | 产品定位/用户画像/核心场景变化 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构总览 | tech-design reviewer（项目约定提取） | 进程拓扑/分层/数据流/核心约束变化 |
| [docs/CONTEXT.md](docs/CONTEXT.md) | 领域术语表 | tech-design / design-code-sync（术语对齐） | 新术语/语义漂移/词条消亡 |
| [docs/domain-model.md](docs/domain-model.md) | 领域模型登记（聚合/不变量/状态机；当前登记域：画布） | tech-design 设计期 + CR（领域规则归属核对） | 聚合/不变量/状态机变化 |
| [docs/DESIGN.md](docs/DESIGN.md) | 视觉设计权威 | impeccable / AI 视觉上下文；改 UI 前必读 | 视觉范式/token 结构/窗口布局变化 |
| [docs/STANDARDS.md](docs/STANDARDS.md) | 编码规范 | dev-flow 编码期 + CR | 编码规范变化 |
| [docs/TEST-STRATEGY.md](docs/TEST-STRATEGY.md) | 测试策略 | dev-flow 验收计划 + 写测试前 | 回归基线/测试分层/已知坑变化 |
| [docs/FEATURE-PRIORITIES.md](docs/FEATURE-PRIORITIES.md) | 功能分级 P0-P3 | tech-design 风险打分 + dev-flow 收尾 | 功能增删/挂掉后果变化 [MANDATORY] |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | 问题排查 | 排障时 | 新排障规则/日志路径/常见问题 |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | 前端性能裁决 SSOT 导航（硬规则/防线/范式/度量纪律；数字与实验引用 docs/perf/ 全族） | 写渲染链/动画/高频状态代码前 + 性能审查与优化评估时 | 新增性能裁决、退役动效、防线脚本增删判据 |
| [docs/todo/](docs/todo/) | 未解决缺陷与待裁决项登记（一文件一主题，状态行承载） | 收尾盘点 / 裁决时 | 新增登记或状态变化同 commit 更新 |
| [docs/CODE-DUPLICATION-BASELINE.md](docs/CODE-DUPLICATION-BASELINE.md) | 代码重复度口径 SSOT + 健康基线（jscpd 生产口径 / 一键重跑 `scripts/measure-code-duplication.mjs`） | 重复度审计执行前（保证度量可比） | jscpd 版本 / 口径参数 / 扫描范围任一变更 |
| [.agents/skills/verify-taiji/SKILL.md](.agents/skills/verify-taiji/SKILL.md) | AI 真机验收技能（能力原语 / scenario 剧本 / runner；`capabilities/P0-P1-COVERAGE.md` 覆盖矩阵 = 验收项↔剧本对账入口） | dev-flow-wf T3 验收计划期（查矩阵标 verifyAsset）+ D3 验收期（verify/inspect 节点消费）+ D4 收尾（同步检查） | 交付触达覆盖矩阵登记的功能面（dev-flow-wf D4 第 5 步承接；技能实体经 `.agents` symlink 共享不入 git，本行登记其入口与触发） |

### 主题索引

| 主题 | 文档 |
|------|------|
| **功能与用例分级（P0-P3 SSOT）** | [docs/FEATURE-PRIORITIES.md](docs/FEATURE-PRIORITIES.md)——tech-design 风险打分锚定源 / 测试回归排序依据 / dev-flow 收尾同步登记目标；功能挂掉后果变化须同 commit 更新 |
| **架构约束登记表（SSOT）** | [docs/constraints.json](docs/constraints.json)（唯一登记处，机器权威，本身即人读）——全部架构级约束的 id/scope/权威源/执行方式登记处；新增约束先登记再写代码，改 json 后跑 `node scripts/validate-constraints.mjs` 结构校验；CR 动态加载：`node scripts/select-constraints.mjs --base main` |
| UI 设计演变史 / 视觉能力 spec | [docs/design-evolution.md](docs/design-evolution.md)（Warm&Soft → v3 → v6 → 太极纯灰）· [docs/architecture/v3-specs/](docs/architecture/v3-specs/)（v6 无对应物的能力设计 SSOT）· [docs/architecture/pi-launch-presets.md](docs/architecture/pi-launch-presets.md) |
| Renderer 终态包拓扑（现行 SSOT） | [architecture/renderer-package-topology.md](docs/architecture/renderer-package-topology.md)（现行 SSOT：§1 包拓扑 / §2 core 分层；原 renderer-rebuild-architecture.md 已改名，历史文档 renderer-target-architecture / v6-architecture-refactor 已删除，git 可追溯） |
| pi 边界可靠性（语义吸收层四支柱） | [docs/architecture/pi-boundary-reliability.md](docs/architecture/pi-boundary-reliability.md)（能力注册表 / 生效回执 / 确认式送达 / 漂移检查；决策记录 [ADR-0064](docs/adr/decisions.md)，约束登记 C-pi-12 / C-pi-13 / C-ext-19 / C-proc-08） |
| session 导入源（多 coding-agent → pi session 统一转换） | [docs/architecture/session-import-sources.md](docs/architecture/session-import-sources.md)（SessionImportSource SPI 契约 / 新增导入源步骤清单 / 不变量全集 / zcode 源格式速查含消息语义层（可见性判据，§6.1））——扩展新 coding-agent 导入前必读 |
| 功能开发地图（启动新 Phase 前更新） | [docs/architecture/feature-map.md](docs/architecture/feature-map.md)（滚动快照，只留最新一份；原 docs/feature-map/ 已并入 architecture，2026-09-13） |
| 未解决缺陷与待裁决项登记（SSOT） | [docs/todo/](docs/todo/)（每文件一条，状态行承载——未解决缺陷、待裁决取舍；一文件一主题，裁决关闭后状态行落定案） |
| 测试细则 | [docs/testing/](docs/testing/)（00 总览入口；testid 清单/调用链/已知坑；[test-duration-optimization.md](docs/testing/test-duration-optimization.md) = 测试耗时优化实操手册，动测试耗时前必读）；渲染采样管道资产 [docs/testing/render-sampling.md](docs/testing/render-sampling.md) + `scripts/render-sampling/`（真机采样前必读，复用管道禁现场重写） |
| Release Notes 写作规范 | 全局规范 SSOT `~/.agents/guide/release-notes.md`（三节结构 / 30 字模糊化 / 双语强制；merge 阶段 5 撰写 notes 前必读）+ 项目特化 [docs/release-notes.md](docs/release-notes.md)（展示位 / release.sh 草稿行为） |
| taiji 插件体系（架构 SSOT / 扩展点盘点） | [docs/plugins/architecture.md](docs/plugins/architecture.md)（四层模型 / 贡献点契约 / 生命周期 / 数据流 / 与 pi extension 分工 / 已知缺口）· [extension-points.md](docs/plugins/extension-points.md)（renderer / runtime / pi extension 三层逐点清单 + 缺口 G1-G21）。**读前先看 [docs/plugins/README.md](docs/plugins/README.md) 的「taiji Plugin vs pi extension」判别表**——两层机制语义不通用，混用是最常见误设计来源 |
| Pi Extension 开发 | [docs/extensions/development-guide.md](docs/extensions/development-guide.md)（指南）· [extension-conventions.md](docs/extensions/extension-conventions.md)（强约束）· [logging-conventions.md](docs/extensions/logging-conventions.md)（日志现行 SSOT）· [glossary.md](docs/extensions/glossary.md) · [local-dev-guide.md](docs/extensions/local-dev-guide.md) |
| Subagent 体系架构（包拓扑 / 协议范围 / 机制落点） | [docs/extensions/subagents/architecture.md](docs/extensions/subagents/architecture.md)（现状 SSOT 导航页：5 类包拓扑 · engine-protocol v1 · 关键机制落点表 · 主题文档指针） |
| Subagent 引擎开发指南（引擎作者契约范围 + 评估 checklist） | [docs/extensions/subagents/engine-development-guide.md](docs/extensions/subagents/engine-development-guide.md)（对接/改造引擎的义务清单：协议方法语义 · capabilities 声明契约 · 错误码登记 · 生命周期/接管点 · env/数据目录 · 可靠性模式库；tech-design 评估期 + dev-flow 实施期 + CR 读；**更新触发**：engine-protocol 版本 / capability 枚举 / 错误码词表 / 生命周期语义 / SessionView 契约任一变更须同 commit 更新——2026-09-18 填充并经三份对抗式审查修复） |

**外部依赖 pi**：上游 [earendil-works/pi](https://github.com/earendil-works/pi)（npm `@earendil-works/pi-coding-agent`，版本以根 package.json 声明为准；pi 二进制由 `scripts/prepare-pi-resources.sh` 从该上游 GitHub releases 下载，非 fork）。**[MANDATORY] 不修改 pi 源码、不提 PR、不 fork**——pi 没有的能力由 taiji 自实现。**pi 语义断言的权威源 = node_modules 实装版**（断言前 `npm ls @earendil-works/pi-coding-agent` 核对版本，以 dist 编译 JS 为准）；clone 本机 `<pi-clone>/main/packages/`（coding-agent/src 核心逻辑、ai/src/providers provider 层）仅作可读 TS 参照，引用前须核对 clone 版本与实装一致（clone 领先/落后实装均属常态——曾因按 0.80.3 clone 断言 0.84.1 行为连产 4 条漂移 bug，审计 C #6）。不靠网络搜索。pi 版本 bump 受 C-proc-08 版本门禁机器拦截（`node scripts/check-pi-semantics.mjs`：四包版本一致 + verifiedWith 比对 + 探针族重验；升级 PR 必查 pi-ai exports 的 `./compat` 与 changelog ModelManager 迁移——登记细节以 constraints.json 为准）。构建期派生锚点（build.yml env / prepare 脚本默认值 / 共享常量 `packages/shared/src/pi-distribution.ts` 的 PI_VERSION / 快照 / extensions peerDeps / KNOWN_PI_API_TYPES / pi-tui）由 `node scripts/check-pi-sync.mjs` 检查跟随（约束登记 C-build-07，pre-commit 按路径触发 + CI invariants）——升级 pi 后必须执行 `pnpm gen:builtin-providers` 重生成快照并随升级 PR 提交，锚点漏同步会被检查拦截。

**Pi Extension 源码（本项目维护）**：`extensions/` 下 11 个 `@zhushanwen/pi-*` 包——扩展 10 个（8 个通用 + 2 个 taiji）按职责分两组（约定见 [extension-conventions.md](docs/extensions/extension-conventions.md)「目录分组」）+ 1 个 `extensions/shared/` 共享库（ext-kit——共享库合集：`./guards`（guardStaleCtx / oncePerProcess / isRecord / toErrorMessage 等）/ `./logger`（双通道日志）/ `./file-lock`（mkdir 锁原语）`/core` / `./llm`（resolveModel / callLLM / ui-locale / ui-dictionary）/ `./config`（getConfigPath / loadConfig / saveConfig / migrateLegacyConfig / extension-features 读侧）；exec-skills 技能获取（目录扫描发现 + pi 注册表执行门禁，ADR-0096）已收编为 `extensions/universal/goal/src/plan/exec-skills/`；session-path 活跃路径裁剪已并入 `@zhushanwen/extension-protocol/session-path`），统一在本仓开发发布（旧仓 taiji-pi-extensions-workspace 已废弃，以本仓为准）。**羊毛 provider 包不在本仓**：wool-shared 共享库 + 三家族扩展 4 包已迁独立仓 `zhushanwen321/tai-ji-plugin`（本地 `<workspace 根>/../tai-ji-plugin-workspace` bare 模式开发），npm 发版与 wool-manifest.json 资产清单从该仓发布（热更新不绑 taiji 版本，ADR-0165 迁移补充）。分组（package.json `taiji.role` 字段必须与所在分组一致，`scripts/check-extension-dependencies.mjs` 校验）：

- **`extensions/taiji/`**（role=taiji，taiji 集成包——契约两端在 taiji 体系内，离开 taiji 无功能，必在 mandatory 清单）：host-bridge（internals + system-prompt + trace + artifact 工具门面四合一：内部 host 命令（system prompt 现取 / 会话树回退撤回信令 / __taiji_cross_session_send__）+ clientUuid↔userEntryId 映射 + 系统提示注入 + taiji:system-prompt 留痕（trace 子开关）+ artifact 工具面 deferred exposure：artifact_register / artifact_present / artifact_comments_list / artifact_comment_respond，经 ARTIFACT_MARKER select 通道与 runtime ArtifactFeatureMessageHandler 往返（artifact 子开关）；嵌套 {action,params} 契约 SSOT 在 @zhushanwen/extension-protocol 的 extensions/artifact）/ canvas（问题解决画布——tech-design-wf 之前的方向规划层：agent 经 6 个 deferred 工具生长人机共编论证图，用户在 overlay 画布裁决回推、must-fix 审查循环收敛、收敛后需求卡派发；嵌套 {action,params} 契约 SSOT 在 @zhushanwen/extension-protocol 的 extensions/canvas，领域模型登记 docs/domain-model.md）
- **`extensions/universal/`**（role=universal，独立通用包——功能自足，独立 pi 用户可单独安装）：base-tools（`@zhushanwen/pi-base-tools`：W7 合并包 = base-tool-enhance + structured-output：同名 override 内置 bash 工具（前台委托 pi 官方工厂保持等价 + 增量 background 后台模式 + 工具报错审计，承接已废弃 unified-hooks 的能力）+ `structured_output` 工具（workflow 门禁变体随 `PI_WORKFLOW_SCHEMA` 恒开 + daily 自报形态 Ajv 校验）；子开关 bashEnhance / structuredOutputDaily；设计决策记录在包内源码注释与 README） / goal（`@zhushanwen/pi-goal`：W3 合并包 = goal + plan + todo + scheduler + exec-skills，子开关 plan / todo / scheduler） / notify（`@zhushanwen/pi-notify`：pending 通知汇聚 + collect_results 批量收取后台任务结果 + delivery-port 投递端口（custom 通知唯一执行者：投递日志 / details-id 送达凭据 / session_start 差集重放；notify session_start 装配，消费方经 `@zhushanwen/pi-notify/delivery-port` 进程级槽获取））  / permission（`@zhushanwen/pi-permission`：W7 合并包 = permission + ask-user：四档权限模式 + 三层判定管道（`tool_call` hook + `/permission` 命令）+ `ask_user` 人机澄清工具（FormQuestion/FormAnswers 统一表单协议）；子开关 askUser；no-ask 策略字段所有权归 goal）/ provider（`@zhushanwen/pi-provider`：W6 合并包 = provider-aggregation + provider-live-sync + network-proxy + retry-rules：模型聚合路由（虚拟模型注册 + 额度守望 `/quota-wait` + `quota_wait_arm`）+ 模型快照实时同步（session_start 零网络刷新 + provider 实例注册桥 + `__taiji_refresh_models__`，恒开）+ LLM 网络代理（undici 分发器 + 请求计数）+ 可重试错误规则（message_end 改写，语义 SSOT = packages/shared/src/retry-rules.ts）；子开关 routes / quotaWatch / networkProxy / retryRules；[HISTORICAL] 目录投喂（taiji 目录缓存 → pi 注册表注入）已删除：pi 自身 `withRemoteCatalog` 已合并 pi.dev 目录；注册表注入白名单约束 C-ext-32）/ session（`@zhushanwen/pi-session`：W5 合并包 = session-reader（session_read 11 action：pi JSONL + zcode sqlite 只读经 `@zhushanwen/session-core/port` 跨 harness 端口，zcode 不支持 find/workflow 显式报 unsupported_capability）+ session-manager（9 个宿主编排工具经 select+SESSION_MANAGER_MARKER 对接 runtime SessionManagerHandler；非 taiji GUI 宿主报不可用）+ rename-session（rename_session / /auto-rename / 自动标题）；子开关 manage / rename / autoTitle，session_read 恒开） / smart-context（agent 自决上下文压缩：compact_context 工具 + 双模式摘要接管 + 分档提醒） / subagent-workflow。羊毛 provider 三家族（pi-wool-qoder/trae/workbuddy：已登录 AI IDE 内置模型额度经 pi provider 扩展机制接入——streamSimple 私有协议翻译 + refreshModels 模型目录 + oauth 凭据钩子，宿主编排 = packages/runtime wool-manager + 设置页 WoolWizard 向导，决策登记 ADR-0164）已迁独立仓 tai-ji-plugin（见上）

新增/删包时更新此列举与所在分组。校验：`pnpm extensions:typecheck` / `extensions:lint` / `extensions:test`。

- **[MANDATORY] extension 改动优先在本地 pi CLI 实测**（不是 taiji 桌面）：`pi -ne --mode rpc --session-dir <dir> --model <本机可用模型> --approve --extension <绝对路径>` + stdin JSONL 发 prompt；`TAIJI_AGENT_DEBUG=1` 看 `~/.pi/agent/logs/` 扩展日志。taiji 的 builtin 打包/数据隔离/runtime 中转层会掩盖版本差异。**`-ne` 必带 [HISTORICAL]**（2026-09-13 实测事故：settings 清单 `npm:` 版与 `--extension` 本地版同进程双载——jiti 模块独立但 `Symbol.for` 单例槽跨实例共享，版本错配交叉读写炸 `Cannot read properties of undefined (reading 'set')`，且报错路径指向 npm 版误导排查方向；`-ne` 跳过 settings 清单 + 绝对路径避免 cwd 依赖）
- **structured-output 方案 A [HISTORICAL]**：workflow 模式 `PI_WORKFLOW_SCHEMA` 注入的权威 schema 是唯一校验权威，LLM 自报 schema 不参与校验（曾因校验自报 schema 致修复静默丢失）。终态补强（structured-output-redesign D1/D3/D4）：workflow 模式已重设计为单参数合成工具——parameters 即权威 schema（根级 `additionalProperties:false` 结构性拒绝 schema 字段，模型结构上不可自报）+ 同签名 3 次门禁硬终止
- 本地开发调试（live edit ↔ npm 版切换）：`.agents/skills/dev-link/`
- **Review 工作流**：`pr-cr-fix` skill 是 PR 完整生命周期入口（开 PR → 机器门禁兜底 + changeset 复核 → simplify → 终局 gate → push；默认零 LLM 审查维度——分支增量审查由 dev-merge 承接，非 dev 线回退集 6 agent、`reviewers` 参数为人工逃生舱；review agent 定义在 `dev-merge/agents/`（2026-09 自 pr-cr-fix 迁入，重语义审查资产所有权归 dev-merge），不全局暴露）

## 常用命令

```bash
pnpm run dev          # 开发模式 (Electron + Vite HMR)
pnpm run build        # 生产构建 (electron-builder)
pnpm run lint         # ESLint 检查
pnpm install          # workspace 单步安装（根 + packages/* + apps/*，ELECTRON_SKIP_BINARY_DOWNLOAD=1）
pnpm extensions:typecheck && pnpm extensions:lint && pnpm extensions:test   # extensions/ 三连
bash scripts/validate-runtime-bundle.sh    # runtime bundle 深度验证
```

## 前端调试（Playwright 连 dev app）

`pnpm dev` 走 `apps/electron/scripts/dev-instance.mjs` 装配器（C-dev-01）：按 worktree 名 hash 稳定派生端口（Vite/CDP/runtime 段）与数据目录 `~/.taiji-dev/instances/<worktree>/`（`main.ts` dev 分支受控采信该实例目录，解析纯函数 = `apps/electron/main/utils/dev-data-dir.ts`；首启从只读模板 `~/.taiji-dev.template/` 白名单种子）。同 worktree 同时只能跑一个实例（Vite strictPort；装配器启动前预检派生 vite 端口，被外来进程占用即 fail-fast 并报占用 PID 与恢复动作，不再静默加载占用者的页面）。runtime 改动不热重载（tsx 非 watch），改 runtime 源码必须重启 `pnpm dev`；renderer 走 vite HMR。**staged 引擎副本 dev 恒重建 [F7]**：dev 的 subagent 引擎加载 gitignored 产物 `apps/electron/resources/engines/<id>/index.js`（extensions 走源码但引擎没有 dev/build 分流），`pnpm dev` 启动链已前置 `bundle-extensions.mjs` 重建，改 subagent CLI 源码后重启 dev 即生效；绕过 dev 链直接起 Electron 时须手动 `node scripts/bundle-extensions.mjs`。

**AI agent 真机验收一律走 verify-taiji 技能（唯一入口：`.agents/skills/verify-taiji/SKILL.md`）**——后台启动（`TAIJI_DEV_BACKGROUND=1` 不抢焦点）、doctor 五项体检与 CDP 实例核对（防连错实例看旧代码）、faux LLM 装配（凭证无关零 token 驱动对话）与 mock pi 文件级置换、`--fresh`/`--data-dir` 隔离用法、同 worktree 多验收窗共用实例编排、证据三件套与按 PID 清理收尾；按功能的验收剧本在 `features/`（新建任务 / 多会话管理 / 对话流式 / provider 设置 / 提问表单）。

## 关键规则（违反必出 bug）

**禁止等待稳定（2026-12-16 用户裁决）**：不允许任何「等待环境/实体/依赖稳定后再执行」的机制——监视 mtime/状态稳定窗、等外部写入停、延迟触发门禁这类形态全部禁止。有什么 gate 和测试，直接跑：红了由事实（失败输出）驱动修复与重试，不由时间窗驱动等待。

**时间平抑类逻辑红线（2026-09-26 用户裁决）**：防抖、稳定窗、抑制窗、定时兜底、延迟重试这类「用时间换一致」的代码，**默认视为通道设计缺陷的症状而非解法**——出现前必须先回答「为什么不能靠事件顺序或单一事实源自然解决」，答不出不得合入；已存在的每处须登记它补偿的根因与退役条件（根因修复后即删）。判别法：删掉该时间逻辑，若数据仍然最终一致（只是瞬态显示抖动），说明事实源/通道该修；若数据会错，说明事件顺序契约本身未定义，先定义契约。

**时间阈值判死/等待机制禁令（2026-11-04 用户裁决，[ADR-0190](docs/adr/decisions.md)，最高优先级）**：**禁止一切「等待 N 时间就做判死/终止/放弃决策」的机制**——静默判死、无响应探测判死、墙钟超时终止任务、超时判取消/判失败、退避自动恢复、stale 夺锁、熔断杀进程、idle 自杀、看门狗轮询、启动健康检查超时放弃等形态全部禁止，**不允许以任何理由回潮**（兜底、防御、过度设计审收敛、量级校准都不构成理由）。已全仓退役（约 50 条判死/终止 + 全部本地等待类 + 全部产品侧周期轮询，git 历史可追溯）。**保留白名单（唯一例外，出名单即违规）**：① 远程网络调用（http/https/ws）超时；② 前台命令 idle 转后台（静默只切换等待方式不杀命令）与用户/LLM 显式指定的 timeout 注入；③ 残留文件/日志按龄清理；④ 用户显式创建的产品定时任务（scheduler）；⑤ CI/发布脚本的**网络**等待与 e2e 测试断言语义超时（测试基建非运行时机制）；⑥ 远程互连会话保活（2026-12-02 用户裁决，desktop-remote-connect M1）：远程会话断线的退避重连（1s 起步倍增 8s 封顶）与会话心跳判死（连续 2 次无 pong terminate）——会话保活与操作重试不同族，仅作用于远程互连会话，退出收终归人不变；⑦ 测试基建进程收割（2026-12-11 用户裁决，随 mock 求值环防护批次登记）：pi-fixture 等 fixture teardown 的 SIGTERM→SIGKILL 升级窗——仅作用于测试自身 spawn 的账本内进程，新增收割路径一律事件驱动，退出收终归人不变；⑧ LLM 流式输出速率判卡（2026-12-27 用户裁决，output-stall-guard，事故 01a2b660）：runtime 对 LLM 流式 delta 做 60s 桶字符速率计量，<30 字符/s 连续 3 桶判卡后主动 abort 当前轮（新 AbortSource 'stall'）并注入分片输出引导——判据是确定性速率测量事实而非墙钟猜测（时间只做分桶防抖，无任何「等 N 分钟就杀」分支）；动作策略（2026-12-28 用户裁决：次数无限、无需人工介入）：每次判卡均中断并注入分片输出引导自动继续任务，不设次数上限；唯一例外 = 用户手动停止标记（userStopped）在场时不注入；检测面 scope = delta 在推进的爬行形态，零 delta 静默停滞不在检测范围仍归人。退役条件：端点 output_budget 收敛（快照 + 远程补丁双通道）稳定覆盖后，若慢渠道判卡不再复现可退役。挂死与真死的收终归人：用户手动停止/强制退出/重启；⑨ 移动端升级触发改位后的断线退避重连（2026-12-29 用户裁决，unified-update-domain）：移动端发起升级（install 受理改位在场）后 WS 断线的退避重连循环（1s 起步倍增 8s 封顶、任意断连形态都进循环）——仅升级触发会话态生效（改位不在场断线不进循环），循环无超时上限，唯一退出 = 改位清位或 connected 到达，退出收终归人不变；与⑥远程互连会话保活同族（升级重启窗口的长连接闪断恢复，非失败操作重跑），退役条件 = 升级链不再需要客户端自动恢复。新增任何时间决策代码前先对照本白名单，白名单外一律用事件驱动或人工路径替代。

**事实驱动原则体系（[ADR-0122](docs/adr/decisions.md)，2026-10-05 用户裁决）**：总原则 = 事实驱动，不做补偿性猜测——状态判定锚定确定性事实（回执/断连信号/同步查询/磁盘记录），不建时间推测、补偿掩盖、乐观呈现类机制。分则：① 本机故障模型 = 进程生死二态（消息不丢，没收到 = 对端死了，有 OS 断连信号）；② 活状态走订阅推送，存储只做恢复源，禁止监视存储模拟实时（tail/watch/轮询表）；③ 推管即时拉管正确（推送丢失靠水位补读收敛，事实源读取不可绕过）；④ 单一事实源，消费方只持水位；⑤ 状态判定来源严格递减：同步查询 > 确定性事件 > （禁止）时间推测；⑥ 竞态用顺序契约与事实查询消解，不用宽限窗；⑦ 知识与决策同地，内核不建自动重试/自动恢复；⑧ 失败显式上报（人看通知、agent 收失败回执），首败即停；⑨ UI 跟随事实（成功才呈现、未知显式标注、无乐观回显）；⑩ 机制服务可达场景，信任边界内不设防。删除判据：删后数据仍最终一致 = 补偿补丁删之；不一致 = 契约未定义，先定义契约。原则面前无存量豁免。保留白名单：产品功能定时、显式配置超时、恢复读文件、锁语义、事件驱动对账、构建脚本。存量清查已完结；例外保留清单已被 [ADR-0190](docs/adr/decisions.md) 大幅收窄（PingProbe 探测判死、停滞自动处置链、abort 升级窗、文件锁 stale 夺取、各类任务级墙钟全部退役），现行白名单以 ADR-0190 为准。

**runtime ↔ 前端编码核心**：

1. **emit 只传单个 payload 对象**：`emit('event', { arg1, arg2 })`，禁止多参数
2. **Event bus listener 防重复注册**：组件可能多实例（split mode），listener 用模块级 refCount 保护
3. **错误必须重置 isGenerating + streamingMessage**：错误作为 assistant 消息插入聊天流，不用顶部 banner
4. **外部系统对接先验证再编码**：对接 pi RPC 等先写独立验证脚本确认字段格式，用完归档移除
5. **pi 适配层不信任外部格式**：pi 词汇（pi 系 import / 事件名字面量 / 拒绝文案 / pi 方法名 / 协议类型）只允许出现在合法持有点清单内（`infra/pi/**` + `session-delivery-registry.ts` + `pi-rpc/**` + `pi-subagent-cli/**`，清单 SSOT 与机器检查 = [ADR-0126](docs/adr/decisions.md) + `.githooks/check_pi_type_leak.py`）；`sendCommand` 必须检查 `success`
6. **pi session 文件延迟写入**：pi 1.0.0 起首次落盘条件 = 存在 user 或 assistant 消息（用户首条消息即建文件），路径构造后、首次 flush 前文件仍可能不存在，读取代码必须处理；**[HISTORICAL] 禁止任何代码在 pi 首次 flush 前创建/触碰 session 文件**（EEXIST → session 永久卡死；活跃 session 靠 `SessionScanner.listAll()` 合并内存 Map 显示）
7. **Session 隔离：所有 runtime → 前端消息必须带 `sessionId`**，缺失的消息应被前端忽略（三层：ChatStore Map 分区 / useChat 路由 / PaneSessionView 过滤；`sendError` 必须传 sessionId）
8. **per-session 状态隔离范式 [ADR-0049]**：持有 per-session 状态的 composable 必须用 `useSessionScopedState` 工厂（Map 分区范式），禁止实例级状态 / watch(sessionId) 手动清空。**WS handler 必须用 `updateFor(capturedSid)` 不用 `update`**（结构性消除切换 session 的竞态）；cleanup 挂双壳各自的删除编排入口（桌面 `useSidebar.deleteSession` / 移动壳 `app-runtime.deleteSession`，均归入 core `triggerSessionCleanups`，见 ADR-0049）。新增/修改 composable 时 reviewer 按 [ADR-0049](docs/adr/decisions.md)（per-session Map 分区范式条目）逐条确认
9. **对话流状态必须实时可见 + 重开 session 仍可见 [HISTORICAL]**：实时链路（message.* 广播 + core `effects/registry.ts`）与持久化链路（entry → 同一 `applyEntry` reducer，不丢弃任何 pi entry 类型 / 文件路径 JSONL filter 不只留 message）两条通路必须同时实现——bash/user/custom/compaction 全类型 live entry 化（2026-08 conversation-turn-attribution）后两通路共用同一 reducer，「live ≡ reload」构造性成立，等价性测试（`apply-entry-equivalence`）检查。命令副作用归 `message-dispatcher.ts` 编排，不散落 event-adapter。检测：操作后关闭重开 session，对话流应一致

**workspace / git**：

10. **Worktree 创建必须走 `git-cwt`**（自动 pnpm install + Electron dist 缓存 symlink）；Vite `strictPort: true`；dev 装配器启动前预检派生 vite 端口，被外来进程占用即 fail-fast（报占用 PID/命令行与恢复动作，不再静默加载旧代码）——`lsof -i :<port> -P` 确认端口归属
11. **Bare repo 模式**：唯一 remote = `github`（GitHub，push 用 `git push github HEAD:fix-xxx`）；所有 worktree 共享 `.bare` 的 refs——merge skill 发布后本地 main 即 GitHub 最新，兄弟分支纳入 main 直接 `git merge main`（纯本地，勿经 remote 绕行）；workspace root 不是 git repo，`gh` 命令带 `--repo zhushanwen321/tai-ji`；merge 脚本无 main worktree 时用 `git --git-dir` 指向 `.bare`，版本 bump push 用 `HEAD:refs/heads/main`

**架构机制**：

12. **Electron 打包约束（事故最高发）**：① runtime 源码禁止 `import.meta.url` / `globalThis.__dirname`（CJS bundle 下失效），路径用 `typeof __dirname !== 'undefined' ? __dirname : undefined`；② 新增 runtime 依赖必须同步加 `tsup.config.ts` 的 `noExternal`；③ 打包子系统改动逐个 commit 逐个验证。细节核对见 `dev-merge/agents/review-electron-build.md`；验证三阶段（preflight → build → postbuild）+ validate-runtime-bundle 由脚本自动化
13. **目录规范**：禁止 `demos/` / `impeccable/` 目录；禁止指向外部绝对路径的 symlink（pre-commit 检查 `check_directory_rules.py`——白名单放行 `../` / `./` 前缀**相对** symlink，`.agents -> ../.agents` 即该合法形态，ADR-0103）；`.taiji-harness/` 是本地决策/工作流档案，**不入库**（2026-09-13 裁决：gitignore，决策追溯靠 commit message 与 docs）；视觉设计权威 = `docs/DESIGN.md`（Warm&Soft 旧根 DESIGN.md 已删除，git 可追溯）
14. **项目 skill 必须自包含 [HISTORICAL]**：skill 引用的脚本复制到该 skill 目录内（`merge/scripts/` 已自包含），禁止依赖 `~/.agents/skills/` 全局脚本或 symlink。`.agents` 整体**不入 git 跟踪**（2026-09-25 起：实体在 workspace 根 `<workspace>/.agents/`，各 worktree 经 symlink 共享同一实体，改动跨 worktree 实时生效；备份 = `refs/skills-snapshot`，由 pre-commit 尾部段自动维护；恢复 = `git archive refs/skills-snapshot | tar -x -C <workspace 根>`，见 ADR-0086 与 docs/TROUBLESHOOTING.md）——编辑 skill 后 `git status` 干净是常态而非异常，skill 改动不经 PR review，YAML 评审靠实体内 pr-cr-fix 的 validate-skill-yaml
15. **排查规则（untracked 展开 `-uall` / 禁止写死绝对路径用 `getDataDir()` 等动态推导 / 跨层机制要查遍所有层直到 pi extension 层）**：详见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) 的「历史排查规则」

**Plugin / Builtin extensions**：

16. **Plugin System**：PluginService 是唯一适配层（WS → server.ts → PluginService）；trusted 插件跑 Worker Thread、sandbox 跑独立 fork 子进程；hook 按 priority 串行（单 handler 5s 超时放行）；sessionData 写入 debounce 缓存 + shutdown flushAll；WS 命名 Client→Server 点号（`plugin.xxx`）/ Server→Client 冒号 camelCase（`plugin:viewUpdate`）
17. **Builtin pi-extensions 打包内置（现行）**： `@zhushanwen/pi-*` 包 esbuild bundle 后 staged 到 `apps/electron/resources/extensions/` 随应用打包（不走 npm 安装；数量以 `packages/shared/src/mandatory-extensions.json` SSOT 为准，不在此写死）。清单 SSOT = `packages/shared/src/mandatory-extensions.json`（infrastructure 组不可禁、feature 组可禁、都不可卸，组内包数以该 JSON 为准；检查抛 `builtin_cannot_*`）。[HISTORICAL] 演化：builtin 依赖 → 推荐安装 → mandatory npm → 打包内置（2026-08-12）；「删除打包所需依赖致产物缺失」教训始终适用（pi binary、builtin 扩展包如 `@zhushanwen/pi-system-prompt` 同理）
18. **子进程 env 出站契约（C-proc-09）**：进程创建点的子 env 必须经 `buildOutboundChildEnv` 构建（deny 清单剥 `TAIJI_AGENT_PACKAGED` / `TAIJI_RUNTIME_TOKEN`），与 `ENV_WHITELIST_PREFIXES` 入站准入正交——入站管准入、出站管外泄；检查 `.githooks/check_spawn_env_boundary.py`，设计依据 [docs/architecture/env-propagation-boundary.md](docs/architecture/env-propagation-boundary.md)
19. **任务级禁止任何墙钟超时（2026-11-04 [ADR-0190](docs/adr/decisions.md) 收紧重写）**：subagent turn / workflow `agent()` / 引擎 run / 插件工具 / dialog / 权限审批等**一切任务执行路径禁止自带墙钟超时**——用户显式指定（如前台命令 `timeout` 参数）才生效，未传就是不限时；挂死由用户手动停止/强制退出收终，不做任何自动判死/自动恢复。唯一例外 = 远程网络调用超时（白名单见本文件「时间阈值判死/等待机制禁令」段）。[HISTORICAL] 反例（两条，均已被实际误杀证实后退役）：zcode appserver `turnTimeoutMs` 固定 300s（2026-09 实测 21% 任务误杀）；runtime 静默判死 15 分钟（2026-11-04 实测 workflow 长跑 7 连误杀）。
20. **pnpm store 布局双向翻转（沙箱 HOME × pnpm store）**：沙箱执行体（zsw 引擎 worker 等）覆写 HOME 的 install 会把沙箱侧 store 写进 `node_modules/.modules.yaml` 的 storeDir，本地（正常 HOME）后续 install 判布局过期 → `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` 硬崩（pre-commit 随机红）。第二劈叉源：全局 pnpm 是 launcher（bin/pnpm.mjs 实体版本可能高于项目 `packageManager` 钉定版本，两版 store 版本段不同），裸 `pnpm store path` 与 install 写入恒不一致。护栏 `.githooks/check_pnpm_store_layout.sh`（pre-commit 第 0 段 + validate-runtime-bundle Gate 0）翻转即红并给 [FIX]；判定基准与 install 同源（corepack 按项目 packageManager 解析，缺失回退裸 pnpm）。恢复：`rm node_modules/.modules.yaml && CI=true ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install`（约 7s；清单 up-to-date 时 install 跳过重写，须删清单强制）。根因/排障见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)；引擎侧修复落地后护栏应恒绿，红 = HOME 覆盖回退或版本段劈叉复发的验收信号
21. **[HISTORICAL] 看门狗/滚动重启已整体退役（2026-11-04 ADR-0190）**：内存看门狗、滚动重启编排（exit 86）、内存水位日志、事件循环遥测、进程表采样环、liveness 假死判死、崩溃退避自动重启全部删除——runtime 崩溃后广播 runtime-failed 由用户手动重试，不再有任何自动重启/自动降级路径。唯一例外（2026-12-02 用户裁决，desktop-remote-connect）：远程重启请求受理后的约定退出码（193）触发 supervisor 单次立即重新拉起——请求本身携带意图，不属于意外退出（详见 supervisor 退出码分类与 ADR-0122 增补）。进程内存问题的观测归诊断导出（手动触发），不做常驻采样。
22. **本机目录/绝对路径不入项目 + 不留历史痕迹（2026-09-15 用户裁决）**：本项目按整体重写定位维护，文档只保留当前现状。① 仓库内容（文档/代码/配置/注释）禁止出现本机绝对路径（`/Users/<user>/...`）与 workspace 专属目录名提法——引用 workspace 位置用占位形态（`<workspace>/<worktree>/`）或运行时动态推导（`os.homedir()` / `getDataDir()` / `getPiAgentDir()`，见既有路径白名单检查）；② 历史档案不回填不新建：版本沿革/迁移史/改名说明/演化叙述不进现行文档，已清理的历史档案族（`docs/adr/` 旧编号文件、`**/CHANGELOG.md`、`.orchestration/`、`packages/*/probe/`、`.cw-specs/`、cw 验收脚本、一次性迁移工具）的现行承载 = [docs/adr/decisions.md](docs/adr/decisions.md)（ADR 现行决策收敛）与各现行文档（`docs/todo/` 为现行登记处——未解决缺陷与待裁决项，见主题索引，不在本条范围）；③ 登记例外（对齐磁盘事实的功能性提法可保留）：`.gitignore` 对真实目录名的忽略条目、检查脚本的功能性检查串、测试 fixture 的采集时点数据、merge/dev-merge 等 skill 操作真实 workspace 所必需的路径（优先动态推导，写死形态须注释说明）
23. **pi 工具名一律下划线（snake_case），禁止连字符（2026-10-27 用户裁决）**：扩展 `registerTool` 的 `name`、workflow 脚本与一切面向模型的提示文案（tool description / promptGuidelines / addendum / steer 提醒）中引用的工具名，必须用 `[a-z0-9_]+` 下划线形态。原因：codemode 沙箱把工具名转成 JS 标识符（`toCodemodeIdentifier`：非 `[A-Za-z0-9_$]` 字符一律替换为 `_`），连字符名会在「LLM 工具表名」与「codemode `tools.xxx` API 名」之间产生双名，模型直调连字符变体即 `Tool not found`；下划线名转换恒等，三个通道（工具表 / 提示文案 / codemode API）名字一致。配套机制：structured-output 扩展的 workflow-hook 对嵌套调用（codemode `tools.xxx`，toolCallId 含 `/`）不记账——嵌套结果 pi 不持久化，父层只从顶层 toolCalls 采集 parsedOutput，嵌套成功不算模型交付。不受本条约束：npm 包名与扩展目录名（`@zhushanwen/pi-structured-output`、`extensions/universal/structured-output`）、session 持久化 customType 标识（`structured-output:gate` 等）。旧 run 重放兼容：`pi-subagent-cli` 读侧（`extractParsedOutput` 等）双名识别改名前的连字符记录

## 测试

**测试两档 [MANDATORY]**：仓库只保留两档——**单测**与 **E2E**，不再有日常 / 重型 / 全量 / 域触发分档。

- **单测**：原生 vitest，**只测 mock 型逻辑**。`pnpm test` = 全仓单测（`scripts/run-unit-tests.mjs`：跑全部带 test 脚本的 workspace 包；性能判定 = **CPU 时间核算**（进程树 user+sys 总量 vs `CPU_BUDGET_SECONDS`，预算 SSOT 在 runner 常量区，调大须用户裁决）——负载无关：另一台会话跑门禁/索引时墙钟可膨胀数倍而 CPU 不动（2026-12-05 墙钟判死退役，原因见脚本头注释），墙钟唯一角色 = 挂死兑底 `--hang-seconds`（默认 900s），与性能判定分离）。**执行与 git 无关 [MANDATORY]**：入口不读分支、不读 diff、不读任何 git 状态，任何分支、detached HEAD、脏工作树下行为完全一致。tree-plant 的 `testCommand` 缺省读 `scripts.test`，因此自动走全仓 + CPU 预算门禁。真文件系统协作测试（mkdtemp 判据）整体门控化：登记表 `test-guard/integration-fs-pool.json`（生成器 `scripts/gen-integration-fs-pool.mjs`、漂移检查 `scripts/check-integration-fs-pool.mjs`、工厂注入 = `test-guard/factory.ts`），门控关闭时不收集，CI 与 `TAIJI_TEST_INTEGRATION=1` 真跑。
- **E2E**：playwright 行为 / 像素层与集成门控资产（`TAIJI_TEST_INTEGRATION` / `REAL_PI` / 真实进程层），单次墙钟上限 **60s**；只在 dev-merge、pr-cr-fix 与 CI 执行。
- **runtime 真实现测试（@real-impl）**：真测文件首行用 `/** @real-impl src/... */` 声明被测实现（runtime 相对路径，SSOT = `docs/testing/real-tests-map.json` 由 `node scripts/gen-real-tests-map.mjs` 生成、`node scripts/check-real-tests-map.mjs` 校验；pre-commit 已接入）。默认 `pnpm test` 不收集真测文件；按 diff 选跑 = `node scripts/select-real-tests.mjs --base <ref>`，全量 = `pnpm test:real`。PR CI 按 diff 选真测，main push 由 `test-runtime-real-fallback` 全量兜底。默认档 mock 用例与 gated 真测同文件必须拆出 `*.real.test.ts`；新增真测 / 改真实现必须重生成 map 并过 check。
- **增长快照门**（测试耗时防劣化）：`scripts/test-growth-gate.mjs` 以已提交快照（`scripts/test-growth-snapshot.json`）为基线，对触达包比较默认档文件数 / 进程树 CPU 总量（`/usr/bin/time` rusage user+sys，`cpuSeconds` 棘轮阈值 = max(2s, 2×range, 10%×median)），超阈值即红；挂在 quality-gates 第六门（dev-merge 与 pr-cr-fix 双通道，本地标定机执行，异机 SKIP 出声）。CPU 口径负载无关，无安静窗依赖（v2 墙钟口径的安静窗/负载带宽 SKIP 已退役）。**首见包 = 执行 agent 正面登记基线，不向用户逐次裁决（2026-12-22 用户裁决，standing policy——答案恒定：正面解决、缩小耗时）**：首见包无基线时，先确认该包测试耗时已正面收敛（有明显浪费先优化再登记），随后执行 agent 直接 accept 登记基线（`--accept --reason <理由> --accept-keys <包,…>`，`_meta.updates` 留痕，range=0 地板口径）并 commit 快照、重跑门禁即绿——登记是建基线非放宽；禁止向用户发起逐次裁决，禁止并走/删除测试规避登记。**既有包基线上调（真放宽）= 先正面修复、仍过不了门才 ask 用户（2026-12-31 用户裁决）**：执行 agent 必须先尝试正面修复（并簇测试文件、缩减新增文件数、消除测试耗时浪费等），只有尝试过正面修复后仍过不了门，才把失败证据与已尝试的修复呈报用户，由用户裁决后人工 accept；不得未尝试正面修复就直接 ask 或跳过。修复 agent 一律禁止执行 accept 或改动快照（workflow 侧有机械校验，触及即失败）。门 SKIP 需人工裁决，不得当绿灯放行。
- 本地开发与 tree-plant 只跑单测；新增测试先按 test-quality 分层判据决定单测 / E2E，真进程、真 IO、真实挂钟窗口用例不得回流单测层。

**先读 [docs/TEST-STRATEGY.md](docs/TEST-STRATEGY.md)（分层/mock/回归基线 SSOT）+ [docs/testing/](docs/testing/) 对应功能文档**，复用已有 testid/调用链/踩坑经验；动测试耗时（提速优化 / 新增重文件 / 调度调整）前再读 [docs/testing/test-duration-optimization.md](docs/testing/test-duration-optimization.md)（实操手册：测量口径 / 分层收集 / 单池复位 / 事件驱动 / 防劣化 / vm 池 realm 规则 / fsModuleCache 采纳口径）。**池形态现状**：renderer 默认档已切 vmThreads（worker 堆上限唯一杠杆 = test 脚本 `NODE_OPTIONS=--max-old-space-size=6144`，`memoryLimit` / `execArgv` 无效不写进 config），新写 renderer / ui 测试先过手册 realm 三规则（提交侧防线 `.githooks/check-realm-type-checks.mjs`）；零特征共享池已接线五包（subagent-core / core / zcode-subagent-cli / shared / subagent-engine-sdk）；fsModuleCache 逐包 A/B、CPU ≥5% 条件采纳，CI 冷缓存不计收益。红线：vitest（禁 `node:test` / `tsx --test`，配置在子包 vitest.config.ts，从子包目录运行）；timer 测试用 fake timers；派编码 subagent 时 task 写明测试框架。**派发涉及写测试的 subagent 时，提示词必须附带 TEST-STRATEGY「新写测试判据」节要点**（三档判据 + 四处置通道 + 集成门控写法，或直接指路该节）——防真进程/真 IO/大预算极端形态回流单测层；提交侧防线 = `.githooks/check-test-extremes.mjs`（staged 扫描，EXEMPT 逐条带理由）+ `scripts/check-slow-tests.mjs --if-fresh`（只查相关包的新鲜 JUnit，缺失或陈旧只提示）+ `scripts/check-domain-map.mjs`（新增挂载文件登记提示）；CI 侧 = `scripts/check-slow-tests.mjs` 慢用例门禁（默认组 >2s 红，门控资产豁免）。**三视角缺一不可 [HISTORICAL]**（构建者白盒 + 使用者黑盒 + 观察者形态；每条用例至少一个用户可见 DOM 断言；spec 结构条目 = 渲染断言清单）——细则见 docs/TEST-STRATEGY.md §3。

**e2e 执行准则（SSOT）**：e2e / 真实进程 / 真实 LLM 用例（runtime equivalence real-pi 池、`TAIJI_PI_LIVE` 真机、playwright 真实进程层等）只在**开发阶段按改动范围**执行——改了哪个域跑对应子集，清单由 tech-design 设计文档的「e2e 影响面评估」圈定、dev-flow 验收计划表承接，且必须空载串行跑（跨包/跨套件并发会饱和 CPU，真实 LLM 轮次延迟会越过事件预算——2026-09-15 send-queue-e2e 120s 超时事故）。**禁止全量扫描式跑测；PR / merge / CI 门禁一律不跑真实 LLM e2e**（`TAIJI_SKIP_REAL_PI=1` 跑 单测层，CI 与本地同口径；mock 层零 token 用例除外——L1 CI 固定环节：e2e-visual 像素对比层 + e2e-behavior P0 smoke 层，2026-09-15 行为 mock 层接线）。e2e 失败先读 junit failure 详情归因（`waitForEvent` 的 seen types 区分「LLM 在推进但慢」与「真死锁」），禁止不归因直接重试、禁止放宽断言或膨胀预算换绿灯。**长期方向：e2e 逐步单测化**——能以 mock / fixture 重放等价覆盖的 e2e 项随改动转化为单测，merge 门禁的回归防线由单测承担。**每条 e2e 资产必居三态之一**（R1 升级为 CI 固定环节 / R2 按改动范围触发且触发条件必填 / R3 归档进 docs/testing/），禁止第四态「既不跑也不归档」——三态定义、行为 mock 层 spec 逐条归宿标注与新资产流转规则见 [TEST-STRATEGY.md「e2e 资产归宿纪律」](docs/TEST-STRATEGY.md)。**按改动范围圈定跑哪些 e2e 的机器对账入口 = `node scripts/select-affected-e2e.mjs --base <ref>`**（登记 SSOT = [docs/testing/e2e-map.json](docs/testing/e2e-map.json)；防漏登记门禁 = pre-commit 以 `--staged` 模式对暂存文件自动拦截——看护目录内无 rule 覆盖的文件拒绝提交，`--check` 为按 base 范围的手动形态；结构校验 `node scripts/validate-e2e-map.mjs`）。该清单的 CI 执行消费者 = ci.yml e2e-on-diff job（`scripts/run-affected-e2e-ci.mjs`，消费 on-diff × L1；跳过按 e2e-map 条目 ci 字段登记）。

**用例级耗时报告**：vitest 包的 config 统一配 `reporters: ["default", "junit"]` + `outputFile: { junit: "./test-results/vitest-junit.xml" }`（`test-results/` 已 gitignore），每次 run 自动落盘用例级耗时，慢用例排查用 grep/sort，勿临时加 reporter flag：`grep -o '<testcase classname="[^"]*" name="[^"]*" time="[0-9.]*"' test-results/vitest-junit.xml | sed -E 's/.*classname="([^"]*)" name="([^"]*)" time="([0-9.]+)".*/\3s \1 > \2/' | sort -rn | head -15`。已有自定义 reporters 的包（如 runtime 的 cw-acceptance-markers-reporter）**追加** `junit` 项而非覆盖；v4 json reporter 的文件级 `duration` 恒 null（用例级有值），程序化消费用 junit `time` 属性。示范实现：`packages/subagent-core/vitest.config.ts`；新建 vitest 包默认带上，存量包改动其测试时顺手补。

**文档/样式修改联动一致性检查（dev-flow D2 文档修复组联动自检的登记源）**：改 `docs/DESIGN.md` frontmatter（colors.* / rounded.*）或 `packages/renderer/src/style.css` `:root` 的设计值后必跑 `python3 .githooks/check_css_token_ssot.py`（frontmatter 派生视图与 style.css 值真值逐字比对，防派生视图漂移）；改 `packages/renderer/src/i18n/locales/` 或 `packages/ui/src/locale/` 文案后必跑 `python3 .githooks/check_i18n_locale_sync.py`（zh-CN / en-US 双侧 key 集合对齐，含嵌套 key 完整路径）。

**测试禁止触碰真实数据目录 [HISTORICAL]**（2026-09-02 会话丢失事故：测试在 env 带 `TAIJI_AGENT_DATA_DIR=~/.taiji` 时运行，`rmSync(getSessionsDir())` 删光全部活跃会话，三个 pi 进程追加写入 ENOENT 崩溃——appendFileSync flags `'a'` 本可自建文件，ENOENT 根因是父目录被 recursive 删除；2026-09-16 同族事故：从非包 cwd 误跑 workspace 全仓 vitest 绕过包级防线删光 prod 数据目录）。双层防线（① global-setup 将 `TAIJI_AGENT_DATA_DIR` 固定为 tmp + 对「注入真实 `~/.taiji` / 非白名单目录」的注入值**自动脱钩**（2026-09-17 前为 fail-fast 拒跑；脱钩=删 env 后落 tmp，安全等价且免去 `env -u` 摩擦，判定与 `isInjectedEnvAllowed` 共用）；② fs-guard（setupFiles 切面）拦截全部破坏性 fs 操作（写/删/移动），**白名单 = `os.tmpdir()` + `$TAIJI_AGENT_DATA_DIR`（≠ 真实目录）+ `~/.taiji-dev`（homedir 动态推导），其余目录一律抛错**）经 `test-guard/factory.ts` 的 `taijiTestConfig` 工厂统一注入**全仓所有 vitest 配置**（用户 setupFiles/globalSetup 追加保留；含根级兜底 config——从仓库根 cwd 跑 vitest 防线同样生效），漏挂由 `scripts/check-vitest-guard.mjs` 机器检查拦截（pre-commit + CI invariants）。约束：新测试的写删目标必须 `mkdtempSync(join(tmpdir(), ...))` 自建自删，禁止删除 `getSessionsDir()` 等共享推导路径；禁止绕过 guard（restore 原始 fs / 子进程删真实目录）；**禁止从包目录外触发 vitest 扫描式跑测——根目录是唯一合法全仓入口（防线齐备）**。

## 前端编码规范

权威标准：外部 UI 规范项目的 `CONVENTIONS.md`（编码规范权威源，本机独立前端项目根，路径不入库——它是外部规范源，不是本仓组件依赖）。核心：

1. 禁止原生 HTML 表单元素（用 @taiji/ui 组件）；禁止 Emoji（inline `<svg>` / @lucide/vue）
2. 样式三层：tokens（`style.css` 只放 CSS 变量 + reset）/ Tailwind 工具类（组件样式统一在此）/ `<style scoped>` 仅 escape hatch（伪元素、后代选择器、Transition 类）。禁止 `@apply`
3. `<template>` ≤ 400 行，`<script setup>` ≤ 300 行；禁止 `any`（断言须有运行时 guard，extensions/ 由 taste/no-unsafe-cast 强制）
4. `v-model`（禁 `:value` + `@input`）；独立数据源用 `Promise.allSettled`
5. 禁止硬编码颜色 / 魔数间距（用 CSS 变量与标准 Tailwind scale）
6. border-radius 遵循 v3 tokens（`--radius-sm:3px` 默认 / `--radius:8px` / `--radius-lg:12px`，ADR-0019）
7. **窗口顶部 traffic light 布局**：demo 40px 卡头档拓扑，全部数值（AppShell py-1 pr-1 左 0 / gap-2 / pt-11 / trafficLightPosition {x:8,y:16} / h-[40px] 三者中线 y25 共线等）见 [DESIGN.md §11](docs/DESIGN.md)——改窗口顶部 UI 前必读
8. **reka ScrollAreaViewport 默认 `overflow-x: hidden` [HISTORICAL]**：横向滚动需给 `ScrollArea` 传 `horizontal` prop（`!overflow-x-auto` 覆盖内联；`:deep()` 会破坏 reka Root 渲染顺序）

自动化检查：taste-lint（no-native-html / no-emoji / prefer-v-model 等，`pnpm run lint` + pre-commit）· vue_rules_checker.py（行数/选择器/Tab/原生元素，pre-commit）· check_doc_emoji.py（README 系文档禁装饰 emoji，pre-commit；merge 流程 release.sh 复用同一脚本校验 release notes）。

**Lint / Hooks 原则 [MANDATORY]**：按全局 AGENTS.md「Pre-commit Hook 问题处理」执行——检出问题全部当场直接修复（含存量、含 warning），禁 `--no-verify` / `SKIP_*`（仅限线上热修复并说明）；规则误报修正规则本体并加 `[HISTORICAL]` 注释，禁 `eslint-disable-next-line` 静默。

**完成即提交 [MANDATORY]**：按全局「提交策略 → 完成即提交」；「检查未过」不构成不提交理由（先修复）。

## Git 规范

分支 `feat:`/`fix:`/`refactor:`/`chore:` 前缀；commit 英文 conventional 风格；粒度见全局提交策略（优先本次会话改动，文件级）。

## pi 资源放置

agent.md / workflow.js 归位：与 extension 强相关（tools 受限某 extension / 离开该 extension 不可用）→ `extensions/<group>/<pkg>/agents|workflows/` + package.json `pi.agents`/`pi.workflows`；项目自用 → `.agents/agents|workflows/`；跨项目通用 → `~/.agents/`。发现机制：resource-discovery 扫 7 源同名 last-writer-wins（project-agents 最高）；extension 内置 agent 须装到 npm 扫描目录才被发现（dev-link 不发现 agent）；skill 走 `pi.skills` 独立通路（first-writer-wins）。SSOT：`packages/subagent-core/src/shared/resource-discovery.ts`。

**review-fix-loop 双平台单源管线（2026-10-23 起）**：zcode 版（`~/.zcode/workflows/review-fix-loop.dwf.ts`）与 pi 内置版（`packages/subagent-core/workflows/review-fix-loop.js`）由单源生成，**禁手改产物**——改机制只改 `packages/subagent-core/workflows/src/`（`review-fix-loop.shared.ts` 机制单源段 + 两壳模板），然后 `pnpm --filter @zhushanwen/subagent-core build:workflows` 重建产物（仓内 pi 产物 `workflows/review-fix-loop.js` + zcode saved 发现目录 `~/.zcode/workflows/review-fix-loop.dwf.ts`，仓内不落 `.dwf.ts` 副本）；改源忘构建由 `workflows/src/review-fix-loop-build.test.ts`（相对 `packages/subagent-core`）拦截。同族 pr-lifecycle 双胞胎尚未纳入（后续可循同管线收编）。

## 架构约定

- **taiji 远程配置（remote-config，免发版热更新）**——taiji 自有知识（provider 清单 / quota fetcher 声明式配置）经 GitHub raw 固定地址热更新：配置源 = 本仓 `configs/remote/<domain>.json`（跟随 main 最新，raw CDN 缓存约 5 分钟），runtime 拉取服务 `packages/runtime/src/services/remote-config/`（checkedAt 节流窗 + ETag 协商 + 域 guard 校验 + tmp+rename 落盘缓存 + fail-safe 链「远程 → 上次缓存 → 编译期基线」；窗长 SSOT = remote-config-fetch.ts REFRESH_INTERVAL_MS）。两域：① `builtin-providers.json`——taiji 自有 provider 模板（与 pi catalog 快照拼接展示）；用户从 taiji 清单添加的 provider 在 extras 记 `remoteSource` 标记，远程清单变化时按「同 id 覆盖 + 新 id 追加 + 不删除本地」合并写 models.json（写路径复用 setProvider 写策略链，防 pi 整表拒载）；custom provider（无标记）不参与任何自动更新。② `quota-fetchers.json`——quota presets（整体替换基线）+ fetcher 声明式配置（同 fetcherId 覆盖基线 `baseline-fetchers.json`），执行引擎 = 能力层包 `@taiji/quota-fetchers`（`packages/quota-fetchers/src/declarative-engine.ts`，runtime 侧只剩适配文件 `quota-providers/index.ts`；受限原语集，wire 漂移归 parse fail-visible、字段缺失归 null 不可知，绝不产假 0%/假 100%）；fetcher id 是持久化契约（providers.json extras），只增不改名。前端 presets 经 `config.listQuotaPresets` RPC 下发（连接建立即拉 + 进设置页重拉），UI 与 runtime 匹配链同源吃合并视图。pi catalog 层（42 个 provider）走 pi.dev overlay（`provider-catalog-refresh.ts`），不属本基建。**官网目录直拉（provider-catalog-discovery，2026-12）**：进设置 Provider 页 / 启动 30s（refreshRemoteProviders 同批，按 provider 维度 checkedAt 1h 节流内建）从各厂商官网 /models 拉模型目录（生效 baseUrl 经 credential resolver、api 取快照模型级字段，key 可见 = 用户可用边界，仅取 kind==='api_key' 凭据；opendesign 另有公开价格表免 key 模板发现进 listProviders 展示层，缓存变化触发列表广播），「官网有、快照没有、实例也没有」的新模型按保守默认（同构继承 + 全 null 打底黑名单档位默认表 SSOT = `packages/shared/src/provider-catalog-discovery.ts`）追加进实例 models.json 并落持久来源标记 `discoveredFromCatalog: true`。豁免判据 = 模型条目级 `userLocked`；快照收录退位只删带 `discoveredFromCatalog` 标记且未锁的快照内条目（taijiExtra 跳过退位）。域 5（provider-model-metadata）圈定扩展到全部 builtin provider，但物化分体系：taijiExtra 全量模板播种，非 taijiExtra catalog 实例只物化补丁覆盖 id（保持 models.json override-only）。失败不动：拉取/解析失败零写盘回退，单 provider 失败不阻断其余。改动配置 = commit main 即发布（无灰度）；改 runtime 侧 schema/guard 才需发版
- **数据同步第一原则：拉为主、推补充 [ADR-0097]**——拉是真理通道（任何查询必须返回当前真值：缓存优先、磁盘兜底），推是性能提示（允许丢失，丢失后的收敛由域同步协议统一提供：快照回放/重连重放/事件边沿拉三路）；**功能域代码禁止出现推送补偿逻辑**（域层新增 reconcile/补充拉取/兜底定时器 = constraints 红灯，豁免须登记理由）——可靠性由通道保证，不得用消费侧补丁偿付。功能域经 `DomainSyncDescriptor` 声明式接入，数据源（bus-state/rpc/file-derived/memory-registry）是参数，上层不感知底层方案；缓存性能（缓存优先/负缓存/增量管线/逆序分块冷读/可观测）是基建义务，不属于任何功能域。设计 SSOT 见 `.tmp/tech-design/pull-push-architecture.md`（存量在旧位；工作流产物目录已迁 `~/.agents/skill-data/tech-design/<project-slug>/`，该设计后续波次的续写落新根）（分波落地 W0-W4）
- 视图切换状态驱动（settingsStore.currentView），不用 vue-router；Mock 用 `VITE_MOCK=true` 在 ws-client 层拦截
- **markdown 渲染管线安全模型 = 分通道净化**（`markdown-sanitize.ts`，renderMarkdown 唯一出口）：markdown-it `html:true`；可信段（shiki/KaTeX/md-* 契约：fence/math/code_inline/filepath）以 per-call nonce 哨兵在 sanitize 前摘出、净化后单遍回填，不参与白名单过滤；用户 HTML 走 DOMPurify 两级白名单（与 GitHub 的白名单行为对齐，class/style/data-* 构造性全剥——无样式伪造与交互借用通道）；相对资源的两条通道：img src 在净化 hook 按 `resourceBaseDir` 重写为 local-file URL（经 MarkdownEnv 透传，对话流 = session cwd、drawer = 文件所在目录）；相对链接 href 保持原样输出，点击时由 MarkdownRenderer ④路按 `props.resourceBaseDir ?? deps.sessionCwdOf()` resolve（drawer 走 props 通道不经 MarkdownEnv）；CSP 由此降级为纵深第二层。禁止绕过 renderMarkdown 直调 md.render、禁止向用户白名单放宽 class/style/data-*
- 共享类型经 `packages/shared/` workspace 共享；Runtime 通信走 WebSocket（ws-client.ts + event-bus.ts）；Electron IPC 经 preload 暴露 `electronAPI`
- **Runtime broadcast 时序竞争 [HISTORICAL]**：session 激活/创建流程内部发出的 session 级 broadcast 早于 renderer 订阅 → 消息丢失。renderer 切换/创建 session 后需立即消费的 session 级状态必须主动拉取（`session.getCommands` RPC），不可依赖 broadcast
- **数据目录隔离**：`~/.taiji/` 与 `~/.pi/agent/` 完全隔离；路径白名单禁止硬编码，从 `getConfigDir()` / `getPiAgentDir()` 动态推导（pre-commit 检查）
- **数据目录缺省反转（C-proc-26，fail-safe default）**：`getDataDir()` 缺省 = `~/.taiji-dev`——prod 目录只能被显式声明触达：打包 main 经 `resolvePackagedDataDir` 固定（外部值仅 `~/.taiji` 树内采信）并自置位 `TAIJI_AGENT_PACKAGED=1`、dev main 经 `resolveDevDataDir`（`~/.taiji-dev` 树内采信），main spawn runtime 成对注入 `TAIJI_AGENT_PACKAGED` + `TAIJI_AGENT_DATA_DIR`，runtime 组合根交叉断言缺一 fail-fast；裸跑（手动 tsx / 验证脚本 / 探针）一律落缺省 dev 树。**prod 值准入检查（第二支柱）**：非 PACKAGED 进程持有 `~/.taiji` 树值时 `getDataDir()` 直接 throw——堵「绕过 vitest config 的执行器（bun test 等）+ 宿主泄漏 prod env」组合（2026-09-22 事故残余形态），检查挂在唯一入口、不依赖 config 被加载。脚本起 runtime 必须显式注入数据目录（mkdtemp / dev 树），`validate-runtime-bundle.sh` 已内置该注入
- **数据目录布局：session 存储树（ADR-0141）**：taiji 自有的全部 session 维度衍生数据落 `<dataDir>/ext-sessions/<sessionId>/<domain>/`——一个 session 一棵树，删除会话 = 整树进废纸篓（mac 软删可恢复 / 非 mac 递归删）。树内域：`attachments/`（图片附件）· `artifacts/`（会话产物）· `image-cache/`（toolResult 图片缓存）· `plugin-data.json`（插件 KV）· `background-tasks/`（后台任务登记）· `session-view.md`（会话导出）· `btw/`（btw 线会话）· `canvases/<canvasId>/`（画布，归属即路径）· `history-index/`（turn 边界索引 sidecar：`turns.json` + 固定名 `turns.json.tmp` 原子写中转——session.history 窗口读取的定位索引，只在完整构建/重建后落盘、健康追加只走内存续扫不回写；btw 线用线 sessionId 独立树；归档不搬移该域）· `logs/`（会话日志）· `subagents/{sessions,records,model-switch}/`（subagent 记录）· `workflow/runs/`（workflow 运行状态）· `model-tiers.json`（派发模型档位覆盖，域 13——在场即整表取代全局默认表）。subagent/workflow 的分区键 = mainSessionId（record 字段），btw 分区键 = 主会话 id（写侧直取）；三者均无 encodeCwd 层。**新 session 维度域接入两步**：① 树内新增 domain 目录；② `packages/shared/src/paths.ts` 新增一个具名推导函数（`join(getSessionStoreDir(), sessionId, '<domain>')`，sessionId 过 `isPiSessionId` 同域校验防穿越）——删除随整树自动覆盖，禁改删除链、禁建删除清单。extension 侧不 import shared 时以同公式镜像推导，字面量一致性由 `scripts/check-artifact-dir-formula-sync.mjs` 对拍机检守护。**不入树**（豁免清单）：pi 宿主子树（`agent/` 下会话 jsonl 本体与 sidecar）、无 sessionId 的全局日志（`logs/` 根：runtime-/main-/renderer-/pi-relay-* 等）、`engines/`（引擎级）、`gen-stats/`、`agent/subagents/` 根下引擎级三件（config/engines/worktrees.json）、存于 session jsonl custom entry 的 extension 数据、全局配置散文件。树内遍历点（孤儿扫描 / 前缀枚举 / 保留期清理）遇一级目录名非合法 sessionId 形态一律跳过。旧布局目录的静置残留与手工清扫见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)；决策全文见 [docs/adr/decisions.md](docs/adr/decisions.md) ADR-0141
- **ENV_WHITELIST_PREFIXES SSOT**：只许定义在 `packages/shared/src/constants.ts`，main/runtime 只 import（pre-commit 检查）
- **Runtime/pi 日志必须落盘 + 轮转**（全局日志 `<getDataDir>/logs/`，date + size 双策略，dev debug / prod info）；pi stdout tee 到会话树内 `ext-sessions/<sessionId>/logs/pi-<date>.jsonl`（文件名不带 sessionId——sid 在路径；pi 卡死时唯一证据）；新增日志库必须加 tsup `noExternal`
- **约定优先落在代码里，不新写文档（2026-11-29 用户裁决）**：新增/修改一项跨包约定（通道语义、可见性、长度上限、去重机制、枚举词表）时，把规则写进**代码单源**——类型 + 常量表 + 字段注释（字段即约束，注释写「为什么是这条」而非「是什么」），必要时配一个 grep/结构检查脚本在 pre-commit 拦偏离。判断法：这份约定能不能表现成「新增一项必须改某处代码，忘了改就编译/机器检查红」？能 → 写代码；不能（纯人读的解释性材料）才考虑文档，且优先加进现有 SSOT 文档的一个小节，而不是新建文件。起因：系统消息通道散落 20+ 包，写一份规约文档必然在下一个扩展里腐化，而登记表 + 检查脚本把「没按规范接」变成红灯。示例：`packages/extension-protocol/src/system-notices/registry.ts`（登记表 + 文件头规则全文）+ `scripts/check-system-notice-contract.mjs`。
- **设计文档同步纪律 [HISTORICAL]**（C-proc-10 + dev-flow post-delivery）：修复 impl-plan/设计文档登记过的残留风险时，同 commit 回写登记与变更历史（登记的债务项修复后即标记完成）；符号删除/改名/常量改函数须同批清扫 docs 与测试注释中的悬空引用，`node scripts/check-doc-symbol-drift.mjs` 必须跑过（pre-commit 按 docs/architecture/ 或映射源码路径触发）。起因 2026-08-31：流水线后修复 UPDATE_DIR 烤死 bug 只改代码未回写文档，对抗审查抓出 9 条漂移
- **包管理器纪律 [HISTORICAL]**：pnpm workspace 单一管理器，`pnpm-lock.yaml` 唯一权威，通用纪律按全局 lock 规则。npm 例外（不要"统一"）：外部消费者安装指引 / `npm publish` / runtime 安装用户 extension / 规则正文描述被禁命令 / `npx`。标准：执行者是本项目开发者/CI/AI → pnpm；外部消费者/终端用户 → npm
- **zcode 引擎单一 app-server 形态（2026-09 用户拍板）**：zcode 引擎现役实装在 **`packages/zcode-subagent-cli`**（引擎协议化 W5/W11 后自主包，core 壳侧零内建 zcode），**只走 app-server RPC，不走 CLI spawn**（`zcode --json --prompt` 单轮链与 probe 冒烟/protocol-drift 降级已删除——协议漂移直接报错）；**共享宿主 HOME**（spawn env 不覆写 HOME——db/plugins/MCP 继承宿主 HOME；无 HOME 池/锁/pidfile）；**会话库隔离（2026-09-09）**：spawn env 覆写 `ZCODE_SESSION_DB_PATH`（并清空别名键 `ZCODE_SESSION_DB`），会话落独立库 `<engineDataDir>/engines/zcode/session-db/db.sqlite`（路径单一来源 `zcodeSessionDbPath()`，不进 ZCode GUI 侧边栏，不落 `engines/zcode/shared/` 池目录），与 GUI 引擎库分离——GUI 侧边栏零污染；handle.dbPath 为隔离库绝对路径，两条读取链（`session-view-service` ①级 + `EnginePort.read`）按 `zcodeDbPathAllowlist(dataDir)` 白名单集合成员判定放行（集合第二项 = 宿主库路径，仅存量子代理记录兼容锚点）；**凭据由 launcher 以 fs 拦截方式注入**（`appserver-launcher.ts` 落盘 wrapper 进程，patch fs 把 CLI 对 `~/.zcode/cli/config.json` 的读取重定向为「真实文件 + v2 provider 注入」内存合并，同 id 时 v2 整条优先——v2 是权威凭据源；漂移风险 = zcode 升级若改变配置读取路径/方式，失败信号 missing baseURL / Model config is missing 明确报错）。[池抽象降级 2026-09-13] poolKey 协议范围整体退役（RunContext/run.params.ctx/host/poolResolved 通道/EngineHandleData.poolKey 已删；PI_POOL_KEY/ZCODE_SHARED_POOL_KEY 常量删除）——运行日志 固定落 `engines/zcode/shared/`（SDK `SHARED_POOL_KEY` 承载，磁盘布局字节不变）；持久化子代理记录的 record.engineHandle.poolKey 字段保留（值恒 'shared'，读侧检查要求非空）。约束登记 C-ext-20；设计修订见 `docs/architecture/zcode-engine-appserver-resident.md` 头部与 `docs/architecture/zcode-session-db-isolation.md`

## 发布与 CI 验证 [HISTORICAL]

merge skill 判定承载脚本的实现在仓库 `scripts/merge/`（Node，判定收敛 + 回归测试在 `scripts/__tests__/merge-*.test.mjs`，CI「Test - scripts guards」步骤跑）：`pr-merge.mjs`（阶段 2：PR CI 门禁 + 合并 + sync main）、`wait-for-ci.mjs`（阶段 3：post-merge CI 等待）、`release.mjs`（阶段 5：notes 草稿 + Release 创建/更新）与 `verify-ci-release.mjs`（阶段 4/6：tag CI 构建与产物验证，`scripts/verify-ci-release.sh` 同为 shim）；skill 目录内同名 .sh 均是薄壳，经 main worktree 调起恒取 main 最新版。CI 判定口径 = conclusion 结构性比对（null = 未完成 → 等待；failure/timed_out/cancelled → 拒绝；大小写归一化），禁止回退字符串词表 grep。管线状态文件 = `<workspace 根>/.merge-state/current.json`（阶段 0 init 以 reset 开启新管线并登记 pipelineId + stage=init；pr-merge 写入 mergeSha（merge commit）+ stage=merged；wait-for-ci 无参时校验 stage=merged 后读 mergeSha 作判定对象——headSha 是 PR head，对应阶段 2 已裁决过的 PR 侧 runs，禁止复用；release 落 stage=released；init 与 pr-merge 两个开线入口均以非终态 + 12h 活跃窗作发布互斥（pr-merge 侧对同 PR 号豁免，判定谓词 isPipelineBusy 单一源自 scripts/merge/lib/state.mjs））。

两条独立管线：Electron 打包（`v*` tag → release.yml → `verify-ci-release.sh` 验证）与 npm 发布（`npm-*` tag → release-npm.yml）。npm 两条机制：main 稳定发布（人工定 type + `check-version-changes.sh` + `apply-version.sh`，merge skill 阶段 4N 封装，**禁止本地 `changeset publish`**，曾因 registry 最终一致性 E403）与 dev-npm 预发布（changeset pre，`scripts/npm-prerelease.sh`）。补强（npm-publish-surface-guard D2，C-proc-11）：npm 发布实为三条路径（正式 `release-npm.yml` / dev 线推 `dev-npm-*` 分支触发 `release-npm-dev.yml` / 本地 `npm-prerelease.sh`），publish 前均挂 `scripts/check-publish-surface.mjs` 硬拦截（幽灵 files 条目 / 产物目录反向覆盖 / 自包含探针）——「push tag 后验证 CI」流程中检查红灯是合法失败形态。

- changeset 准则（PR 阶段）：type 字段先作初步判断，最终由人工确定；body 认真写（进 CHANGELOG）；dep 传播不在 PR 声明（merge 时自动补齐）。**只声明 npm 发布包（`@zhushanwen/*`）**：`@taiji/*` 全部 private，不发 npm，禁写 changeset——产品功能的版本语义由 Electron 发布线承载，不经 changesets；声明 private/ignore 包会被 pre-commit（`check_changeset_packages.mjs`）与 Gate-1a.5（`changeset-check.mjs` 方向②）以 FAIL 拦截（纯 private 声明被 version 静默跳过成永久残留，混合声明阻断 version），判定唯一源 = `scripts/changeset-versionable.mjs`
- **[MANDATORY] push tag 后必须验证 CI 产物**：push 发布 tag 后禁直接宣布完成，轮询 CI 验证产物直到脚本 exit 0（预发布 `prerelease-test.sh` 内置 / 正式 `bash scripts/verify-ci-release.sh v<version>`）。exit 非 0 修到 0，禁说「应该没问题」
- **[MANDATORY] Release Notes 中英双语 + 写作规范**：`<!-- LANG:en -->` 在前 `<!-- LANG:zh -->` 在后，标记独占一行，无标记旧 release 向后兼容；写作规范 SSOT 在全局指引 `~/.agents/guide/release-notes.md`（三节结构 / 每条 30 字以内面向用户模糊化 / 工程细节不进 note），项目特化补充见 [docs/release-notes.md](docs/release-notes.md)，撰写前必读

## 跳过检查

cw testRunner 的 monorepo 坑已修复（wave design 填 `plan.testCwd: "<子包目录>"`，gate 数字与本地一致）[HISTORICAL]。默认禁止跳过检查；下表 `SKIP_*` 变量（pre-commit 全部逃生口，SSOT = `.githooks/install-hooks.sh` 生成的钩子本体）仅限线上热修复且须 commit message 说明原因。多数新检查不设独立开关（R1 后惯例，仅 `SKIP_ALL_CHECKS` 总开关兜底）。

| 变量 | 跳过对象 |
|------|---------|
| `SKIP_ALL_CHECKS` | 总开关：pre-commit 全部检查 |
| `SKIP_FRONTEND_LINT` | 前端 ESLint（renderer staged .vue/.ts） |
| `SKIP_TYPE_CHECK` | 前端 vue-tsc 类型检查（renderer/ui/mobile-renderer 三包全量 + renderer 测试 tsconfig） |
| `SKIP_EXTENSION_LINT` | extensions ESLint/tsc/manifest/结构一致性/files 白名单四段 + 注册表注入调用点白名单检查（2b-2e 与 2i 共用，2i = C-ext-32） |
| `SKIP_CODE_RULES_CHECK` | vue_rules_checker 代码规范 + vitest 防线挂载检查（共用） |
| `SKIP_CSS_TOKENS_CHECK` | CSS tokens 检查（style.css 组件级样式禁令） |
| `SKIP_CSS_TOKEN_SSOT_CHECK` | CSS token SSOT 一致性（DESIGN.md ↔ style.css token 对账） |
| `SKIP_RENDERER_DEPS_CHECK` | Renderer 依赖完整性（import vs package.json） |
| `SKIP_ENV_WHITELIST_CHECK` | ENV_WHITELIST_PREFIXES SSOT 单一性检查 |
| `SKIP_TOOL_SCHEMA_CHECK` | Pi extension tool schema 顶层 Object 合规检查 |
| `SKIP_PATH_WHITELIST_CHECK` | 路径白名单动态化检查 |
| `SKIP_WS_SEND_CHECK` | ws-client send 直调检查 |
| `SKIP_NO_SERVICE_CYCLE_CHECK` | runtime services 循环依赖检查 |
| `SKIP_CSP_COMPAT_CHECK` | CSP 能力一致性检查 |
| `SKIP_RUNTIME_BUNDLE_CHECK` | Runtime Bundle 验证（runtime 源码变更时） |
| `SKIP_BOUNDARY_CHECK` | AC7 extension-host 边界检查（core 源码变更时） |
| `SKIP_PREFLIGHT_CHECK` | 打包配置预检查（electron-builder.yml / tsup.config.ts 变更时） |
| `SKIP_DIRECTORY_RULES_CHECK` | 目录规范检查（禁 demos/impeccable + 外部 symlink） |
| `SKIP_PATH_REF_DRIFT_CHECK` | 路径引用漂移检查（staged 删除/移动的旧路径 → 全仓残留引用拦截，防触发正则/测试 fixture/钩子脚本静默失效） |
| `SKIP_I18N_CJK_CHECK` | i18n CJK 残留检测（.vue 模板硬编码中文） |
| `SKIP_I18N_LOCALE_SYNC_CHECK` | i18n locale 双侧 key 对齐检查 |

CSP 能力一致性检查（`check_csp_compatibility.py`）[HISTORICAL]：2026-08 v0.9.3+ CSP `script-src 'self'` 拦截 shiki Oniguruma WASM 致全部 markdown 渲染静默降级纯文本，源码级 eval/WebAssembly 用法与 CSP 指令不一致即拦截；产物级防线在 `postbuild-validate.sh`。

## 豁免标记盘点

代码里的检查豁免体系全景（「怎么找到这些豁免」的唯一登记处）。各体系语义互不通用，加豁免前先确认走哪条通道；新豁免体系出现时同批补本表。

| 体系 | 标记字面（与声明同行/上一行） | 查找命令 | 消费方 | 语义 |
|------|------------------------------|---------|--------|------|
| oe-exempt | `// oe-exempt:<yyyymmdd>:<wip\|test\|framework>:<理由>`（须与 export/interface 声明同行） | `grep -rn "oe-exempt:" packages apps extensions scripts e2e` | `.githooks/oe-assert.sh`（code-overdesign-audit 的 pre-commit 断言） | 「接口先立、单实现常态」或暂接线形态的行尾豁免通道；wip 类目 30 天 / test 90 天 / framework 无期限，日期过期（expired-exempt）自动恢复拦截 |
| taste:allow-no-data-owner | `// taste:allow-no-data-owner <批次或理由>`（豁免注释行） | `grep -rn "taste:allow-no-data-owner" packages` | `taste-lint/rules/require-data-owner-annotation.mjs`（ESLint 规则） | 模块级可变缓存免 `@data-owner #N` 登记注解义务；**豁免须先在 docs/architecture/data-source-registry.md 补条目再加注释，禁止只注释不登记**；扫描范围 = packages/renderer/src + packages/core/src |
| taste:allow-outbound-without-session-id | `// taste:allow-outbound-without-session-id — <理由>` | `grep -rn "taste:allow-outbound-without-session-id" packages` | `taste-lint/rules/no-outbound-without-session-id.mjs` | 出站帧 payload 字面量缺 sessionId 字段的误报豁免（确属无会话归属的 global 通道帧） |
| taste:allow-inline-import-type | `// taste:allow-inline-import-type` | `grep -rn "taste:allow-inline-import-type" packages` | `taste-lint/rules/no-inline-import-type.mjs` | 行内 import type 形态豁免（规则在册，当前全仓零使用） |
| taste:allow-instance-level-session-state | `// taste:allow-instance-level-session-state` | `grep -rn "taste:allow-instance-level-session-state" packages` | `taste-lint/rules/no-instance-level-session-state.mjs` | 实例级 session 状态误报豁免（规则在册，合法形态以 ADR-0049 例外清单为准） |
| taste:allow-native-button | `<!-- taste:allow-native-button <理由> -->`（与违规同行或上一行） | `grep -rn "taste:allow-native-button" packages` | `taste-lint/rules/no-native-html-elements.mjs` | 原生表单元素的合法例外：HTML 禁 button 嵌套场景（列表项内悬浮 icon 钮不可入 Button 内层，DirSelectPopover 首例） |

非项目自建的通用豁免形态（工具标准，不另行盘点）：`eslint-disable` / `eslint-disable-next-line` / `eslint-disable-line`（ESLint 消费，项目规则禁用其绕过检查——见「Lint / Hooks 原则」）；`@ts-expect-error`（tsc 消费）。脚本内的豁免登记表（非注释标记形态）：`scripts/check-doc-symbol-drift.mjs` 的 `PATH_REF_EXEMPT` / `COMMENT_DOC_REF_EXEMPT`（文档路径引用豁免，逐条附理由）；`.githooks/check_path_ref_drift.py` 的 `PATH_REF_EXEMPT`（被删除/移动路径的残留引用豁免，逐条附理由）；`.githooks/check-test-blind-wait.mjs` 的 `BLIND_WAIT_EXEMPT`（测试盲等形态检查的文件级豁免登记表——文件路径为 key、逐条附理由，仅限条件轮询间隔 / 被静态分析的 fixture 字符串等形态性误报，pre-commit 消费；规则正反例见 docs/TEST-STRATEGY.md「异步等待写法」节）；`.githooks/check_edge_fade_scope.mjs` 的 `ALLOWLIST`（EdgeFade 渐焦遮罩消费范围白名单——仅对话流及同族场景可用，唯一挂载点 MessageStream.vue，2026-10-21 用户裁决；新增条目须附裁决理由）。

豁免标记的定期复核机制不做（2026-10-04 裁决：由用户人工处理）；oe-exempt 的 wip/test 类目自带过期日期，过期即由检查自动恢复拦截，不依赖复核。
