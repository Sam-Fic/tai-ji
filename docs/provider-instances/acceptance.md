# 实机验收 case

> **[HISTORICAL 2026-12-13]** 本表与同目录 design.md / fact-check.md / api.md 同期登记于目录投喂时代：那三份文档里
> 指向 `extensions/universal/provider-live-sync/src/catalog-bridge.ts` 的行锚已失效（该模块随目录投喂删除，见 ADR-0154
> SUPERSEDED 注记）——实例注册点是同包 `instances-bridge.ts`，实例模型源改为 pi 内置快照（`getBuiltinModels`，后缀实例）
> / 同 id 实例继承 base 组合定义，不再叠加目录投喂并集。本表的 case 命令 / 判据 / 探针路径未受该删除影响；受影响的只有
> 「覆盖对账」里按旧口径写的单元层用例名与取数说明，已按现行断言重写（见 G8 段）。

每条 case 在真实宿主/真实进程上执行，或按「形态」列登记的轻量形态执行；mock 内部实现一律不行
（root gate 按单测 runner 名精确匹配拒绝 runner 形态——黑名单不做子串匹配，mock 语义禁止由修剪 card-07 对账与真机判定承担）。
预期判据用分号分隔：`exit:0`（缺省）、`contains:子串`、`not-contains:子串`。
关联列 = `trunk` 或枝名（与设计文档树形拆分一致）。
「形态」是可选列（不写 = 真机）：`真机` = 直跑真实宿主探针/真实二进制；`轻量` = 进程内驱动/静态扫描/拦截器——判定必须读对外可观察事实，
mock 内部实现仍禁止。trunk 行形态约束分流程：full 流程 trunk 行全部真机不可退让（登记轻量 = 红）；core 流程 finish 至少一条 trunk 行真机，
其余 trunk 行可登记轻量。历史实证：C 题 37 条全真机 case 批 170 分钟是单场耗时最大项，
同题轻量形态单例 4.0 秒对 17.7 秒；finish 对全部 case 按登记形态各重跑一次，兜底不撤。
「并发约束」是可选列，声明这条 case 与别的 case 怎么排：填前置 case 的编号（前置 = 另一条 case 先通过，
本条才运行，须与本条同关联列）或 `独占`（运行期间没有其他 case 在跑），两者可以都写；不填 = 与其他 case 同时运行。
「超时」是可选列：毫秒整数，按 case 覆盖 `.tree-plant.json` 的 `caseTimeoutMs`（缺省 300000）；不写或横线 = 用配置值。
「资源」是可选列：case 依赖的独占资源键（数据库、端口、应用实例、外部账号），逗号分隔——同一次并发运行内共享同一资源的 case 串行，
不拦截运行外的其他进程或会话（实证：并发运行中另一 case 杀掉开发实例造成假红，标独占治不了病因）；「独占」仍是运行期无其他 case 的强约束。
触发外部动作的 case（真实调度、真实写库这类）必须隔离成可重跑形态：自带幂等、自建夹具、自清理状态——
finish 重跑全部 case，没有沿用旧通过结果的配置，人工验收点不能替代 case。
数据行的竖线数须与表头一致（单元格内容里的竖线写成 `\|`）——列错位会让可选列整列静默失效，门禁即红。

真机 case 全部经 verify-taiji 唯一入口驱动（隔离数据目录 `~/.taiji-dev/verify-pinst-<caseId>`，scenario 内部
`createInstance`/`--fresh` 自建、`dispose` 自清理；证据落 `~/.agents/skill-data/verify-taiji/dev-0.13.8/<runId>/` 不随数据目录删失）。
scenario 文件 `scripts/provider-instances/scenarios/pinst-*.mjs` 与探针 `scripts/provider-instances/*.mjs` 随交付物入库（D3 实装，本表为初稿登记：
路径、判据、哨兵词即契约，实装时按设计定稿对齐 testid 与断言式）。
真机 case 预期列以 `exit:0` 为主判据（runner fail=1；verdict fail 即非零）；轻量 case 脚本输出哨兵词作 contains 判据。
运行配置 caseConcurrency=1（串行）、caseTimeoutMs=600000，故并发约束列均留空、超时列均用配置值；
资源列仍登记（并发度若上调，同键 case 串行语义生效）。

| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 资源 |
|---|---|---|---|---|---|---|---|---|
| T1 | 隔离实例启动冒烟：--fresh 建隔离数据目录启动 dev 实例，doctor 五项全绿；provider-instances.json 以空配置初始化落盘；base provider 目录与 faux 演员正常 | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-boot.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t1 --json | exit:0 | trunk | | 真机 | | taiji-dev-instance |
| T2 | 实例注册可见性 + 磁盘零污染：预置 provider-instances.json（anthropic base + anthropic-2 实例，哨兵 key）启动 → 新建 session → B：model.list 含 anthropic-2 模型且模型集 = anthropic base 模型集（G8 动态跟随）；A：模型弹层与设置页 provider 列表含实例行；C：models.json 无实例条目、auth.json 无实例凭据条目（G2/G3 真机面） | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-register.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t2 --json | exit:0 | trunk | | 真机 | | taiji-dev-instance |
| T3 | 添加流 id 判定：重复添加同一内置 provider（无独立新建实例入口，创建时自动判定——已裁决；入口描述按裁决修订、断言不变）添加第 1 个实例 → id 沿用 base id；再添加第 2 个 → id = baseId-2（已裁决：强制递增序号形态）；provider-instances.json 记录两实例且凭据字段各自独立 | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-add-flow.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t3 --json | exit:0 | trunk | | 真机 | | taiji-dev-instance |
| T4 | 删除链与隔离：删除 anthropic-2 → provider-instances.json 移除该实例；auth.json 无 anthropic-2 残留条目（R-a 防遮蔽）；anthropic base 与其余实例保留、model.list 目录无塌陷（faux 演员仍在） | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-delete.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t4 --json | exit:0 | trunk | | 真机 | | taiji-dev-instance |
| T5 | 默认模型持久（F7 auto-fix 防回归）：设实例模型为默认模型 → 重启隔离实例 → settings.json defaultModel 仍指向实例模型、未被 auto-fix 改写，UI 正常 | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-default-model.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t5 --json | exit:0 | trunk | | 真机 | | taiji-dev-instance |
| T6 | 生效时机（R-c）：运行中经设置页新增实例 → 新建 session 的 model.list 含新实例模型（pi 工厂期注册在新 pi 进程生效）；旧 session 呈现按设计文档状态转移表登记的语义断言 | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-live-add.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t6 --json | exit:0 | trunk | | 真机 | | taiji-dev-instance |
| T7 | 降级 fail-visible（R-b）：预置截断的 provider-instances.json（非法 JSON）启动 → base provider 与 faux 演员正常可用；实例不出现且失败信号可观察（runtime 日志行/设置页提示，呈现面按设计文档降级出口实装）；修复文件后重开设置页即恢复，无需重启 | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-degraded.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-t7 --json | exit:0 | trunk | | 真机 | | taiji-dev-instance |
| B1 | OpenDesign 附加段实例化：对 opendesign 添加两实例（实例只带 key，端点随 provider 定义）→ model.list 含 opendesign-2 且模型清单 = taiji 模板快照（非 pi catalog getBuiltinModels 路径）；凭据级双 key 断言——两实例各带各的 key（明文回显逐实例回各自哨兵值、互不串）、实例文件双条目、auth.json 零写入（凭据注入 wire 级证据登记在单元层 G1 用例）；删除链语义同 trunk | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-opendesign.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-b1 --json | exit:0 | opendesign-support | | 真机 | | taiji-dev-instance |
| B2 | 同 id 撞名守卫（R-e）：预置 models.json 含与实例同 id 条目（自建定义，端点 = 定义值即条目自身 baseUrl）+ provider-instances.json 同 id 实例（只带 key）→ 启动后目录来源单一确定、无双条目、base 不受影响；凭据优先级链 stored > instances > models.json 经明文回显通道逐层取证（实例 key 胜过手工条目 key、互不串；pi 侧请求时优先级的 wire 级证据在单元层） | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-collision.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-b2 --json | exit:0 | failure-guards | | 真机 | | taiji-dev-instance |
| B3 | zcode 镜像包含实例（开放点 5 已裁决：按推荐确认，包含实例）：预置实例 → 触发 zcode provider 同步 → zcode 侧 provider 清单含实例条目且 key 与 provider-instances.json 一致 | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-zcode-mirror.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-b3 --json | exit:0 | zcode-mirror | | 真机 | | taiji-dev-instance,zcode-cli |
| B4 | OAuth-only provider 守卫（已裁决一期不支持：拒绝 + 提示 + 无半成品）：对 openai-codex（oauth-only）触发新建实例 → 入口拒绝并呈现不支持提示，provider-instances.json 无半成品条目 | node .agents/skills/verify-taiji/scripts/run.mjs scripts/provider-instances/scenarios/pinst-oauth-guard.mjs --artifacts-dir ~/.agents/skill-data/verify-taiji/dev-0.13.8/pinst-b4 --json | exit:0 | oauth-boundary | | 真机 | | taiji-dev-instance |
| L1 | 阴性静态扫描 models.json（本轻量形态替代的真机路径 = T2 的 C 通道「models.json 无实例条目」断言，供快速回归）：扫描 runtime 源码断言 models.json 写路径（models-store 写入口）不含实例 id/实例 apiKey 的写入分支 | node scripts/provider-instances/static-pi-files-clean.mjs --check models | exit:0;contains:models-json-clean | pi-files-hygiene | | 轻量 | | |
| L2 | 阴性静态扫描 auth.json（本轻量形态替代的真机路径 = T2/T4 的 C 通道「auth.json 无实例凭据条目」断言，供快速回归）：扫描源码断言 auth.json 写路径（auth-storage 写入口）的键域不含实例 id | node scripts/provider-instances/static-pi-files-clean.mjs --check auth | exit:0;contains:auth-json-clean | pi-files-hygiene | | 轻量 | | |
| L3 | 存储单源静态扫描：扫描源码断言 provider-instances.json 路径常量的写操作只出现在 runtime service 单一文件，extensions/ 侧对该文件只读（方案骨架第 1 条 + C-ext-32 单点一致性） | node scripts/provider-instances/static-single-writer.mjs | exit:0;contains:single-writer-ok | pi-files-hygiene | | 轻量 | | |

<!-- 命令形态要求：真机 case 驱动真实宿主二进制/装载器/真实子进程；轻量 case 驱动进程内装载/静态扫描/拦截器，
     判据读对外可观察事实（进程输出、文件系统状态、回执），不得读 mock 掉的内部实现。探针脚本随交付物入库。
     接口核实表（fact-check.md）的每一行必须至少被一条 case 覆盖；case 命令优先调用项目既有验证入口（环境盘点），不叠第二套门禁。
     否定条件谓词行（题目「未 X 时返回 Y」「只允许一个」「达到上限拒绝」类句式）须正反两向 case：
     正向 = 条件成立时拒绝；反向 = 从条件成立的状态执行解除动作并验证生效（如关闭态执行开启后功能恢复），
     解除通道自身不受该条件拦截。只测正向、或只测「条件不成立时功能正常」都不算覆盖完整。
     谓词约束多通道时（自动路径 / 命令通道 / 工具通道）逐通道双向——「off 时静默」含命令通道零写入（解除通道除外）。
     依赖外部真实服务（真实模型会话、网络）的 case 自带抖动护栏：场景内有限次重试、超时留裕量。
     契约里按累计计数的字段（轮数 / 次数 / 调用量）须有同一对象前后取值对比的 case（后 > 前）；
     只断言字段存在或标记位正确不算覆盖。
     并发：case 缺省与其他 case 同时运行，共享状态靠各 case 自备：临时文件建在本 case 自己新建的临时目录（如 mkdtemp）里，
     不写仓库工作区，不占用固定端口；共享独占资源（数据库/端口/实例）写「资源」列，同一次并发运行内按资源键串行化；
     断言只针对本 case 自己建的对象——按自己生成的标识过滤，不按全局计数或日志总行数切片。
     前置须与本条在同一个关联列。case 内部有「一个动作必须赶在长操作结束之前完成」的步骤，或对耗时有限制、
     或单独运行的耗时已超过限制的三分之一的，在「并发约束」列写 `独占`；耗时按「同时还有另外 2 条 case 在跑」估。
     轻量形态的取舍：轻量 case 替代的真机形态何时 finish 重跑写进「场景」列同一行（finish 对全部 case 按登记形态重跑，
     这里写的是该 case 的轻量形态替代的是哪条真机路径，便于评分方核对覆盖）。
     外观与体验类 case 对照验收锚的基准产物取值（原型的样式值、截图基线），场景列引用同一基准文件，不得只量尺寸。 -->

## 覆盖对账（D1 前半自检）

- 目标 → case 落点全表：G1→T2/T3；G2→L1/L3（+T2 真机 C 通道）；G3→L2（+T2/T4 真机 C 通道）；G4→T3；G5→B1；G6→T2/T6；G7→T4/T5；G8→T2/B1；G9→B4；G10→B3。无「不可机验」目标行；唯一不可自动机验子项 = 真实推理连通性（G1 子项），登记为人工验收点（用户可见结果清单第 5 行）。
- 待定 case：无（B4 开放点 3 已裁决一期不支持，case 语义维持）；B3（开放点 5）已裁决按推荐确认（包含实例），case 语义不变；G10 目标行已按裁决落定。
- G1「不同 api key 共存」的凭据生效面：T2 / T3 断言的是存储面（凭据字段各自独立）与可见性面（model.list 含实例模型），不触达「pi 最终用哪把 key」。凭据级断言落在单元层——`extensions/universal/provider-live-sync/src/__tests__/instances-bridge-pi-runtime.test.ts`「G1 多账号共存」用例（真桥读盘 × 真 ModelRuntime：同 base 两个实例 id 各解析出自己的 key、请求出线各带各的 key、改其中一个实例的 key 不串到另一个、auth.json 零写入）。
- fact-check 对账接口：上游 F1-F8/R-a-R-f 的 case 覆盖映射由 D1b 建档 fact-check.md 时逐行补「覆盖 case」列（本表已按编号预留：F7→T5、R-a→T4、R-b→T7、R-c→T6、R-e→B2、开放点 1→T3、开放点 5→B3、开放点 3→B4）。D2 定稿：case 断言与核实事实无矛盾（T2「模型集 = base 模型集」在 K2 采纳 C1-1 简化后语义不变、构造性成立），本表 case 行零改动；C1-8 负向护栏（实例行 kind='instance' 不入 catalog 刷新集）为增强建议，登记于 fact-check 论据表，D3 实装 scenario 时对齐。
- 三视图同集合与两侧同判（单元层回归，真机 case 语义不变；下列防线只在单元层能确定性构造交错）：
  G8——`packages/runtime/src/services/__tests__/provider-instance-read-side.test.ts` 的「实例可见模型集」describe
  与 `packages/runtime/src/infra/pi/__tests__/default-model-instance-override.test.ts` 的「pi.dev 目录 overlay 独有模型」describe
  （后缀实例口径：pi 侧后缀实例没有 base 可继承，只注册内置快照）
  （runtime 取数单点 = `resolveInstanceExecutableModels`，口径对齐 pi 侧实例注册集；展示侧 = `getInstanceVisibleModels` 数组投影，
  unknown 时回落 base 定义集（空数组不可当「无模型」证据）；默认模型裁定读前者的 resolution 状态。按 pi 注册形态分型三行口径：
  后缀实例 = 内置快照（`getBaseDefinitionModels` 的 pi 内置 base 分支）；附加段实例 = 模板快照 ⊕ 远程元数据（`taijiExtraVisibleModels`；
  pi 内置目录 `getBuiltinModels` 里没有该 provider，桥侧清单只能由 taiji 模板显式携带）；同 id 实例 = 继承 base 组合定义（pi 侧 = 内置 ⊕ pi.dev 目录 ⊕
  `models.json`，runtime 取 pi 可见源合并视图 = 内置快照 ⊕ pi models-store overlay（不认 taiji 自刷缓存——后者 pi 不读、可领先，
  算进可执行集会让默认模型裁定放行而 `set_model` 报 `Model not found`），与展示侧 `getMergedCatalogModels`（另含自刷缓存 overlay）不同源；
  `models.json` 独有条目为代码注释登记的差额）。
  附加段同 id 与后缀同形（pi 里无 base 定义可继承，桥一律显式携带清单），故「同 id = 合并视图」不是普适结论；
  「三视图同集合」按该分型理解，不与 base 行的展示视图混同）；
  R6——`extensions/universal/provider-live-sync/src/__tests__/instances-bridge-invariants.test.ts`「损坏判定对拍」
  （runtime store ↔ pi 桥逐 fixture 同判，含 BOM 开头的合法文件）与同目录 `instances-bridge-pi-runtime.test.ts`
  「损坏态收敛」（对账读到损坏 / 不可读 → pi 注册面撤销实例，修复后重灌）；
  R6 定位信息——`provider-instances-store.test.ts`「corruptionSync」+ `packages/renderer/src/components/settings/provider/__tests__/ProviderPage.test.ts`
  「instancesCorruption 携带定位信息」（设置页提示带路径 / 原因 / 恢复指引，不要求重启）；
  R8——`provider-instances-service.test.ts`「跨写通道占用竞态」（创建实例与通用保存对同一 base id 的并发占用只有一个结局）；
  R9——同文件「删除中断跨进程恢复」+ `packages/runtime/src/services/startup-background-init.test.ts`「①b」（进程退出后下次启动按恢复记录续删）。

## 编号对照

| 编号 | 含义 |
|---|---|
| G1-G10 | design.md 目标清单编号 |
| F7、R-a、R-b、R-c、R-e | 上游会话分析（运行目录存档）登记编号，判定与证据由 fact-check.md 论据表承载 |
| 开放点 1/3/4/5 | design.md 裁决登记项（全部已裁决落定——对应 case 均无需重写） |
| card-07 | 修剪阶段发现卡片编号（尾注引用的修剪对账项，非本文档定义） |
| trunk、opendesign-support、failure-guards、zcode-mirror、oauth-boundary、pi-files-hygiene | design.md 树形拆分枝名（关联列取值） |
