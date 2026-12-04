# 事实核查文档

## 环境盘点

<!-- 扎根第 0 步（宿主亲自做）：读任务仓的 AGENTS.md、开发工作流文档、提交前钩子、既有验证技能，产出四行。
     规则：测试与类型检查命令缺省取项目入口；case 命令优先调用项目既有验证入口，不叠第二套门禁。
     「登记清单」写新增测试或探针文件必须登记的清单文件路径（如 e2e 映射表）——该文件在 root 时自动计入任务根，
     改动它不算越界；没有这类约束写「无——理由」。确实没有某入口时写「无——理由」，占位值（无/—/待定）不通过 gate。 -->

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | 运行目录任务配置 testCommand（受影响 6 包 vitest 子集；全量 `pnpm test` = scripts/run-daily-tests.mjs，package.json scripts） | 运行目录任务配置（gitignore 不入库，字段以配置为准）；package.json scripts；六包 vitest.config.ts 防线挂载与目标路径存在性（核实存档簇 2 E-1） |
| 类型检查入口 | 各包 typecheck script（tsc/vue-tsc）+ `pnpm extensions:typecheck` | 各包 package.json typecheck 字段；根 package.json extensions:typecheck script |
| 真机验证入口 | verify-taiji 技能（AGENTS.md 钦定唯一真机验收入口：doctor 体检、faux LLM 装配、隔离数据目录、scenario runner；实体经 workspace symlink 挂载、gitignore 不入库）；case 命令经其 runner 以显式路径驱动仓内 scenario（决策 K4：runner 接受任意 scenario 路径，resolveScenarioPath 三入口 path.resolve，:64-75） | AGENTS.md「前端调试」节；runner 形态逐行核实 = 核实存档簇 2 E-3/E-12 |
| 登记清单 | docs/testing/e2e-map.json 和 docs/testing/domain-slices/provider.json （pre-commit 防漏登记拦截：scripts/provider-instances/ 聚合 ≥2 资产即成资产族之家；路径写裸形态供环境盘点解析器捡出，反引号会导致 autoRoot 匹配失败；domain-slices 为测试-域登记 SSOT，pi-files-hygiene 枝单测登记行所在，r2 修订扩入） | docs/testing/e2e-map.json _meta.check；AGENTS.md「e2e 资产归宿纪律」节 |

## 论据三分类表

分类三值：**事实**（已核实，证据=文件:行号 或探针输出）、**推断**（合理推导未核实）、**虚构**（无依据臆断——写明处置并删除依赖它的方案分支）。
纪律：最终设计只准建立在事实上；推断须升级为事实或进「未核实风险」；虚构写明处置。
同一出处的相邻行，证据列可写「出处同上一行」继承上一行的引用。
多仓任务证据用别名引用：`@别名/路径:行号`（运行配置 `evidenceRoots` 字段配置别名 → 仓库相对根），核实与文档引用检查按别名解析。

**D2 定稿（三簇核实后）**：分类列已按三簇报告落定三值；file:line 断言经读源码贴原文行 / Node 直连探针复核
（pi 语义权威源 = npm 实装版 @earendil-works/pi-coding-agent@1.0.0 与 @earendil-works/pi-ai@1.0.0，编译 dist 为准）。
编号沿用上游登记（F1-F8 / N1-N7 / R-a-R-f），D1b 新断言 N8-N22，D2 新发现续编 C1-x（簇 1 外部接口）/
C2-x（簇 2 环境）/ C3-x（簇 3 方案前提）。**虚构 0 条**（三簇一致）；初稿 2 处表述不精确已修正（模型条目必备字段
分层、refresh 后注册保留行号归属）；初稿建议与簇结论冲突 1 处（resolver 第三源位次，按簇 1 定稿）；簇间无冲突。
三簇报告全文与缺口闭合对账见文末「核实记录」节。

| 簇 | 编号 | 论据 | 分类 | 证据 | case |
|---|---|---|---|---|---|
| ② 环境 | N4 | 运行配置：caseConcurrency=1、caseTimeoutMs=600000、testTimeoutMs=900000、docsDir=docs/provider-instances、testCommand/typecheckCommand 圈定 6 包（六包 name/test script/vitest 防线齐备；@taiji/frontend 实体目录 = packages/renderer，按包名 filter 解析不受影响） | 事实 | 运行目录任务配置字段（gitignore 不入库）；六包 package.json 与 vitest.config.ts（核实存档簇 2 E-1/E-8/C2-06） | — |
| ② 环境 | N5 | 编译期快照 providerCount=43、totalModels=1546；`taijiExtra: true` 与 `"id": "opendesign"` 均在快照（opendesign 14 模型，全快照唯一 taijiExtra 条目） | 事实 | packages/runtime/src/generated/builtin-providers.json:5-6,43046（核实存档簇 2 E-9、簇 3 C3-6） | B1 |
| ② 环境 | F6 | 快照完备性：1546 模型 `api` 全有；`baseUrl` 缺 44 条（全在 azure-openai-responses，该 provider 本就必须用户填 endpoint）；maxTokens/cost 无 null | 推断 | 上游会话分析（运行目录存档）§F6 实测采信，D2 未逐条复核；pi 侧等价命题（内置目录全字段）已由簇 1 探针证实（getBuiltinModels anthropic 16 模型 keys 全集）；T2 断言已改写为「api/baseUrl 必达 + getBuiltinModels 全字段天然满足」，不依赖本行计数 | T2 |
| ② 环境 | AG-1 | 时间阈值判死/等待机制禁令（ADR-0190，最高优先级）：禁止一切「等待 N 时间就做判死/终止/放弃决策」的机制；保留白名单五种形态；新增时间决策代码先对照白名单 | 事实 | 根 AGENTS.md「时间阈值判死/等待机制禁令」段； docs/adr/decisions.md:1325 起（ADR-0190，在库核实） | — |
| ② 环境 | AG-2 | 事实驱动原则体系（ADR-0122）：状态判定来源严格递减（同步查询 > 确定性事件 > 禁止时间推测）；禁止监视存储模拟实时（tail/watch/轮询表）；推管即时拉管正确 | 事实 | 根 AGENTS.md「事实驱动原则体系」段； docs/adr/decisions.md:641 起（ADR-0122，在库核实） | — |
| ② 环境 | AG-3 | C-ext-32：模型可见性投喂单点 = provider-live-sync catalog-bridge；禁止其他扩展新开 registerProvider/registerNativeProvider/registerVirtualModel 常驻注入；机器检查 = check_register_allowlist.py 包粒度白名单（provider-live-sync 与 provider-aggregation 两包） | 事实 | docs/constraints.json:3392 起（C-ext-32）； .githooks/check_register_allowlist.py:5-8； .githooks/check_register_allowlist.py:66-70； .githooks/check_register_allowlist.py:78（核实存档簇 3 E 组） | L3 |
| ② 环境 | AG-4 | e2e 资产归宿纪律：每条 e2e 资产必居三态之一；防漏登记门禁 = pre-commit 对 watched root 内无 rule 覆盖文件拒绝提交（watched roots 含「同一目录聚合 ≥2 asset 的资产族之家」）；scripts/provider-instances/（12 scenario + 2 探针）落库即触发登记义务 | 事实 | docs/testing/e2e-map.json `_meta.check` 段； .githooks/install-hooks.sh:2637-2687； scripts/select-affected-e2e.mjs:24； scripts/select-affected-e2e.mjs:33（核实存档簇 2 E-4） | — |
| ② 环境 | AG-5 | `.agents` 整体不入 git 跟踪（实体在 workspace 根、worktree symlink 共享）——skill 目录不能承载入库资产，case 资产必须落仓内（决策 K4 依据） | 事实 | .gitignore:157；worktree `.agents` symlink；git ls-files 空（核实存档簇 2 E-5）；docs/adr/decisions.md ADR-0086 | — |
| ② 环境 | N20 | zcode-provider-sync：pi 的 zai-coding-cn 不映射条目进 zcode（豁免先例）；其余 provider 1:1 完全原样映射（id、模型清单直传）；映射输入源 = models.json（readModels） | 事实 | packages/runtime/src/services/zcode-provider-sync.ts:134（TRANSLATION_CHANNEL_PROVIDER_IDS 豁免）、:380-398,613-621（映射输入源与凭据通道） | B3 |
| ② 环境 | N21 | 默认模型 auto-fix 机制落点：findValidDefaultModel 主路径裁定（实例 id 无 models.json 条目时落 warn + fallback 重选 wasFixed:true）+ getDefaultModel 写回 settings.json 的 face 面 | 事实 | packages/runtime/src/infra/pi/pi-provider-store.ts:530-576（findValidDefaultModel 主函数）、:581-593（getDefaultModel auto-fix 写回）；:422 为 adjudicateOverrideDefault 注释行（核实存档簇 1 F-1 建议 3） | T5 |
| ③ 前提 | P-a | 存储单源可达：pi 进程对 provider-instances.json 零写路径的构造形态有先例——扩展读侧入口按 `TAIJI_AGENT_DATA_DIR` 缺失即零文件访问零注册（R1 形态） | 推断 | extensions/universal/provider-live-sync/src/catalog-bridge.ts:28-29（D1 登记行号，三簇未逐行复核——遗留未核项；存储单源构造保证不依赖该先例，L3 断言为本任务自建静态扫描） | L3、T2 |
| ③ 前提 | P-b | 单点注册可承载第二职责：catalog-bridge 已具备工厂期注册（D1）+ session_start 对账（reconcile）+ refreshModels 钩子（D5）三机制，实例注册并入不新增挂点 | 事实 | extensions/universal/provider-live-sync/src/catalog-bridge.ts:1-27（头注释三机制段）； extensions/universal/provider-live-sync/src/index.ts:113-118（reconcile 挂点）（核实存档簇 2 E-7、簇 3 F-5） | T2、T6 |
| ③ 前提 | P-c | 凭据注入前提：无 stored credential（auth.json 无该 id 条目）时注册参数 apiKey 生效（字面量 / `$ENV` / `!command`）；stored 优先规则 = R-a 守卫的必要性来源 | 事实 | node_modules/@earendil-works/pi-ai/dist/auth/resolve.js:4-9； node_modules/@earendil-works/pi-ai/dist/auth/resolve.js:17-38； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:208-210； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:227-294 | T2、T4 |
| ③ 前提 | P-d | 实例 id 占用判定三源口径（D-3 落地推导）：占用 = 实例清单 ∪ auth.json keys ∪ models.json keys 任一命中 → 新建递增序号 id（`${baseId}-<n>`，已裁决：强制递增序号、不允许自定义后缀；未占用沿用 base id——创建时由 runtime 侧自动判定，前端不重复判定）；三源均为按 id 的 Record；第四源不需要（settings.json 三字段是引用态非身份态，悬空引用有 auto-fix 与删除链清理收敛） | 事实 | packages/runtime/src/services/auth/auth-storage.ts:112； packages/runtime/src/services/auth/auth-storage.ts:139-147； packages/runtime/src/services/auth/auth-storage.ts:182-185（listCredentialIds）； packages/runtime/src/infra/pi/pi-provider-store.ts:209-211（getProviderNames）； 实例清单 = 新文件（provider-instances.json 现状不存在，grep 零命中）； packages/runtime/src/infra/pi/pi-settings-store.ts:77-80（引用态判定，核实存档簇 3 C 组/C3-5） | T3、B2 |
| ③ 前提 | P-e | 模型源两路前提：pi 内置 = getBuiltinModels 动态；附加段 = 模板快照（seedTaijiExtraInstanceModels 播种 + provider-extra-model-sync 刷新先例）；快照⊕远程元数据合并式未逐行核、播种与刷新两落点已核 | 事实 | extensions/shared/llm-shared/src/catalog-overlay.ts:17； packages/runtime/src/services/provider-config-helper.ts:1635-1656； packages/runtime/src/services/provider-config-helper.ts:1692（播种）； packages/runtime/src/services/provider-extra-model-sync.ts:36； packages/runtime/src/services/provider-extra-model-sync.ts:91（刷新）（核实存档簇 3 P-e/F-4） | B1 |
| ③ 前提 | F1 | provider id 是全链身份键：models.json = Record(id, ProviderConfig)、auth.json = Record(id, Credential)（set 单槽覆盖）、extras 键 = id、enabledModels pattern = `<id>/*`、defaultModel = `<id>/<model>`、路由端点 = (id, model)、model ref 按首个 `/` 切 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/model-config.js:84； packages/runtime/src/services/auth/auth-storage.ts:112； packages/runtime/src/services/auth/auth-storage.ts:139-147； packages/runtime/src/services/provider-extras-store.ts:32-34； packages/runtime/src/infra/pi/pi-enabled-models.ts:42-49（pattern 在 ：46）； packages/extension-protocol/src/aggregation.ts:84-86； packages/extension-protocol/src/aggregation.ts:421； packages/extension-protocol/src/aggregation.ts:450-457； node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js:83； node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js:328 | T3、T4 |
| ③ 前提 | F2 | 现状「添加两次同一 provider」= 覆盖：QuickSetup providerId 恒 = template.id、自定义新建 providerId = 显示名、setProvider 按 id upsert、catalog 凭据写 auth.json 单槽覆盖、custom 凭据写 models.json apiKey、导入路径有 duplicate skip 先例 | 事实 | packages/ui/src/features/settings/provider/use-quick-setup-form.ts:217； packages/core/src/domain/settings/provider-edit-form.ts:462（draft 初始化 ：243、必填校验 ：386）； packages/runtime/src/services/provider-config-helper.ts:1682-1683； packages/runtime/src/services/provider-config-helper.ts:1747-1748； packages/runtime/src/services/provider-config-helper.ts:863-882； packages/runtime/src/services/provider-config-helper.ts:893； packages/runtime/src/services/provider-config-helper.ts:992-1004； packages/runtime/src/services/provider-config-helper.ts:1517-1518； packages/runtime/src/services/auth/auth-storage.ts:139-147； packages/runtime/src/services/migration/provider-importer.ts:382-383 | T3 |
| ③ 前提 | F4 | 约束与既有机制：保留字 aggregation（assertNonReservedProviderId）；isCatalogProvider = 编译期快照成员判定；isTaijiExtraProvider = 快照 taijiExtra 标记 | 事实 | packages/extension-protocol/src/aggregation.ts:421（AGGREGATION_PROVIDER_ID 与校验函数）； 消费点 packages/runtime/src/services/provider-config-helper.ts:1683； packages/runtime/src/services/provider-catalog.ts:37-43； packages/runtime/src/services/provider-catalog-refresh.ts:50-61 | B2、B1 |
| ③ 前提 | F5 | OpenDesign 附加段现状：定义构建期生成（TAIJI_EXTRA_PROVIDERS 14 模型全字段完备）；执行可见性必须落 models.json 实例（pi 上游 catalog 无 opendesign）；凭据走 auth.json + env 模板；远程目录刷新对附加段跳过（404 否定信号防护） | 事实 | packages/runtime/scripts/gen-builtin-providers.mjs:290； packages/runtime/scripts/gen-builtin-providers.mjs:604-605； packages/runtime/src/services/provider-config-helper.ts:1635-1656； packages/runtime/src/services/provider-config-helper.ts:1692（播种）； packages/runtime/src/services/provider-extra-model-sync.ts:91（附加段跳过）； 快照实测 43/1546/opendesign 14 模型（核实存档簇 3 F-4/C3-6） | B1 |
| ③ 前提 | F7 | runtime 消费点清单：listProviders（catalog ∪ custom ∪ aggregation 聚合）、findValidDefaultModel/getDefaultModel auto-fix、provider-credential-resolver（auth.json → models.json）、zcode-provider-sync、model-service aggregateModels、quota 按 id + ProviderInfo 匹配、sanitizeInvalidProviders（只处理 models.json）、QuickSetup/ProviderTemplatePicker/ProviderEditBody/ProviderPage UI 族 | 事实 | packages/runtime/src/services/provider-config-helper.ts:508-549； packages/runtime/src/infra/pi/pi-provider-store.ts:530-593； packages/runtime/src/services/auth/provider-credential-resolver.ts:255-268； packages/runtime/src/services/zcode-provider-sync.ts:380-398； packages/runtime/src/services/model-service.ts:260-272； D2 全集枚举完成（35 消费点，known gap 两项闭合——核实存档簇 1 §2 消费点表） | T5、T4、B3 |
| ③ 前提 | N10 | auth.json 权限 0600 先例：OWNER_READ_WRITE_MODE = 0o600，创建/写入/chmod 全程施加 | 推断 | packages/runtime/src/services/auth/auth-storage.ts:27,76-77,88,96（D1 登记行号，三簇未逐行复核——遗留未核项；0600 决策不依赖先例，明文凭据文件 0600 是安全自明要求） | — |
| ③ 前提 | N11 | 原子写 + 跨进程锁 + 损坏隔离先例：atomicWrite（tmp+rename）恒写 version:1；统一 mkdir 锁 withFileLockAsync 单次获取，锁冲突（ELOCKED）直接抛错——不排队、不重试、不退避，交叠的写请求里未取到锁的一方零文件变更、重试归调用方；quarantineCorruptFile 隔离坏文件 | 事实 | packages/runtime/src/utils/file-lock.ts:14-15,47-49,97-98（单次获取，ELOCKED 不重试不退避）； packages/runtime/src/services/provider-extras-store.ts:9-12,254-258（atomicWrite 恒写 version:1 与 quarantine 先例；修剪轮按源码复核） | — |
| ③ 前提 | N18 | 对话流系统消息登记表 = 单一权威登记处（未登记 customType 进不了对话流，机器检查拦截）；通道三分判据 = 受众（user/agent/result） | 推断 | packages/extension-protocol/src/system-notices/registry.ts:1-10（D1 登记行号，三簇未逐行复核——遗留未核项；影响面 = design 非功能表一处措辞） | — |
| ③ 前提 | F8-B | 已排除 Route B「catalog 家族别名」：isCatalogProvider 认 base-n 别名 → 消费点语义分叉（非测试纯调用点 18 处/5 文件、引用行 26 处——凭据归属、写策略、modelStates 保留集、overlay 刷新、quota、importer），且 pi 侧对别名 id 仍无内置定义照样要物化模型——成本收益不成立 | 事实 | rg 实测口径（核实存档簇 3 §2.6/C3-9）；分叉面实体 = packages/runtime/src/services/provider-config-helper.ts:863-893（凭据归属）、provider-importer 分路、model-service/modelStates extras | — |
| ③ 前提 | F8-C | 已排除 Route C「拦截 auth.json 读 / 注入 CredentialStore」：CredentialStore 经宿主装配层构造（ModelRuntime.create options.credentials 缺省构造 DefaultAuthStorage；注入口 options.credentials 与 options.modelRuntime 仅装配层可达），扩展 API 面无注入通道；fs 猴补脆弱（ESM 绑定、revision 缓存）且与 pi OAuth refresh 写回互踩；用户 M2 提案已修正 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:78-79； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session-services.js:56-66； node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts（无 CredentialStore 注入 API）（核实存档簇 3 F-2/C3-1） | — |
| ③ 前提 | F8-A' | 已排除 Route A'「实例物化进 models.json」：可行但污染 models.json（M3 规则 1 用户原话否决）+ 模型清单静态复制维护成本；方案 1 获批后废弃 | 事实 | 上游会话分析（运行目录存档）：M3 规则 1 用户原话与 D-3 登记经核实存在（核实存档簇 3 F-6；原话锚 requirements-source 存档 19 行，裁决记录同存档 31-34 行） | L1 |
| ③ 前提 | R-a | 风险：实例 id 残留 auth.json 条目会遮蔽注入凭据——遮蔽比「stored 优先」更强：stored 存在即独占解析（类型不匹配时 return undefined 不 fallthrough）；删除链与迁移必须清 auth.json。风险面收窄：P-d 三源占用判定已在创建时挡住「id=base id 且 auth.json 已有该 key」组合，运行期残留仅来自外部手工编辑——防御性清理是纵深防御非主防线 | 事实 | node_modules/@earendil-works/pi-ai/dist/auth/resolve.js:14-39（stored 独占，不 fallthrough）； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:227-294（rawKey 仅无 stored 时消费）； packages/runtime/src/services/provider-config-helper.ts:1876-1890（cleanAuthCredential）（核实存档簇 3 D 组/C3-2/C3-7、修订 3） | T4 |
| ③ 前提 | R-b | 风险：扩展加载失败 → 全部实例从 pi 模型视图消失（models.json 路线无此问题）——需 fail-visible 呈现；实例可见性整体绑 catalog-bridge 进程（工厂期注册 = 唯一注入形态） | 事实 | extensions/universal/provider-live-sync/src/catalog-bridge.ts:1-27（职责边界段）；失败路径映射段 :28-45（核实存档簇 3 F-5） | T7 |
| ③ 前提 | R-c | 风险（已闭合）：运行中新增实例不即时生效——实装无运行中检测通道（加载时同步 + session_start reconcile + 零网络 refresh；src 零定时器；周期轮询 2026-11-05 commit 6ede17cc1 删除，ADR-0188 时间窗）；「下次会话加载生效」粒度含同 pi 进程内新会话（reconcile 是既有挂点） | 事实 | extensions/universal/provider-live-sync/src/index.ts:2,19,113-118；退役 commit 6ede17cc1（核实存档簇 1 A-10、簇 2 E-7） | T6 |
| ③ 前提 | R-d | 风险（已闭合）：providerId 消费点全集——D2 全量枚举完成：35 个消费点（runtime 24 + shared 3 + core/ui/renderer 8），判定分布 = 需改 14、自动正确或边界可接受 21；known gap 两项（settings.defaultProvider、session-model-guards）闭合 | 事实 | 核实存档簇 1 §2 消费点判定表（35 行全带 file:line 与粘贴原文，表全文 cluster1 存档 33 行起）； grep 13 组入口词全量核对 | — |
| ③ 前提 | R-e | 风险：实例与 models.json 同 id 撞名的合成优先级——extension 注册 config 覆盖 models.json config（defined 值胜出）、扩展注册 apiKey 覆盖 models.json apiKey、stored credential（auth.json）覆盖两者；实例注册走扩展路（applyExtension） | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:208-210（configuredApiKey：extension 优先）； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:171-177（applyExtension 显式清单替换/省略继承）； node_modules/@earendil-works/pi-ai/dist/auth/resolve.js:24-34（stored 短路） | B2 |
| ③ 前提 | R-f | 风险：pi 升级改 ProviderConfigInput 契约直接打在注册层——C-proc-08 门禁须扩探测项（probe 型条目 + 探针文件，承接机制在库） | 事实 | scripts/check-pi-semantics.mjs:11-16,123-149（probe/observe 分型 + verifiedWith 比对 + 四包版本一致）；docs/constraints.json C-proc-08 | — |
| ① 接口 | C1-1 | ProviderConfigInput.models 省略的继承语义仅限同 id 覆写（applyExtension 对同 id provider 做 defined-over-undefined merge，models undefined 保留 base 清单）；新 id（后缀实例，如 anthropic-2）省略 models = 0 个模型（无继承通道）——初稿「省略 = 继承 base 动态清单」对该场景的外推被实装期探针证伪；pi 官方 baseUrl-override 示例属同 id 覆写场景，不构成新 id 省略 models 的先例；base.refreshModels 优先保留（base 有钩子则实例可省）。D5 补核（实装期探针证伪外推边界，2026-12） | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js applyExtension 段（同 id merge 与新 id 零模型分叉）； extensions/universal/provider-live-sync/src/__tests__/instances-bridge-pi-runtime.test.ts（真 runtime 组合测试钉死：同 id 继承、后缀省略 models 零模型，commit 3a28c074f）； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:384； node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1397 | T2（断言语义不变）；K2 简化已采纳并按两路力学修正（design.md K2/G8 同步，commit 3a28c074f） |
| ① 接口 | C1-2 | provider-live-sync session_start reconcile 是既有挂点——「新会话生效」精确粒度 = 下次会话加载（含同 pi 进程内新会话），非必须新进程；运行中 session 保持工厂期快照不变 | 事实 | extensions/universal/provider-live-sync/src/index.ts:113-118； extensions/universal/provider-live-sync/src/catalog-bridge.ts:23-26 | T6；K1/R11 表述收窄（design.md 已同步） |
| ① 接口 | C1-3 | 实例注册失败两态：结构错 = validateExtensionProvider 注册期同步抛（flush 逐条 catch，不入注册集）；凭据缺失组合错 = compose 期 compositionErrors 不抛（实例以 base 形态在册，getError 汇聚）——两类失败面呈现通道不同。同步抛只发生在装配链 flush 与 bind 后的注册调用上：工厂期 registerProvider 只入 pending 队列不校验，桥在工厂期拿不到成败，成败判定在 session_start 对账的 bind 后确认注册 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:164-167； node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:659； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:325-330； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:357-358； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session-services.js:76-80 | T7（两态分断言）；R5 语义补强 |
| ① 接口 | C1-4 | 既有 p0 scenario「运行中热可见」断言实由 taiji 侧 model.list 聚合承载（aggregateModels(listProviders())，读自身配置源），与 provider-live-sync 无关；scenario 注释归因 stale 但断言恒可过 | 事实 | packages/runtime/src/transport/model-message-handler.ts:52-53； packages/runtime/src/services/model-service.ts:260-263 | R-c 闭合；scenario 注释归文档债（与簇 2 C2-04 同源） |
| ① 接口 | C1-5 | 「2s 轮询」stale 文案共 5 处（AGENTS.md 包描述、verify-taiji scenario 注释、scripts/verify-provider-live-sync.mjs、扩展包内 skill 文档、打包版 skill 同文） | 事实 | 根 AGENTS.md:55 等（清单见「文档债」节；核实存档簇 1 C1-5、簇 2 E-7） | —（文档债，本运行外处理） |
| ① 接口 | C1-6 | 两处「实例 id 应参与的既有判定面」：① importer 冲突跳过集 = models.json keys ∪ 实例清单 id（ConfigService.previewImportProviders / applyImportProviders 传入，preview 与 apply 两个时点同一集合；撞实例 id 记 skipped，凭据不写 auth.json——裁决与理由见 api.md 导入链挂点）；② 删除链 shared 前置含 scopedModels 残留清理（cleanScopedModelsResidue） | 事实 | packages/runtime/src/services/migration/provider-importer.ts:120（collectOccupiedIds）、:284（skipped duplicate）； packages/runtime/src/services/config-service.ts:799-812； packages/runtime/src/infra/pi/pi-provider-store.ts:209-211； packages/runtime/src/services/provider-config-helper.ts:1959-1970 | B2（导入冲突面进判定）；api.md 删除链已补 scopedModels 步 |
| ① 接口 | C1-7 | pi rawKey 语法全集 = $VAR、${VAR}、$$ 与 $! 转义对、!command；taiji resolver 同语义自展开且不执行 shell（模板解析取 `@zhushanwen/pi-rpc` 的 config-value-template 单源，对拍 pi resolve-config-value.js）——pi 无参数级禁用 → R12 创建期拒绝必要性证实；`$ENV` 模板的跨进程通路：runtime spawn pi 的出站 env 经白名单过滤，模板引用的变量须由出站 env 构建器按引用名放行才到得了 pi 子进程（只验 pi 源码的展开语义不够）；$$ 与 $! 转义对建议一期同为非法（保持「明文或 $ENV 模板」二元判定） | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1374； packages/runtime/src/services/auth/provider-credential-resolver.ts:88-90（头段） | T3（校验面生长项）；R12 断言面 |
| ① 接口 | C1-8 | 附加段目录刷新守卫只豁免精确 taijiExtra id——实例行若误标 kind='catalog' 会进刷新集落 pi.dev 404 → 「永久失效 overlay」否定信号写进缓存 | 事实 | packages/runtime/src/services/provider-catalog-refresh.ts:365-368； packages/runtime/src/services/config-service.ts:272-277 | T2（负向护栏：断言实例行 kind === 'instance'，D3 实装对齐） |
| ② 环境 | C2-01 | scripts/verify-provider-live-sync.mjs（既有 e2e 资产）为第四处漂移且疑运行级失效：等待语义锚定已退役的 2s 轮询（「等 ≤3s」「轮询命中」「change detected」断言）；文本矛盾为事实，运行级失效为推断（登记于文档债 3） | 事实 | scripts/verify-provider-live-sync.mjs:19； scripts/verify-provider-live-sync.mjs:165； scripts/verify-provider-live-sync.mjs:203（与 src 零定时器矛盾；核实存档簇 2 §2.7） | —（文档债：按 e2e 资产三态纪律裁决归宿） |
| ② 环境 | C2-02 | 扩展自带 skill 文档为第五处漂移（用户可见面，打包版同文）：description 与正文整体描述已退役的 2s 轮询语义 | 事实 | extensions/universal/provider-live-sync/skills/provider-live-sync-ext-config/SKILL.md:3,31-33,46,88,93-94 | —（文档债：随扩展发版修正） |
| ② 环境 | C2-03 | extensions/universal/provider-live-sync/src/catalog-bridge.ts:31 残留旧机制措辞（「恢复后下一拍 tick 的注册对账重建注入」）——机制本体已是 session_start 对账 + refreshModels 钩子，无 tick | 事实 | extensions/universal/provider-live-sync/src/catalog-bridge.ts:31（对照 ：12-27 现行头注释） | —（D3 实装触该文件时顺带改注释） |
| ② 环境 | C2-04 | p0 scenario「运行中热可见」证明力变化：断言对象是 taiji runtime 合成帧而非 pi 注册表——scenario 仍会通过，但不再证明「pi 侧热同步」（运行级行为未实测；合成路径本身为事实—— packages/runtime/src/services/model-service.ts:260-263，见证据列） | 推断 | packages/runtime/src/services/model-service.ts:260-263 | —（与 C1-4 同源；scenario 注释归文档债） |
| ② 环境 | C2-05 | fact-check 初稿两处行号微偏（runner 位置参数解析段实为 :64-75；快照计数在 :5-6）——本终稿已对齐 | 事实 | verify-taiji runner resolveScenarioPath 段（runner 脚本 64-75 行）； packages/runtime/src/generated/builtin-providers.json:5-6 | —（本终稿已修） |
| ② 环境 | C2-06 | @taiji/frontend 包实体目录为 packages/renderer（包名 ≠ 目录名）——pnpm --filter 按包名解析不受影响，任何按目录名写死的命令会失败 | 事实 | packages/renderer/package.json:2（name 字段） | —（case 命令按包名 filter 已合规，登记防后续写死） |
| ② 环境 | C2-07 | mock-http 零 token 探针先例：scripts/verify-provider-live-sync.mjs（217 行，独立探针入口先例——L1-L3 探针形态参照，非运行时依赖；其等待语义已随轮询退役失效，只借鉴 harness 机械形态不借鉴等待语义） | 事实 | scripts/verify-provider-live-sync.mjs:1-56（N7、C2-01） | —（先例参照，L1-L3 借其 harness 机械形态） |
| ③ 前提 | C3-1 | 「CredentialStore 无法注入」精确化：ModelRuntime.create 有 options.credentials 注入口、createAgentSessionServices 有 options.modelRuntime 注入口——属宿主装配层，扩展 API 面不可达，排除结论不变、措辞已改 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:78-79； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session-services.js:56-61 | —（design.md 显式不做表已同步） |
| ③ 前提 | C3-2 | 遮蔽比「stored 优先」更强：stored 存在但类型不匹配时直接 return undefined 不 fallthrough 到注册 apiKey——stored 存在即独占凭据解析 | 事实 | node_modules/@earendil-works/pi-ai/dist/auth/resolve.js:25-34 | T4；R-a 加强（api_key 实例不写 auth.json 必要性再加一格） |
| ③ 前提 | C3-3 | removeProviderByKind catalog 分支语义 = 「清用户侧状态」非「删 provider 定义」；清理面含 enabledModels 与 scopedModels 残留（都在 removeProviderCore 内）；恒返回 removed:true | 事实 | packages/runtime/src/services/provider-config-helper.ts:2011-2016（语义权威注释）,1959-1970,2057,2065,2069 | T4；P-d/R9 首实例删除语义精确化（design.md 已同步）；api.md 删除链对齐 |
| ③ 前提 | C3-4 | UI 删除实际通道 = config.removeProviderByKind；config.deleteProvider 为向后兼容并存入口（两入口共享 removeProviderCore + cleanAuthCredential + cleanDeleteTail 前置件） | 事实 | packages/renderer/src/components/settings/provider/ProviderPage.vue:570； packages/runtime/src/transport/settings-message-handler.ts:184-186 | T4；api.md 删除链引用已改 removeProviderByKind |
| ③ 前提 | C3-5 | settings.json defaultProvider/defaultModel/enabledModels 是引用态非身份态（悬空引用有 auto-fix 与删除链清理收敛）——不构成第四占用源，P-d 三源判定充分 | 事实 | packages/runtime/src/infra/pi/pi-settings-store.ts:77-80； packages/runtime/src/infra/pi/pi-provider-store.ts:530-593； packages/runtime/src/services/provider-config-helper.ts:1959-1970 | T3；R-e1 缺口闭合 |
| ③ 前提 | C3-6 | 快照实测：providerCount=43、totalModels=1546、taijiExtra 仅 opendesign（14 模型） | 事实 | packages/runtime/src/generated/builtin-providers.json:5-6,43046 | B1；N5/F5 定事实 |
| ③ 前提 | C3-7 | rawKey（注册参数 apiKey）仅在无 stored credential 时被 resolve 消费（else-if 分支结构）——R-a 机制级闭环 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:267-282 | T4；R-a 事实化 |
| ③ 前提 | C3-8 | C-ext-32 白名单 = 包粒度前缀（provider-live-sync 全包在白名单内）——实例注册并入 catalog-bridge 不触发检查、无需改 constraints.json 与白名单；约束正文已预设「新增模型数据来源时改该投喂模块输入」为合法演化 | 事实 | .githooks/check_register_allowlist.py:66-70,78；docs/constraints.json C-ext-32 | L3；交付零登记负担（可选：交付 PR 在 C-ext-32 summary 补一句实例注册并入） |
| ③ 前提 | C3-9 | isCatalogProvider 精确计数：非测试纯调用点 18 处（5 文件）、引用行 26 处（含测试 54）——量级结论不变 | 事实 | rg 实测（核实存档簇 3 §2.6，实测记录 cluster3 存档 523 行起） | —（F8-B 行量化已精化） |
| ③ 前提 | C3-10 | 需求原话锚文件居运行目录（gitignore 不入库）——四文档编号引用已改为「上游会话分析（运行目录存档）」不带路径，交付后引用不再悬空 | 事实 | 上游会话分析（运行目录存档）：M1-M4 消息锚与 D-1～D-4 裁决记录、开放点清单； 锚文件 requirements-source 存档 6-23 行（M1-M4）、31-34 行（D-1～D-4） | —（引用已去路径化；归档并库为交付前事项，见文档债节） |
| ③ 前提 | C3-11 | 行号精化：validateAggregationRouteUpsert 起于 :421；enabledModels pattern 在 :46（函数体 42-49）——本终稿已对齐 | 事实 | packages/extension-protocol/src/aggregation.ts:421； packages/extension-protocol/src/aggregation.ts:450-457； packages/runtime/src/infra/pi/pi-enabled-models.ts:42-49 | —（本终稿已修） |

## 外部接口核实表

<!-- 将使用的每个 API/挂点/呈现通道一行：形态=调用形态与语义，含 handler 可得 ctx/载荷中设计依赖的字段（cwd / 会话 id / 模式等）及其语义——锚定这些字段的设计不登记其来源即推断级；依据=真实源码 文件:行号（gate 亲核存在）；case=覆盖它的 acceptance 编号（可多个，逗号分隔）。注册类接口（命令 / 工具 / 挂点的注册对象）须枚举其全部字段含可选项；已枚举的平台可选字段，实现量在一个函数以内的直接实现，登记取舍只留给高成本项（实现超出一个函数）；呈现 / 输出通道按平台支持的模式逐模式成行。 -->

簇①（外部接口核实表素材）：上游 F3 全部 + N1/N2/N3/N6/N7 + D1b 新读接口（N12-N17）。D2 已逐行定稿：
全部行分类 = 事实（含 2 处初稿表述修正）；注册类接口全字段枚举义务闭合（簇 1 D 表 12/12）。

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| registerProvider(name, config) | 内存注册（不落盘）：validateExtensionProvider 先行校验（坏结构重注册先抛不碰旧配置）→ defined-over-undefined merge → recompose + snapshot 更新 + 零网络 refresh；重注册按键合并（defined 覆盖、undefined 保留） | node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:656-674 | T2、T3、B1 |
| ProviderConfigInput 字段域 | 12 字段全可选（扩展侧 ProviderConfig 同构）：name、baseUrl、apiKey、api、headers、authHeader、oauth、models、refreshModels、streamSimple、images、classifiers。一期分型：pi 内置实例注册 = name/apiKey（2026-12-04 端点修订：实例注册不带 baseUrl/headers/authHeader，端点随 base 定义——同 id 首实例结构继承 base 动态定义；后缀实例省略 models = 零模型，故由桥侧显式携带 base 可见集 + refreshModels 钩子跟随，C1-1 D5 补核）；附加段实例 = 上述 + models 显式清单 + refreshModels 钩子；oauth/streamSimple 一期不进实例注册调用；images/classifiers 只作 pi 内置后缀实例对 base 操作能力的委托携带（按模型 api 委托内置 provider 的 classify / generateImages，与内置目录的图像 / 分类器模型一并发清单——后缀 id 在 pi 组合时查不到 base，provider 级能力不随模型集继承；实例自带值不接受）；filterModels / fetchDeferred 不在携带面：内置目录 filterModels 仅 github-copilot 且只对 OAuth 凭据生效（实例凭据只有 apiKey 形态，等于无操作），fetchDeferred 无内置 provider 定义（apiKey 支持 `$ENV` 透传、`!` 前缀 R12 拒绝——C1-7） | node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.d.ts（ProviderConfigInput 接口全文）； node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1369-1420（簇 1 D 表全字段枚举） | T2 |
| 注册时机（工厂期 pending flush） | 扩展工厂体内调用 → pending 队列（pi loader 的 163-167 行）→ createAgentSessionServices 内 flush（agent-session-services 的 72-74 行，逐条 try-catch）→ resolveModelScope（--model）→ buildSessionOptions——装配顺序证实「工厂期注册覆盖 spawn 近似回退」 | node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js:163-167； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session-services.js:72-80； node_modules/@earendil-works/pi-coding-agent/dist/main.js:599,657-661 | T2 |
| refreshModels(ctx) 钩子 | 返回模型列表替换扩展提供模型，可 ctx.publish({persist}) 持久化（本设计不持久化）；pi-ai refresh 只刷新 refreshModels!==undefined 的 provider——新增实例不构成检测通道（K1/R11）；采纳 C1-1（D5 补核两路力学）后钩子由附加段实例与 pi 内置后缀实例携带（后缀实例经钩子动态跟随 base 可见集），同 id 首实例结构继承无需自身钩子 | node_modules/@earendil-works/pi-ai/dist/models.js:181,194-203； node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1399-1403 | T2、T6 |
| 模型条目必备字段 | 运行时 throw 面只有 api/baseUrl（模型级或 provider 级兜底，models.json 路与扩展路一致）；其余字段 chat 变体 TS 编译期必填、运行时 models.json 路有默认值、扩展路原样透传（无默认值填充）——附加段显式清单须全字段给全；pi 内置目录全字段天然满足（getBuiltinModels 探针证实）；T2 断言语义 = api/baseUrl 必达 + getBuiltinModels 全字段（初稿「每条需 9 字段」表述已修正） | node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:71-103,119-136； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.d.ts（chat 变体 TS 必填面） | T2、B1 |
| 凭据解析优先级 | 完整序 = runtime override → stored（auth.json）→ 扩展注册 apiKey → models.json apiKey → ambient；rawKey 支持 `$ENV` 展开与 `!command`（R12 拒绝 `!`）；stored 存在即独占解析（C3-2 不 fallthrough） | node_modules/@earendil-works/pi-ai/dist/auth/resolve.js:4-9,17-38； node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:208-210,227-294 | T2、T4 |
| refresh 后注册保留 | 扩展注册 provider 在 refresh({allowNetwork:false}) 后保留：providerIds() 含 extensionProviders（:129-137 本体），refresh 只重读 config + rebuildProviders（:169-175，:581-591）重组不清注册——零网络刷新不丢实例（初稿行号归属已修正） | node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:129-137,169-175,581-591 | T2、T6 |
| getBuiltinModels(providerId) | 返回全字段 Model 对象（Node 直连探针：anthropic 16 模型，keys 含 id/name/api/provider/baseUrl/reasoning/input/cost/contextWindow/maxTokens/compat/thinkingLevelMap/promptCache/inputLimits/type）；扩展可 import pi-ai（catalog-overlay 先例）；catalog-bridge toProviderModels 纯透传 cast | node_modules/@earendil-works/pi-ai/dist/providers/all.js:67-70 + 探针（核实存档簇 1 A-8）； extensions/shared/llm-shared/src/catalog-overlay.ts:17； extensions/universal/provider-live-sync/src/catalog-bridge.ts:262-264 | T2、B1 |
| unregisterProvider(id) | 同步生效（delete + recompose + snapshot + refresh）——删除链 pi 面收敛无文件残留；模型 api 分发 = pi-ai compat 注册表单点（实例不自定义 api 协议时零新依赖） | node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:675-681； node_modules/@earendil-works/pi-ai/dist/compat.js:66-78 | T4 |
| verify-taiji scenario runner | `node run.mjs <scenario.mjs> --artifacts-dir <dir> --json`（run.mjs = verify-taiji runner 入口脚本）：任意 scenario 路径（resolveScenarioPath 三入口 path.resolve + 直接 import，runner 脚本 64-75 行）；meta.id/run(ctx) 契约；verdict pass/degraded/fail、exit 0/0(--strict 2)/1（runner 479-481、562 行）；uncovered = provable 未跑成 → degraded（K3 跳过语义依据）；runId/instanceName token 校验（runner 127-140 行）、dataDir 强制 ~/.taiji-dev 树内 verify- 前缀（runner 201-219 行） | runner 脚本 479-481、562 行（verdict 判定与退出码；AGENTS.md 登记的真机验收入口，实体经 workspace symlink 挂载、gitignore 不入库；逐行核实存档簇 1 E-0、簇 2 E-12）（N1、N16） | T1、T2、T3、T4、T5、T6、T7、B1、B2、B3、B4 |
| scenario meta 形态 | export const meta { id、priority、title、covers、requires、faux、estimateSec、provable、notProvable } + export async function run(ctx)；ctx = { protocol, ev, log, dataDir }（protocol.call 走 B 协议、dataDir 供 C 通道读盘）；provider 写侧剧本先例（setProvider → 落盘 → 热可见 → 删除无塌陷）——先例注释中「2s 轮询」归因为 stale 文档债（C1-4：热可见断言实由 taiji 侧 model.list 聚合承载） | provider 写侧 scenario 先例 p0-settings-provider scenario 第 1 行起（运行目录挂载技能内；形态核实存档簇 2 E-12）（N2、N3） | T2、T6 |
| resolveRepo | repo 参数缺省取 cwd，校验 worktree 根（dev-instance.mjs 装配器存在性）——仓内 scenario 从仓库根 cwd 直跑即合法（K4 命令形态依据） | verify-taiji runner instance.mjs 的 94-102 行（resolveRepo，运行目录挂载技能；N17） | T1 |
| tsx 执行器 | workspace 依赖提升层 tsx 可执行（Node 直跑形态）——轻量静态探针（L1-L3）执行形态 | 宿主依赖提升层 node_modules/.bin/tsx:1（N6；核实存档簇 2 E-10） | L1、L2、L3 |
| config.providers 帧 | { providers: ProviderInfo[]; scopedModels?; corrupted? }——corrupted? 注释锚定「models.json 已隔离为 .corrupt-* 副本、提示可找回」；实例存储损坏**定稿为同帧独立 optional 字段 instancesCorrupted**（语义分界 = 实例损坏原位保留不隔离、提示原位修复，合并会迫使一处语义说烂；命名与同帧源限定 corrupt 数组先例同 style；字段注释须写明分界；帧级新增 optional 向后兼容） | packages/shared/src/protocol.ts:2688-2702（config.providers 与 config.providerCatalogsRefreshed 对照）；:2808,3339,3341（corrupted? 同族）（簇 1 F-2 定稿） | T2、T7 |
| ProviderKind 枚举 | 'catalog'、'custom'、'aggregation' 三值（聚合层标注，renderer 据此收窄操作）——增第四值 'instance'（注释段同步补实例语义行）+ ProviderInfo.instanceOf 字段 | packages/shared/src/provider.ts:120-132 | T2、T3 |
| config.revealProviderApiKey | 明文凭据查看通道：settings-message-handler 路由（:188）→ provider-message-handler 消费 resolveProviderApiKeyRaw（:241-252）；resolver 接入第三源后实例行自动正确（簇 1 消费点 #7）；远程可达性沿 ADR-0144 的连接管理器判据（connection-manager.ts 的 301 行），实例明文不放宽。生长项收敛：实例 key reveal 无独立专案，随 resolver 第三源接入自动正确，断言面并入 T2 | packages/runtime/src/transport/settings-message-handler.ts:188； packages/runtime/src/transport/provider-message-handler.ts:241-252； packages/runtime/src/transport/connection-manager.ts:301（N14） | T2、T4 |
| provider-credential-resolver sources 数组 | 源优先级单点声明（数组顺序即优先级，:265-268 现值 = auth.json、models.json 二源；四种读取形态共用）；$ENV 展开同语义、不执行 shell——**实例凭据第三源定稿插位次 2 = auth.json → instances → models.json**（理由：与 pi 实际生效序同序守「显示 = 生效」，撞名异常态防「显示 A 实际用 B」，簇 1 F-1；初稿 models.json 之后建议撤销） | packages/runtime/src/services/auth/provider-credential-resolver.ts:255-268,282-296（簇 1 F-1 定稿） | T2、T4 |

## 未核实风险

<!-- 保留为推断的论据逐条登记：编号 / 风险一句话 / 触发条件。finish 时进结束报告。 -->

登记簇范围：论据表推断行分属两簇——② 环境（F6、C2-04）与 ③ 前提（P-a、N10、N18）；D2 新增推断发现见下方「遗留未核项」。

D2 指派缺口全部闭合（①-⑦ 对账见核实记录节）；以下为闭合登记：

- R-d：**已闭合**（簇 1）——providerId 消费点全集枚举完成（35 消费点，需改 14 / 自动正确或边界可接受 21），known gap 两项（settings.defaultProvider 持久化、session-model-guards 派生视图）闭合。api.md 读写面补挂点已按枚举结论落定（resolver 第三源、findValidDefaultModel 判定源、ProviderKind 扩展、协议帧字段、removeProviderByKind 收窄）。
- R-c 核实项：**已闭合**（簇 1 A-10 + 簇 2 E-7）——实装版无运行中检测通道（src 零定时器；周期轮询 2026-11-05 commit 6ede17cc1 删除，ADR-0188 时间窗）；K1/R11「下次会话加载生效」取态坐实而非待核；stale 文案 5 处转入「文档债」节（本运行范围外）。
- R-e1：**已闭合**（簇 3 C 组）——P-d 三源占用判定成立、第四源不需要（C3-5）、首实例删除语义与 removeProviderByKind catalog 分支完全同构（C3-3）；T3 可选补「悬空 defaultModel 指向被复用 id」行为断言（低优先级，D3 对齐）。
- R-e2：**已闭合**（簇 1 E-0）——degraded verdict 产生路径逐行核实（scenario run() 返回 uncovered → verdict=degraded → exit 0，--strict 才 2；任意 scenario 路径 = resolveScenarioPath 三入口 path.resolve 直连 import）。K3 跳过语义与 runner 实锚一致。
- R-e3：**已闭合**（簇 2 E-6）——provider-live-sync 组别 = infrastructure（不可禁用：toggleExtension infrastructure_cannot_disable 拦截；不可卸载：builtin_cannot_uninstall），R4 触发条件不成立，design.md 现状表述已足并补事实引用。

### 遗留未核项（如实保留，不虚构闭合）

- F6 快照级完备性计数：1546 模型 api 全有、baseUrl 缺 44 条、maxTokens/cost 无 null——上游会话分析实测采信，D2 未逐条复核。影响面：无（T2 断言已按簇 1 A-5 改写为「api/baseUrl 必达 + getBuiltinModels 全字段天然满足」，不依赖 F6 计数）。触发条件：D3 实装读快照生成实例模型清单遇字段缺失即暴露。
- P-a catalog-bridge 读侧 env 门行号（:28-29）：D1 登记，三簇未逐行复核。影响面：仅「先例形态存在性」——存储单源构造保证来自本设计自身写路径约束（runtime 唯一写方 + L3 静态断言），不依赖该先例。触发条件：D3 实装触 catalog-bridge 时顺带复核。
- N10 auth.json 0600 先例行号（:27,76-77,88,96）：决策不依赖先例（明文凭据文件 0600 是安全自明要求）。触发条件：D3 复用 AuthStorage 模式时顺带复核。
- N18 system-notices 通道判据行号（registry.ts 的 1-10 行）：影响面 = design 非功能表一处措辞（设置域故障不进对话流）。触发条件：D3 若接对话流呈现时复核。
- C2-04 p0 scenario「运行中热可见」证明力变化（推断）：断言对象是 taiji runtime 合成帧而非 pi 注册表，运行级行为未实测。触发条件：真机 case（T2/T6）观察 pi 进程内注册表时序时复核。

### 文档债（本运行范围外，收尾后单独处理）

1. AGENTS.md:55 provider-live-sync 括注「2s 轮询内容比较」→ 改为与 extensions/universal/provider-live-sync/src/index.ts:2,19 一致的「加载时同步（session_start 零网络 refresh + 注册对账 + refreshModels 钩子；周期轮询已退役）」（C1-5；簇 2 建议 1）。
2. verify-taiji scenario p0-settings-provider.mjs（运行目录挂载技能）:4,8,24,36,52 的「2s 轮询」措辞与归因——热可见断言实由 taiji 侧 model.list 聚合承载（C1-4/C2-04），改为「taiji 侧 model.list 聚合即时可见；pi 进程内注册表在下次会话加载同步」。
3. scripts/verify-provider-live-sync.mjs:19,165,203——疑运行级失效（C2-01，等待语义锚定已退役轮询）：按 e2e 资产三态纪律裁决归宿（触发条件重登记 / 修复重设计 / 归档三选一）并同步 docs/testing/e2e-map.json 登记。
4. @zhushanwen/pi-provider-live-sync 包内 extensions/universal/provider-live-sync/skills/provider-live-sync-ext-config/SKILL.md 的 3、31-33、46、88、93-94 行轮询语义段（C2-02）——随扩展发版修正；打包版（宿主应用 Resources 内同文）随包更新。
5. extensions/universal/provider-live-sync/src/catalog-bridge.ts:31「下一拍 tick」残留措辞（C2-03）——随本任务 D3 对 catalog-bridge 的实装改动顺带修正。
6. 需求原话锚归档（C3-10）：上游会话分析中的 M1-M4 原话与 D-1～D-4 裁决记录现居运行目录不入库，交付时并入 docs/provider-instances/（或 design.md 附录），保证跨运行可溯源。

## 核实记录（D2 三簇）

三簇报告全文（运行目录存档，gitignore 不入库，仅供溯源，四文档正文不引用其路径）：

- 簇 1 外部接口：报告全文 cluster1-external-interfaces 存档（运行目录）——外部接口 10 行逐行核实 + 35 消费点全集（缺口①）+ 运行中检测通道判定（缺口②）+ ProviderConfigInput 12 字段枚举（缺口③）+ resolver 位次与 instancesCorrupted 命名（缺口⑦）+ 新发现 C1-1～C1-8 + api.md 5 处定稿建议。
- 簇 2 环境：报告全文 cluster2-environment 存档（运行目录）——环境论据 13 行（E-1～E-13）+ mandatory-extensions tier=infrastructure（缺口⑥）+ N22 文案漂移五处钉定 + 新发现 C2-01～C2-06。
- 簇 3 方案前提：报告全文 cluster3-premises 存档（运行目录）——F1/F2 12 条子论据 + P-d/P-e 证实 + R-a/R-b/R-f + F8 三路排除复核 + 缺口④（三源占用/无第四源/首实例删除语义）+ 新发现 C3-1～C3-11 + 9 条修订建议。

缺口①-⑦闭合对账：① 消费点全集 = 簇 1 §2（R-d）；② 运行中检测通道 = 簇 1 A-10 + 簇 2 E-7（R-c）；③ ProviderConfigInput 字段域 = 簇 1 D 表（外部接口表字段域行）；④ 三源占用与首实例删除 = 簇 3 C 组（R-e1）；⑤ degraded 产生路径 = 簇 1 E-0（R-e2）；⑥ live-sync 组别 = 簇 2 E-6（R-e3）；⑦ resolver 位次 + instancesCorrupted 命名 = 簇 1 F-1 与 F-2（api.md 已定稿）。

判定汇总：虚构 0 条；簇间无冲突；初稿建议与簇结论冲突 1 处——resolver 第三源位次（初稿建议插 models.json 之后，簇 1 按 pi 实际生效序 stored > 扩展 apiKey > models.json apiKey 裁定插位次 2，理由「防显示与实际不一致」），按簇 1 定稿并撤销初稿顺序。

K2 简化裁决：**采纳 C1-1**（D5 补核修正力学边界，2026-12：pi 内置实例分两路——同 id 首实例省略 models 与 refreshModels、结构继承 base 动态定义；后缀实例桥侧显式携带 base 当前可见集（目录投喂 fresh 并集 ⊕ 内置快照退化）+ refreshModels 钩子动态跟随；附加段实例保持显式清单 + refreshModels 钩子）。理由：G8 动态跟随语义不变、实现机制分两路（实装 commit 3a28c074f 落定；初稿「省略 = 继承」对新 id 的外推被实装探针证伪，见 C1-1 D5 补核）；T2 断言「实例模型集 = base 模型集」语义不变（两路力学下均构造性成立）。design.md 的 K2、G8、方案对比与 api.md 挂点表已按两路力学同步。

acceptance.md 无改动：无 case 断言与核实事实矛盾（T2 断言在 K2 简化下语义不变）；C1-8 负向护栏为增强建议非矛盾，登记于其行 case 列交 D3 实装对齐。

## 编号对照

| 编号 | 含义 |
|---|---|
| F1-F8 | 上游会话分析（运行目录存档）登记的事实候选编号（判定与证据以本表行为准） |
| R-a～R-f | 上游会话分析登记的风险编号（判定与证据以本表行为准） |
| N1-N22 | 环境与接口断言登记号（N1-N7 上游登记、N8-N17 D1b 接口、N18-N22 D1b 环境；行内定义） |
| P-a～P-e | 方案前提编号（本表行内定义） |
| R1-R12 | design.md「开关与状态转移」表行号 |
| K1-K5、开放点 1-5 | design.md 关键设计决策与裁决登记项（全部已裁决落定） |
| G1-G10 | design.md 目标清单编号 |
| T1-T7、B1-B4、L1-L3 | acceptance.md 实机 case 编号 |
| C1-x、C2-x、C3-x | D2 三簇核实新发现编号（本表行内定义；报告全文见核实记录节） |
| M1-M4、D-1～D-4 | 上游会话分析（运行目录存档）的用户原话锚与裁决记录 |
| 簇 1、簇 2、簇 3 | D2 三簇核实分工：外部接口、环境论据、方案前提（见核实记录节） |
