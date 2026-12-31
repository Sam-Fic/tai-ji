# 派发模型档位（Model Tiers）设计草案

> 目标：把 subagent / workflow / managed session 派发时的 `model` 参数从「具体 `provider/modelId[:thinkingLevel]`」扩展为可传**本会话可用档位名**（档位名与数量完全由用户自定义），档位 → 真实模型 + thinking 的映射支持「全局默认 + 每会话覆盖」，composer 上可改、改完下一条消息即生效，且主 agent 每轮系统上下文可见当前档位表。

## 1. 结论先行

- **档位 = 会话级词汇表，不是模型注册**：不改 pi、不注册虚拟模型。在 taiji 侧模型解析入口把档位名展开成规范模型串，下游（catalog 校验、spawn `--model`、引擎协议）零改动。
- **两层配置**：全局默认档位表（设置页，`<dataDir>/config/model-tiers.json`）+ 会话覆盖（composer，`<dataDir>/ext-sessions/<sessionId>/model-tiers.json`）。生效表 = 会话覆盖（存在即整表取代）→ 否则全局默认。**档位名与数量不写死**，纯数据，用户任意增删。
- **单一事实源 = 文件**：runtime 唯一写方（原子写），pi 扩展解析/注入时现读（无 watcher、无 push、无定时器）。「改完立刻生效」= 下一条用户消息的 run 读到新表（`before_agent_start` 每 run 重跑，与现有 `<available_provider_models>` 同一注入点、同一刷新语义）。
- **给 LLM 的可见性**：新增 `model-tier-list-injector`（subagent-workflow injectors，仿 `model-list-injector`），每 run 现读现渲染 `<available_model_tiers>` 段；不改现有 pi 机制、不造统一注册表。
- **无嵌套派发**：子进程不装派发件（`session-lifecycle.ts:412` `setupChildProcessLifecycle` 明确「禁嵌套派发」），因此没有孙代理继承问题。
- **UI 推荐方案 A**：composer 右簇独立「档位」按钮 → popover 编辑本会话档位表；行内的「选模型 / 选思考等级」**复用** composer 现有模型选择下拉（`ModelPickerPanel`）与思考等级下拉（`ThinkingLevelPopover`，按该模型 supportedLevels 列可选档、换模型钳制）；全局默认档位表在设置页用同一套行编辑器。

## 2. 现状锚点（证据）

| 层 | 位置 | 要点 |
|---|---|---|
| 工具参数 | `extensions/universal/subagent-workflow/src/interface/tool/subagent-tool-schema.ts`（`subagent_start` / `subagent_set_model`）、`.../workflow/tools.ts`（`workflow_run` / `workflow_control`）、`extensions/universal/session/src/manager/index.ts`（`create_managed_session` / `set_session_model`） | `model` string，`thinkingLevel` 枚举 |
| 模型解析咽喉 | `packages/subagent-core/src/execution/assembly/model-resolver.ts` `resolveModel`（四层：userOverride > paramOverride > agentConfig > ctxModel）+ `model-config-service.ts`（持 `sessionId`） | 四象限规则；档位不可用钳到同模型最高可用档 |
| 校验 | `packages/subagent-core/src/shared/model-catalog.ts` `assertModelInCatalog`、`workflow/domain/model-resolve.ts` + `workflow/application/workflow-service.ts`、`extensions/universal/session/src/manager/model-param.ts` | 全等 catalog 命中，假定 `provider/modelId` |
| 执行 | `packages/pi-subagent-cli/src/spawn-runner.ts` → `spawn-args.ts` 拼 `--model provider/id[:level]`；zcode 经 `model-ref-translation.ts` | 引擎只认具体模型 |
| 系统提示注入 | `extensions/taiji/system-prompt/src/index.ts:468` `before_agent_start`（每 run 读盘拼 base → global → capability → append） | 注入通道 = `before_agent_start` 返回 `systemPrompt` 字符串链式累加 |
| 动态清单范式 | `extensions/universal/subagent-workflow/src/injectors/model-list-injector.ts`（`<available_provider_models>`，每 run 从 `ctx.modelRegistry.getAvailable()` 实时渲染 + `getScopedModels()` 过滤）、`resource-list-injector.ts:257-308`（subagents/workflows 为 session_start 缓存） | 实时 vs 缓存的两种刷新语义都有现成样板；本功能选**每 run 实时**（同 model-list-injector） |
| 刷新时机 | pi `agent-session.js:1574`：`before_agent_start` 只在每次 run 准备期触发（用户发消息 / 空闲 `triggerTurn` custom message）；run 内 steer/followUp **不重跑**。`system-prompt` 恒返回 `systemPrompt` → `forceSystemPrompt` 全段替换投影 | 「下一条消息生效」，当前 run 内不改 |
| 无统一收口 | 无动态系统上下文注册表/插件贡献点；各扩展各自 `before_agent_start` 拼串（pi runner `runner.js:1145-1177` 顺序链式）。pi 1.0 有 `systemPromptOptions.sections`，taiji 无人使用，且被 `forceSystemPrompt` 折叠请求侧 | 本次沿用现有 available_xxx 注入范式，不新造框架（见 §3.4） |
| composer | `packages/renderer/src/components/panel/Composer.vue` 右簇：指标 → `ModelSelectPopover`(=`ModelPickerPanel`) + `ThinkingLevelPopover` → 发送位；窄宽密度聚合 `ModelThinkingAggregate` | 档位行内选择直接复用这两个组件的逻辑与形态 |
| 无嵌套派发 | `extensions/universal/subagent-workflow/src/session-lifecycle.ts:396-420`：子进程 `PI_SUBAGENT_SELF_RECORD_ID` 非空 → 只装 `subagent-identity` entry 写入，派发件（7 工具 / workflow 域 / 引擎注册）一概不装 | 孙代理不存在 |
| 已有虚拟模型 | `extensions/universal/provider-aggregation`（`aggregation/<routeId>`，全局、条件故障路由） | 正交：档位目标可写 `aggregation/<routeId>`，无特判 |

## 3. 详细设计

### 3.1 数据契约

- 档位名：本会话/默认表内唯一，形态 `^[a-z][a-z0-9_-]{1,23}$`（**不含 `/` 和 `:`** → 与 `provider/modelId[:level]` 无歧义）。**不限定数量与名字**（lite/mid/pro 只是用户数据，代码不写死、不预置产品词汇）。
- 两份文件同构：

```json
{
  "version": 1,
  "tiers": [
    { "id": "lite", "model": "zai-coding-cn/glm-5.3-flash", "thinkingLevel": "medium" },
    { "id": "mid",  "model": "zai-coding-cn/glm-5.4",       "thinkingLevel": "high" },
    { "id": "pro",  "model": "kimi-coding/k3.1-pro",        "thinkingLevel": "high" }
  ]
}
```

- `tiers` 数组保序（UI 顺序）；`model` 只存 `provider/modelId`（不带 `:level` 后缀）；`thinkingLevel` 可选，缺省 = 该模型最高可用档。空数组 = 合法（无可用档位，不注入提示段，派发传档位名报错）。
- 位置：
  - 全局默认：`<dataDir>/config/model-tiers.json`
  - 会话覆盖：`<dataDir>/ext-sessions/<sessionId>/model-tiers.json`（新增 session 树域，删会话整树自动覆盖；`packages/shared/src/paths.ts` 加具名推导 `getSessionModelTiersPath`）
- 契约纯函数（schema 校验 / 档位名解析 / 展开）放 `@zhushanwen/extension-protocol` 新域（与 `aggregation.ts` 同型，零运行时依赖）；扩展侧路径公式镜像，交现有 `scripts/check-artifact-dir-formula-sync.mjs` 对拍。

### 3.2 生效表与读写

- **生效表解析**（纯函数，单一处）：会话覆盖文件存在 → 用会话表（整表取代，不逐条合并）；否则 → 全局默认表；都没有 → 空表。UI 显示来源徽标「本会话覆盖 / 继承全局默认」；继承态下编辑任意一项 = 复制当前默认表落会话文件（快照脱钩），并提供「恢复继承全局默认」（删会话文件）。
- **写方唯一 = runtime**：
  - 会话：`session.getModelTiers { sessionId }` / `session.setModelTiers { sessionId, tiers }` / `session.clearModelTiers { sessionId }`（恢复继承）
  - 全局默认：`config.getModelTiers` / `config.setModelTiers`（对齐 `config.getRetryRules` / `setRetryRules` handler 模式）
  - 写路径：schema 校验 → tmp+rename 原子写 → reply 读回终态 + `broadcast`（`session.modelTiersChanged` / `config.modelTiersChanged`）。前端状态按 sessionId 分区（`useSessionScopedState`，ADR-0049）。
- **读方 = pi 扩展**：解析与注入时同步读文件（小文件，读时刷新；可 mtime 缓存但每次用前调用）。无 watcher、无 push、无轮询 → 「立刻生效」由事实源直读保证；UI 广播只服务 UI 同步。
- **生效边界**：已派发的 subagent / 已创建的 workflow run / 已运行的 current run 不受影响；改动作用于**下一条用户消息的 run**（`before_agent_start` 重跑 + 派发时现读）。UI 标注「下一条消息生效」。

### 3.3 解析规则与接入点

规则（`expandTierRef(tiers, raw)`）：

1. `raw` 含 `/` → 具体模型，原样透传走现有校验。
2. `raw` 不含 `/` → 查**调用方会话**的生效档位表：命中 → 展开（model + 档位自带 thinkingLevel）；未命中 → 显式报错，列出本会话可用档位与恢复动作。
3. 档位自带 `thinkingLevel` 与工具显式 `thinkingLevel` 并存：显式优先（对齐四象限「都指定 → 按指定」）；档位不可用仍按现有规则钳到同模型最高可用档。
4. managed session 工具（`create_managed_session` / `set_session_model`）的档位名一律按**调用方会话**的生效表解析（档位是派发方的词汇）；目标会话自身的档位在其自身派发时生效。

接入点（全在 taiji 侧，pi 与引擎协议零改动）：

| 入口 | 位置 | 做法 |
|---|---|---|
| subagent / workflow 派发解析 | `ModelConfigService.resolveModel`（持 `sessionId`） | 调用纯函数 `resolveModel` 前对 `override.model`、`agentConfig.model`、`userOverride.model` 做档位展开；纯函数保持纯 |
| workflow 创建 / setModel 校验 | `workflow/application/workflow-service.ts`（resolveModel 端口）+ `workflow/domain/model-resolve.ts`（`resolveStepModel`） | 校验前展开；run 级覆盖（`model.overridden`）只影响之后写入的 `step.started`（生效模型在 `step.started.model` 固化） |
| `subagent_set_model` | subagent-core `model-switch.ts` / model-config-service 用户覆盖记账 | 展开后再写 `ModelOverride`（canonical ref） |
| session-manager | `extensions/universal/session/src/manager/model-param.ts` | 同一展开函数，展开后再比 available 清单 |
| 引擎侧 | `model-ref-translation.ts` / `spawn-runner.ts` | 不改 |

失败语义（全部显式）：档位未定义 → 报错列可用档位；档位目标模型不在 catalog / 被 scoped 白名单排除 / 无凭据 → 现有 catalog 校验报错（带档位名与配置值）；文件损坏 → 按空表处理并报错，不静默回落。

### 3.4 主 agent 可见性（系统上下文注入）

- 新增 `extensions/universal/subagent-workflow/src/injectors/model-tier-list-injector.ts`（仿 `model-list-injector.ts`）：
  - 注册 `before_agent_start`，**每 run 同步读生效表**（会话文件 → 全局默认），按 `id` 码点序排序（保证输出字节稳定、KV-cache 友好），经 core 新增 `formatModelTierList()` 渲染 XML 段，追加 `event.systemPrompt + injection`：
    ```
    <available_model_tiers>
      The following model tiers are defined for this session. Pass the tier id as the `model` value when delegating via subagent / workflow tools. Tier ids are user-defined; the concrete model and thinking level they map to can change between turns, so always pass the tier id instead of hardcoding the concrete model.
      <tier><id>lite</id><model>zai-coding-cn/glm-5.3-flash</model><thinkingLevel>medium</thinkingLevel></tier>
      ...
    </available_model_tiers>
    ```
  - **无 session 级缓存、无模块级状态**（与 `model-list-injector` 同构）：改档位文件 → 下一条用户消息的 run 重读即见。空表返回空串不注入；异常吞掉记日志不阻断 turn。
  - 同时给 `subagent_start` / `workflow_run` / `subagent_set_model` 的 `model` 字段 description 补一句「也可以是本会话档位名（见 `<available_model_tiers>`）」。
- **为什么不做统一收口**（调研结论）：
  - 现状没有动态系统上下文注册表/插件贡献点；所有动态清单都走 `before_agent_start` 各自拼串（`<available_subagents>` / `<available_workflows>` / `<available_provider_models>` / canvas 的 available_tools 等），刷新粒度分两派：resource-list（session_start 缓存）与 model-list（每 run 实时）。本功能属「每 run 实时」派，放在同一 injectors 目录、同一工厂/渲染约定下，已经是**约定性收口**。
  - pi 1.0 的 `systemPromptOptions.sections` 是结构化面，但 taiji 无人使用，且 `system-prompt` 扩展恒返回 `systemPrompt` 触发 `forceSystemPrompt` 全段替换投影，请求侧按节 diff 被折叠——现在迁 sections 无收益；若未来要统一收口，那是把「所有 before_agent_start 拼串」整体迁到 sections 的一次独立重构，不应搭本功能的车。
  - 结论：本功能按现有 `available_xxx` 范式新增一个 injector（不改 `system-prompt` 扩展、不新增注册表）；「统一收口」记为后续独立议题（多个动态段继续增多时再评估）。

### 3.5 无嵌套派发

`session-lifecycle.ts:396-420`：被派发子进程（`PI_SUBAGENT_SELF_RECORD_ID` 非空）只装 identity entry 写入，不装派发工具/workflow 引擎。因此不需要子会话档位继承机制。

### 3.6 与 provider-aggregation 的关系

正交两层：档位 = 会话级词汇 + 默认 thinking 档；aggregation = 全局虚拟模型的条件路由。档位 `model` 可写 `aggregation/<routeId>`（catalog 里的模型），无需特判。

## 4. Composer / 设置页 UI

### 4.1 会话内（方案 A，已选定）

- 入口：composer 右簇独立「档位」按钮（`Layers` 图标 + 档位数 badge），点击弹 popover（锚在 bar 上方）。
- popover 结构：
  - 头部：标题「派发模型档位」+ 来源徽标「本会话覆盖 / 继承全局默认」+ 已生效 flash；
  - 继承态显示一行提示：当前用全局默认表，编辑任意一项会为本会话创建覆盖（复制默认表）；
  - 行：档位名（mono）· 模型按钮（展示模型名 + `provider/modelId` 小字）· 思考等级按钮 · 删除；
  - 底部：「＋ 添加档位」（行内输入自定义名，`^[a-z][a-z0-9_-]{1,23}$`）、「恢复继承全局默认」（有覆盖时）；改动即保存，无保存按钮；
  - 空态：还没有档位 → 引导去设置页添加或在本会话添加。
- **行内选择复用现有组件**（不是另做一套）：
  - 模型按钮点开 = composer 同款模型选择下拉（`ModelPickerPanel`：搜索 + provider 分组 + 选中勾，透传 `groups / modelValue / modelValueProviderId`，事件回 `modelId + provider`）；本会话主模型、档位行、设置页行全部共用这一个下拉的表现层与数据源（`model-picker-data.ts`）。
  - 思考等级按钮点开 = composer 同款 `ThinkingLevelPopover` 表现（列表只渲染**当前模型**的 `supportedLevels`，选中对勾，按 `levelMap` 映射实际值）；换模型后档位按该模型可用集钳制（不可用 → 同模型最高可用档，与派发侧 `resolveThinkingLevel` 同规则）。
- 密度：窄宽时档位入口按现有 `use-composer-bar-density` 降解序处理（够窄时收进 `ModelThinkingAggregate` 聚合弹层，或作为序 3 之后的退化项——实施时按 `COMPOSER_*_DEGRADATION_ORDER` 登记）。
- 实时回显：改档位后 popover 内即显示「已生效」，runtime 广播让其它窗口同步；不影响已派发任务。

### 4.2 设置页全局默认档位表

- 设置页新增「模型档位」分区：同一套行编辑器（模型下拉 / 思考下拉复用），header 说明「全局默认档位表：会话未单独覆盖时使用」；改动即保存到 `<dataDir>/config/model-tiers.json`；底部注明存储位置与生效时机（未覆盖会话下一条消息可见）。不预置 lite/mid/pro，空态给「添加档位」。

## 5. 已定决策与遗留细则

已定：
1. 全局默认档位表（设置页）✓；会话覆盖为整表快照（编辑器首次改动时创建），不逐条合并。
2. 档位名与数量纯数据，不写死；不预置产品档位。
3. 系统上下文：每 run 注入 `<available_model_tiers>`（同 `available_provider_models` 范式），不新造统一框架。
4. managed session 工具档位按调用方会话表解析。
5. 无嵌套派发 → 无继承机制。
6. 不改 pi：不注册虚拟模型、不改 `--model` 解析。

遗留细则（实现时按此做）：
- 档位不支持运行时改名（删了重建，避免派发中引用悬空）。
- 档位目标模型失效：保存不阻止（目录可能同步变化），派发时显式报错；UI 行标红提示「模型不可用」。
- 保存校验：runtime 校验 schema 与档位名重名/格式；模型存在性以 UI 选择器保证（只能选目录内模型），手写文件非法值走派发期报错。

## 6. 实施切分

1. `@zhushanwen/extension-protocol` 新域 `model-tiers.ts`：类型 + schema 校验 + `expandTierRef` 纯函数 + 单测。
2. `packages/shared/src/paths.ts`：`getSessionModelTiersPath(sessionId)` + 全局默认路径推导 + 公式对拍登记。
3. runtime：file store（原子写）+ `session.get/set/clearModelTiers` + `config.get/setModelTiers` + 广播 + 单测。
4. `subagent-core`：`ModelConfigService.resolveModel` 档位展开；workflow 创建/resume 校验展开；`subagent_set_model` 展开；core `formatModelTierList` 渲染函数 + 单测（四象限组合、未定义档位报错、thinking 优先级、XML 渲染字节稳定）。
5. extensions：`subagent-workflow` 新增 `model-tier-list-injector` + 工具 description；`session-manager` model-param 展开。
6. renderer / core：档位状态（`useSessionScopedState`）+ composer 档位按钮/popover + 复用 `ModelPickerPanel` / `ThinkingLevelPopover` + 设置页分区 + 密度降解登记。
7. 文档：设计文档与 AGENTS 索引同步（按项目约定）。

## 7. 验证要点

- 单元：契约解析/展开、四象限与档位组合、未定义档位报错文案、thinking 钳制、injector XML 渲染（空表不注入 / 排序稳定）。
- 行为：改档位 → 下一条用户消息派发用新模型；会话覆盖不影响其他会话；未覆盖会话跟随默认表；run 内 steer 不换档；档位缺失报错可操作；managed session 工具按调用方表解析。
- UI：popover 改即生效 + 多窗广播同步 + 下拉复用组件与思考联动 + 设置页默认表 + 窄宽密度聚合不破版。

## 8. 实现偏差说明（D 登记）

实现与本文的实质偏差按 D 编号登记（纪律：偏差不回写正文、不冒充「设计显式不做」；新偏差先登记再合入）：

- **D1 广播键名**（偏离 §3.2）：实际广播键为 `session.modelTiers` / `config.modelTiers`（reply 与广播同形 payload），非本节的 `session.modelTiersChanged` / `config.modelTiersChanged`。理由：reply 读回与广播同步共用同一消息类型与 payload 形态，消费侧以服务端终态校准；独立 `*Changed` 事件类型无消费方，双类型徒增对账面。契约文案锚 docs/model-tiers/api.md §5。
- **D2 全局默认表路径**（偏离 §1/§3.1）：实际为 `<agentDir>/config/model-tiers.json`（`getPiAgentDir()` 基座，与 providers.json 同目录的 taiji 扩展域配置惯例），非本文的 `<dataDir>/config/model-tiers.json`。CONTEXT.md 与 feature-map 已按 agentDir 口径更新；会话覆盖路径不变（仍在 ext-sessions 树内域）。
- **D3 frontmatter model 不做档位展开**（偏离 §3.3 接入点表）：实际仅 override.model（调用参数显式指定）与 userOverride.model 两词形展开；agentConfig.model（.md frontmatter 声明）不做档位展开，现有校验对 frontmatter 档位名显式拒绝。理由：frontmatter 是作者静态声明，接受动态会话词汇（档位）会让同一 agent 声明跨会话语义不可预测；档位是调用方会话的词汇，由调用参数显式点名。
- **D4 展开落点与注入器文件名**（偏离 §3.4/§3.3 接入点表）：run 级 / managed session 的展开落点在工具入口（extension-protocol `expandTierParam`，进程级槽消费）与派发编排（run-orchestration / workflow-dispatch / 壳 expandTierOrFail），非引擎内（现行解析落点 = `workflow/domain/model-resolve.ts` 的 `resolveStepModel`，宿主侧展开仍走端口）；注入器文件名实际为 `model-tiers-injector.ts`，非 `model-tier-list-injector.ts`。理由：工具入口展开才能让「展开值入引擎」成立（引擎 input.model 是首帧存储唯一源，port 只有校验权无替换权）；文件名对齐 injectors 目录既有命名序（model-list-injector → model-tiers-injector）。
- **D5 错误链裁决**（补充 §3.3 失败语义）：裸 id 档位未命中（no_tiers / tier_not_found，表 valid）不终审——原串透传各域既有 concrete-ref 裁决链（pi 目录断言 / 非 pi 引擎 validateModel / session-manager available 清单），被否决的错误前置档位语境行（可用档位清单 + 恢复动作）；仅 tier_table_invalid 与槽未注册保持终审。理由：不透传会截断既有 Did-you-mean 候选与跨引擎提示错误恢复链（回归基线行为）。契约形态见 docs/model-tiers/api.md §4。

另：run 级快照机制（注入器每 run 发布、派发解析同读，本文章节未及——实施期新增的「下一条消息生效」一致性机制）由源码注释承载（model-config-service / model-tiers-injector），不在本文重复展开。
