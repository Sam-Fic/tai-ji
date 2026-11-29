# 事实核查文档：自动升级兼容性判定机制（D1 初稿，只登记不核实）

本文是 D1 草稿：环境盘点四行原样搬运（来源 04 文件）；论据三分类表从来源 02 文件搬运并按标记预填分类（【精确】→ 事实 + 证据；【近似】→ 事实 + 「行号近似，D2 须精确定位」；【推断】→ 推断并登记未核实风险）；草稿新引入、02 文件没有的论据一律填推断并登记风险。分类升级与证据粘贴是 D2 的工作（ground.md D2 契约：打开 文件:行号 粘贴原文复核）。

## 环境盘点

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | 根 `package.json:19` `test:small`（pnpm filter 全量入口，含 `packages/shared` / `packages/extension-protocol` / `packages/pi-rpc` / `packages/session-delivery`——本任务契约面所在包）；全量分档 `package.json:18` `test:all`。本运行 `testCommand` 已配 filter 形态（`.tree-plant/independent-update.json`）。红线：vitest 从子包目录运行，`TAIJI_SKIP_REAL_PI=1`（AGENTS.md:127） | package.json:19、package.json:18、AGENTS.md:127 |
| 类型检查入口 | 各包 `package.json` scripts.typecheck = `tsc --noEmit`（`packages/shared/package.json:56`、`packages/runtime/package.json:10`）；extensions 侧根 `package.json:31` `extensions:typecheck`。本运行 `typecheckCommand` 已配 filter 形态 | packages/shared/package.json:56、packages/runtime/package.json:10、package.json:31 |
| 真机验证入口 | verify-taiji 技能（`.agents/skills/verify-taiji/SKILL.md`，AGENTS.md:78「AI agent 真机验收一律走 verify-taiji 技能」）；后台启动 `TAIJI_DEV_BACKGROUND=1`、faux LLM 装配、mock pi 文件级置换。本设计不实现，case 在执行阶段才跑 | .agents/skills/verify-taiji/SKILL.md:1、AGENTS.md:78 |
| 新增测试或探针文件须登记的清单（登记清单） | ① 新 e2e 资产 → `docs/testing/e2e-map.json`（AGENTS.md:127；pre-commit `--staged` 拦截无 rule 覆盖文件；结构校验 `node scripts/validate-e2e-map.mjs`）；② 新架构约束 → `docs/constraints.json`（AGENTS.md:35；`node scripts/validate-constraints.mjs`）；③ 新增 runtime 挂载文件 → `scripts/check-domain-map.mjs` 提示（AGENTS.md:125）；④ 新测试文件形态 → `.githooks/check-test-extremes.mjs` staged 扫描（AGENTS.md:125，EXEMPT 逐条带理由）；⑤ pi 语义断言 → `docs/pi-semantics.json`（AGENTS.md:49，`check-pi-semantics.mjs` 门禁） | docs/testing/e2e-map.json:1、docs/constraints.json:1、scripts/check-domain-map.mjs:1、.githooks/check-test-extremes.mjs:1、docs/pi-semantics.json:1、AGENTS.md:35、AGENTS.md:49、AGENTS.md:125 |

## 论据三分类表

分类三值：事实（已核实，证据 = 文件:行号 或探针输出文件）、推断（合理推导未核实）、虚构（无依据臆断——写明处置并删除依赖它的方案分支）。本表当前无虚构行。A / B / C / D / E 组编号沿用来源 02 文件；X 组为草稿新引入。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| A1 | pi 由 runtime 以 stdio 三管道 spawn，非 detached | 事实 | packages/runtime/src/infra/pi/rpc-client.ts:397 | 02 标精确（spawn 调用 397–400） |
| A2 | pi rpc 模式 stdin `end` → `shutdown()` → `process.exit`；pi 1.0.0 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:639 | 02 标精确（shutdown 定义 579–595） |
| A3 | pi 持久化 message 在 `message_end` 时 `sessionManager.appendMessage` | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:738 | 02 标精确（738–750） |
| A4 | pi CLI 模式只有 text / json / rpc，无 server / socket 模式 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/cli/args.d.ts:7 | 02 标精确；行号为 D1 为引用可解析补的 grep 命中行（`export type Mode`），D2 须粘贴核对 |
| A5 | pi Bun 二进制以 `dirname(process.execPath)` 作 packageDir，theme / export-html 惰性读同目录；`PI_PACKAGE_DIR` 可覆盖 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/config.js:312 | 02 标精确（getThemesDir 330–333；env 覆盖 313–316） |
| A6 | runtime stop = SIGTERM + 立即 SIGKILL 整棵后代树 | 事实 | apps/electron/main/supervisor/process-control.ts:637 | 02 标精确（killProcessTree 定义 574） |
| A7 | 孤儿 pi 收割判据 = `--mode rpc` + `--no-extensions` + markers 命中 + ppid 为 1，SIGKILL | 事实 | packages/runtime/src/services/reap-orphan-pi.ts:1 | 02 标「精确（行号近似）」：行号近似，D2 须精确定位到文件头注 |
| A8 | 现有 reattach（restore / ensureActive / startup-reattach）全是 spawn 新 pi + switchSession 附着，无「接管已运行进程」实现 | 事实 | packages/runtime/src/services/startup-reattach.ts:1 | 02 标精确；另一出处 packages/runtime/src/infra/pi/process-manager.ts:126（createSession 为 spawn 唯一入口注） |
| A9 | subagent control socket 路径含 runtime pid：`<dataDir>/run/subagent-<pid>.sock` | 事实 | packages/runtime/src/infra/subagent-control/paths.ts:10 | 02 标精确 |
| A10 | 托管态 transport：control env 非空 → RuntimeEngineTransport；connect / hello 失败 → `engine_transport_unavailable`，不静默回退 local | 事实 | packages/subagent-core/src/execution/engine/client/engine-client.ts:268 | 02 标精确（resolveTransport 274–290） |
| A11 | 运行中进程的 bundle 被 mv 替换后进程继续（POSIX inode 语义） | 推断 | | OS 常识未在本仓核实；登记未核实风险 |
| A12 | Windows 下运行中的 exe 被锁定，NSIS 无法原地替换 | 推断 | | OS 常识未在本仓核实；登记未核实风险 |
| B1 | mac 升级脚本 S3 `mv $APP → $APP.old`、S4 `mv $APP.new → $APP`，整 bundle 换名 | 事实 | apps/electron/main/update/updater-script.ts:309 | 02 标精确（S4 在 324） |
| B2 | 脚本等父 PID 退出：`while kill -0 $PARENT_PID; do sleep 0.5; done`，无上限 | 事实 | apps/electron/main/update/updater-script.ts:247 | 02 标精确（247–249） |
| B3 | pi 二进制与 builtin extensions 在 bundle 内（extraResources） | 事实 | apps/electron/electron-builder.yml:63 | 02 标精确（extensions 70–80） |
| B4 | 现行 manifest = `{ version, releasedAt, assets: { file: { sha256, size } } }` | 事实 | scripts/generate-manifest.sh:87 | 02 标「精确（行号近似）」：行号近似，D2 须精确定位；D1 为引用可解析补了 assets 组装行 |
| B5 | manifest 按资产名 `manifest.json` 解析直链；注释明确禁用 `releases/latest/download` 别名（latest 前移竞态） | 事实 | apps/electron/main/update/release-sources.ts:309 | 02 标精确（309–316） |
| B6 | `installUpdate` 返回 `triggerRestart` → handler 调 `app.quit` | 事实 | apps/electron/main/update/orchestrator.ts:464 | 02 标精确（handleScriptRef 536） |
| B7 | 单实例锁 `requestSingleInstanceLock` | 事实 | apps/electron/main/main.ts:216 | 02 标精确 |
| C1 | `@zhushanwen/extension-protocol` 与 `@zhushanwen/session-delivery` 两侧都内联编译（runtime tsup noExternal；extension esbuild inline） | 事实 | packages/runtime/tsup.config.ts:70 | 02 标精确；另一出处 scripts/bundle-extensions.mjs:49 |
| C2 | extension-protocol 导出 5 个子入口；`export const` 约 57 处 | 事实 | packages/extension-protocol/package.json:9 | 02 标精确（计数为 rg 结果，D2 复跑计数） |
| C3 | 三个通知 customType 常量在单源（WORKFLOW_RESULT / SUBAGENT_BG_NOTIFY / SUBAGENT_DIRECTIVE） | 事实 | packages/extension-protocol/src/extensions/subagent-notify/custom-types.ts:1 | 02 标精确 |
| C4 | `COMPLETE_NOTIFY_CUSTOM_TYPES` 含裸字面量 `'managed-session-notify'`，注释自承「暂未入 extension-protocol 词表」 | 事实 | packages/shared/src/message.ts:36 | 02 标精确（注释在 31） |
| C5 | `parseBgNotifyDetails` 是 bg-notify 唯一解析点；`asBgNotifyStatus` 为 `===` 链，值域 done / failed / cancelled / closed / running；可选字段 writer 表含 `result` 为 string | 事实 | packages/shared/src/message.ts:419 | 02 标近似：行号近似，D2 须精确定位（status 链 448–449；writer 表 493–502） |
| C6 | `apply-entry.ts` 按 customType 做 display 覆写：`COMPLETE_NOTIFY_CUSTOM_TYPES.has(entry.customType)`；未知 entry 类型 default no-op | 事实 | packages/core/src/domain/chat/apply-entry.ts:586 | 02 标精确；另一出处 packages/core/src/domain/chat/apply-entry.ts:785 |
| C7 | W18 失效信号按 customType 集合触发；快速路径对 delta 帧纯转发 | 事实 | packages/runtime/src/services/session/event-interpreter.ts:534 | 02 标精确（另一行 682） |
| C8 | bg-notify 渲染：`outcome` 缺失时 `deriveOutcome(status, error)` 兜底；注释记录过「终态 status 恒 closed → 失败通知画绿勾」的历史 bug | 事实 | extensions/universal/subagent-workflow/src/interface/gui/bg-notify-render.ts:72 | 02 标精确（220–222） |
| C9 | notify-summary 去重键 = `BgNotifyRecord.id`（轮终 key `id:round` 的 id 部分） | 事实 | packages/core/src/domain/chat/notify-summary.ts:44 | 02 标近似：行号近似，D2 须精确定位（44–48） |
| C10 | canvas marker 常量：`CANVAS_MARKER`、`CANVAS_ACTIONS`（16）、`CANVAS_MARKER_ACTIONS`（+enter） | 事实 | packages/extension-protocol/src/extensions/canvas/marker.ts:1 | 02 标精确 |
| C11 | `BACKGROUND_TASK_REGISTRY_VERSION = 1`；读侧 version 不匹配按损坏返回 undefined | 事实 | packages/extension-protocol/src/background-task.ts:41 | 02 标精确；另一出处 packages/extension-protocol/src/background-task-registry-file.ts:64 |
| C12 | engine 协议 `ENGINE_PROTOCOL_VERSION = 1`，core 支持 `[1,2)`；control 帧 `SUBAGENT_CONTROL_VERSION = 1` | 事实 | packages/subagent-engine-sdk/src/protocol/engine-protocol.ts:78 | 02 标「精确（行号近似）」：行号近似，D2 须精确定位；D1 为引用可解析补了 grep 命中行；另一出处 packages/subagent-engine-sdk/src/protocol/control-protocol.ts:22 |
| C13 | ADR-0145 演进政策：additive 不 bump；未知成员宽容语义四行（未知 event no-op / 未知 method 回 error / 未知 host 通道回 unsupported / 未知可选键 advisory） | 事实 | docs/adr/decisions.md:854 | 02 标精确（段落级） |
| C14 | pi 词汇合法持有点清单（ADR-0126）：`infra/pi/**` + `session-delivery-registry.ts` + `pi-rpc/**` + `pi-subagent-cli/**`；机器检查 `.githooks/check_pi_type_leak.py` | 事实 | .githooks/check_pi_type_leak.py:1 | 02 标精确；另一出处 docs/adr/decisions.md:68 |
| C15 | `docs/pi-semantics.json` 101 条（61 probe / 40 observe），`verifiedWith` = pi 版本；`scripts/check-pi-semantics.mjs` 做四包版本门禁 | 事实 | scripts/check-pi-semantics.mjs:13 | 02 标精确；另一出处 docs/pi-semantics.json:23；计数为 rg 结果 |
| D1 | fast-check 已有先例（纯函数不变量） | 事实 | extensions/universal/scheduler/src/__tests__/property.test.ts:1 | 02 标精确；另一出处 extensions/universal/goal/src/engine/__tests__/goal.test.ts:1 |
| D2 | vitest `toMatchSnapshot` 全仓零使用 | 推断 | | 02 证据形态为 rg 计数而非 文件:行号；D2 须以探针输出落运行目录后升级为事实；登记未核实风险 |
| D3 | typebox 在 extension 侧已消费；runtime 侧零消费；pi virtualModules 提供 typebox（external） | 事实 | extensions/universal/structured-output/src/tool-definition.ts:23 | 02 标精确；另一出处 scripts/bundle-extensions.mjs:91 |
| D4 | `ToolRow.vue` 直接读 `details.summary`，computed 已分离（`parsedJsonOutput`） | 事实 | packages/ui/src/features/chat/ToolRow.vue:256 | 02 标精确（404–409） |
| D5 | wire 字段锁测试已存在 | 事实 | packages/subagent-engine-sdk/src/__tests__/wire-field-locks.test.ts:36 | 02 标精确 |
| D6 | 跨侧锁测试族已存在（约 20 个 `*contract*.test.ts`） | 推断 | | 02 证据形态为 find 结果；D2 须列出文件清单后升级为事实；登记未核实风险 |
| D7 | `apply-entry` 等价性测试族（live ≡ reload） | 事实 | packages/core/src/domain/chat/__tests__/apply-entry.test.ts:1 | 02 标精确（同族 -merged / -error-replay / -model-switch） |
| D8 | chaos 重放先例 | 事实 | packages/runtime/src/__tests__/equivalence/w18-record-entry-chaos.test.ts:1 | 02 标精确 |
| D9 | 路径公式对拍检查 | 事实 | scripts/check-artifact-dir-formula-sync.mjs:3 | 02 标精确（文件存在） |
| D10 | e2e 视觉基线 `maxDiffPixelRatio: 0.01` | 事实 | e2e/visual-baselines/README.md:1 | 02 标精确 |
| E1 | 根 `.tree-plant.json` 已被 chat-flow 任务占用（docsDir `docs/chat-flow`，无 subagentRoles） | 事实 | .tree-plant.json:1 | 02 标精确；本运行用具名配置 `.tree-plant/independent-update.json` 规避 |
| E2 | `docs/design.md` 是项目设计系统文档（非 tree-plant 产物），与 tree-plant 缺省 docsDir 相撞 | 事实 | docs/DESIGN.md:1 | 02 标精确；本运行 docsDir 为 `docs/independent-update` 规避 |
| E3 | 项目惯例：tree-plant 产物曾以 `docs/tp-*.md` 前缀落盘 | 事实 | docs/tp-design.md:1 | 02 标精确 |
| E4 | `.run/` 已 gitignore | 推断 | | 证据 `.gitignore` 第 164–165 行：文件无扩展名，root 门禁的引用解析器不认，D2 粘贴原文后升级为事实；登记未核实风险 |
| X1 | `typescript` 编译器 API、`@vue/compiler-sfc`、`tsx`、`fast-check` 均在根 node_modules（hoisted），判定器可零新依赖实现 AST 指纹与 TS 读侧加载 | 推断 | | D1 草稿新引入；D2 核存在性、版本与 hoist 形态（`node-linker=hoisted`）；登记未核实风险 |
| X2 | `apps/electron` 依赖 `@taiji/shared`（workspace:*），`compat` 字段类型放 shared 可被 main 直接 import | 推断 | | D1 草稿新引入；D2 核 apps/electron/package.json 依赖行 |
| X3 | release tag（`v*`）在 GitHub 仓受保护，PR 不能改写已发布 tag 指向的对象 | 推断 | | D1 草稿新引入；保护范围不可改写的前提，D2 核仓库 tag 保护与 release 流程（gh api） |
| X4 | release.yml 在「Merge platform manifests」之后、创建 Release 之前有可插入判定步骤的位置，且 job 的 checkout 带足够 git 历史与 tag（fetch-depth 0 + tags） | 推断 | | D1 草稿新引入；D2 核 .github/workflows/release.yml 的 actions/checkout 配置 |
| X5 | 升级退出点 = gateway update-handlers 的 install handler 中 `setImmediate(() => app.quit())`；orchestrator 纯逻辑不调 quit，分支选择可插在 installUpdate 返回之后 | 推断 | | D1 草稿新引入（D1 读过 apps/electron/main/gateway/update-handlers.ts:520）；D2 须粘贴核对 |
| X6 | `LatestReleaseInfo`（shared）经 main → preload → renderer 透传，`compat` 可随之到达 renderer；`UpdateInstallResult.triggerRestart` 为 install 响应字段 | 推断 | | D1 草稿新引入（D1 读过 packages/shared/src/update.ts:24 与 :107）；D2 须粘贴核对并核 preload 透传链 |
| X7 | `check_pi_type_leak.py` 扫描范围不含 `scripts/`，判定器不在 pi 词汇机器检查范围；设计仍要求判定器零 pi 词汇字面（B-C5） | 推断 | | D1 草稿新引入（D1 读过文件头注）；D2 须粘贴核对 |
| X8 | `tsx` 可在 Node 直接加载 `packages/shared/src/message.ts` 等纯 TS 读侧模块（无 Electron 依赖），回放 harness 可行 | 推断 | | D1 草稿新引入；D2 跑最小探针（加载 parseBgNotifyDetails 并解析一条样本，输出落运行目录） |
| X9 | 用户跳版本升级（from ≠ 上一 tag）是真实场景，manifest 需多 from 条目 | 推断 | | D1 草稿新引入；D2 核 update check 按 latest 评估而非逐版本链 |
| X10 | CI runner 可 fetch 全历史 tag 并建 worktree（多 from 窗口与候选 C 的前提） | 推断 | | D1 草稿新引入；D2 核 release.yml / ci.yml 的 checkout 配置 |
| X11 | 真实 session jsonl 语料可从开发树（`~/.taiji-dev`）脱敏采样，不触 prod 数据 | 推断 | | D1 草稿新引入；D2 核开发树 ext-sessions 布局与样本可得性 |
| X12 | bg-notify 读侧（`parseBgNotifyDetails`）对未知键的实际行为 = 透传（ADR-0145「未知可选键 advisory」在该读侧成立），T2「旧读侧容忍」的指纹判据可成立 | 推断 | | D1 草稿新引入；D2 读 419–502 行确认未知键处理；若读侧实际拒绝未知键，T2 规则须改为按 payload 枚举容忍形态 |
| X13 | renderer 升级确认对话框在 `UpdateButton.vue`（restartInstall / confirmInstall / installLater / installNow 四个 i18n key），双语文案走 i18n locale | 推断 | | D1 草稿新引入（D1 读过 packages/renderer/src/components/sidebar/UpdateButton.vue:150）；D2 须粘贴核对 |

## 外部接口核实表

每行 = 将用到的一个宿主接口：形态（调用形态与语义，含设计依赖的字段）、依据（真实源码 文件:行号，D2 须粘贴原文）、覆盖 case。

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| manifest.json 结构与 release 合并步骤 | `{ version, releasedAt, assets }`；三平台 manifest 由 jq 合并为一份；compat 键在合并后追加 | scripts/generate-manifest.sh:87, .github/workflows/release.yml:151 | B-C2,T15 |
| manifest 直链解析 | main 按资产名 `manifest.json` 取 browser_download_url（by-tag 对齐）；compat 随 manifest 到达 main | apps/electron/main/update/release-sources.ts:312 | B-D4 |
| `LatestReleaseInfo`（shared 类型，main → preload → renderer） | 新增可选 `compat?: { level, decision, reasons }`；renderer 对话框读 `latestRelease.compat.decision` | packages/shared/src/update.ts:24 | B-D1,B-D3,B-D5 |
| `UpdateInstallResult.triggerRestart` | install 响应字段；handler 据此调 `app.quit` | packages/shared/src/update.ts:107 | B-D2 |
| main install handler 退出点 | `triggerRestart` 为 true 后 `setImmediate(() => app.quit())`；分支选择插在 installUpdate 返回之后、quit 之前 | apps/electron/main/gateway/update-handlers.ts:520 | B-D1,B-D2,B-D3,B-D6 |
| orchestrator `handleScriptRef` | 返回 `{ triggerRestart: true }`；纯逻辑不调 quit；本设计禁改其签名 | apps/electron/main/update/orchestrator.ts:536 | B-D6 |
| renderer 确认重启 Dialog（restartInstall / confirmInstall / installLater / installNow） | 按 `compat.decision` 选文案与按钮；非兼容变体新增 testid `update-confirm-incompatible`、`update-postpone` | packages/renderer/src/components/sidebar/UpdateButton.vue:150 | B-D1,B-D3 |
| i18n locale 对账脚本 | zh-CN / en-US key 集合对齐（新增 key 双侧同补） | .githooks/check_i18n_locale_sync.py:1 | B-D7 |
| bg-notify 读侧 `parseBgNotifyDetails`（唯一解析点） | 回放 harness 以 tsx 加载；版本化解释器首个登记对象（`details.$v` 分派落点） | packages/shared/src/message.ts:419 | B-R1,B-R2,B-R4 |
| `asBgNotifyStatus` `===` 链（值域 done / failed / cancelled / closed / running） | L0′ 校验形态指纹对象；改动 1 fixture 镜像 | packages/shared/src/message.ts:448 | T3,B-R1 |
| `COMPLETE_NOTIFY_CUSTOM_TYPES` 裸字面量 | L0 全量 AST 扫描对象（单源外）；改动 4 fixture 镜像 | packages/shared/src/message.ts:36 | T4,T11 |
| `apply-entry` customType 分派（default no-op） | L1 回放读者之一；未知 entry 类型的行为基准 | packages/core/src/domain/chat/apply-entry.ts:586 | B-R2,B-R5 |
| bg-notify 渲染 `deriveOutcome` 兜底 | L1′ 渲染派生快照对象；改动 5 fixture 镜像 | extensions/universal/subagent-workflow/src/interface/gui/bg-notify-render.ts:72 | B-R3,B-R4 |
| notify-summary 去重键 `NotifyRecordEntry.key` | 改动 6 fixture 镜像；L1 回放输出含 summary | packages/core/src/domain/chat/notify-summary.ts:46 | B-R5 |
| delivery-port outbox（`deliveryId` 判重键） | 改动 8 fixture 镜像；F3 共享文件面条目；ack 判重键性质测试落点 | extensions/shared/delivery-port/src/delivery-port.ts:1 | T7,B-P4 |
| W18 失效触发集合（event-interpreter） | 改动 7 fixture 镜像；W18 触发集合性质测试落点 | packages/runtime/src/services/session/event-interpreter.ts:534 | T9,B-P2 |
| control 协议 `engine_open`（launch / rootSessionId / parentRecordId? / depth?） | 改动 9 fixture 镜像；L5 wire-field-locks 证据对象 | packages/subagent-engine-sdk/src/protocol/control-protocol.ts:22 | B-P3 |
| wire-field-locks 测试 | L5 证据来源（junit 结果 → 证据文件 `locks` 字段） | packages/subagent-engine-sdk/src/__tests__/wire-field-locks.test.ts:36 | B-P3 |
| `ENGINE_PROTOCOL_VERSION = 1`（core 支持 `[1,2)`） | 协议版本面：additive 不 bump 政策的对象 | packages/subagent-engine-sdk/src/protocol/engine-protocol.ts:78 | B-P3 |
| `BACKGROUND_TASK_REGISTRY_VERSION = 1` 与读侧损坏语义 | F3 共享文件版本字段示例（登记表 roots 的条目样例） | packages/extension-protocol/src/background-task.ts:41 | T10 |
| ADR-0145 演进政策（additive 不 bump；未知成员宽容四行） | T2 规则「旧读侧容忍有证据」的政策依据 | docs/adr/decisions.md:854 | B-R4,B-C2 |
| pi-semantics `verifiedWith` 与四包版本门禁 | F4 面判定输入（verifiedWith 变化 ⇒ T1） | scripts/check-pi-semantics.mjs:13, docs/pi-semantics.json:23 | T13 |
| 路径公式对拍检查 | F5 面证据来源（`formulaSync` 字段） | scripts/check-artifact-dir-formula-sync.mjs:3 | T14 |
| pi 词汇合法持有点（ADR-0126）与机器检查范围 | 判定器零 pi 词汇；F1 词表由 `packages/pi-rpc/src/` 合法持有点派生 | docs/adr/decisions.md:68, .githooks/check_pi_type_leak.py:1, packages/pi-rpc/src/frame.ts:1 | B-C5 |
| ADR-0190 时间阈值判死禁令 | 复核等待无墙钟；判定器零 setTimeout / setInterval 分支决策 | docs/adr/decisions.md:1318 | B-C5,B-C1 |
| fast-check 性质测试先例 | L4 性质测试写法参照（纯函数不变量） | extensions/universal/scheduler/src/__tests__/property.test.ts:1 | B-P1,B-P2,B-P4 |
| pi RPC 退出语义（stdin end → shutdown） | 执行层契约约束（stdin 持有者）的依据；接缝默认回落的理由 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:639 | B-D6 |
| 单实例锁 `requestSingleInstanceLock` | 升级处置单写者（适用性表 ② 的证据） | apps/electron/main/main.ts:216 | B-D2 |

## 未核实风险

保留为推断的论据逐条登记（编号 / 风险一句话 / 触发条件）；finish 时进结束报告。

- A11：若 mac 上 `.old` 换名后运行中 pi 的惰性读取（theme / export-html）失败，兼容支资源可读性约束须升级为执行层硬需求——触发条件：执行层立项做接回演练时 theme 加载报错。
- A12：若 Windows 运行中 exe 实际可被替换（NSIS 特殊处理），兼容支能力表可对 Windows 开放——触发条件：执行层在 Windows 实测替换成功。
- E4：若 `.run/` 实际未被 gitignore，运行产物会进 git 状态污染范围核对——触发条件：D2 粘贴 `.gitignore` 原文无 `.run/` 条目。
- D2：若全仓实际存在 `toMatchSnapshot` 使用，L1′ 快照形态须与既有用法对齐——触发条件：D2 复跑 rg 命中数非零。
- D6：若跨侧锁测试族实际不足 20 个，L5 证据来源须逐文件登记而非按族消费——触发条件：D2 列出的文件清单与计数不符。
- X1：若任一依赖未 hoist 到根或版本不含所需 API，判定器须改用包级依赖或换实现——触发条件：D2 核出的路径缺失或 API 不存在。
- X2：若 `apps/electron` 不依赖 `@taiji/shared`，`compat` 类型须另放 main 本地类型并双写——触发条件：D2 在 apps/electron/package.json 找不到该依赖。
- X3：若 release tag 可被 force-push，保护范围「取自 tag 对象」不可改写性不成立，须改为取 GitHub Release 资产中已发布的 manifest 或 commit SHA 锚定——触发条件：D2 核出 tag 无保护或历史上有 tag 被改写。
- X4：若 release.yml 的 checkout 浅克隆且无 tag，多 from 窗口判定拿不到历史 tag 对象，须在该步骤前加 fetch-tags——触发条件：D2 核出 fetch-depth 非 0 或未 fetch tags。
- X5：若 install handler 在 `triggerRestart` 为 true 后还有其他副作用（如清 preloaded）需在分支选择前完成，接缝位置须后移——触发条件：D2 粘贴的函数体显示 quit 前有必须保留的步骤。
- X6：若 preload 未透传 `LatestReleaseInfo` 全字段（白名单透传），`compat` 须加进 preload 签名——触发条件：D2 核 preload 透传链发现字段裁剪。
- X7：若 pi 词汇检查范围已含 `scripts/`，判定器引用 pi 事件名会被 pre-commit 拦，须走登记——触发条件：D2 粘贴的扫描范围表含 scripts。
- X8：若 `packages/shared/src/message.ts` 有 Electron / DOM 依赖导致 tsx 加载失败，回放 harness 须改走 vitest 之外的构建产物——触发条件：D2 最小探针加载报错。
- X9：若 update check 实际只允许逐版本升级，多 from 窗口可缩为 N=1——触发条件：D2 核出 checker 拒绝跨版本。
- X10：若 CI runner 无法 fetch 历史 tag，多 from 窗口与候选 C 均不可行，须回退 N=1——触发条件：D2 核 checkout 配置为浅克隆。
- X11：若开发树无可用的 bg-notify / workflow result 真实样本，语料只能来自写侧单测 fixture 产出——触发条件：D2 在开发树找不到含目标 customType 的 jsonl。
- X12：若 `parseBgNotifyDetails` 实际拒绝未知键（返回 null），T2 的「旧读侧容忍」判据须改为逐 payload 登记容忍形态，且 bg-notify 的 additive 变更一律降 T3——触发条件：D2 读出未知键处理为拒绝。
- X13：若确认对话框不在 `UpdateButton.vue` 而在 composable 内（`use-app-update-actions.ts`），对话框分支文案落点须改——触发条件：D2 核出 Dialog 模板不在该组件。
