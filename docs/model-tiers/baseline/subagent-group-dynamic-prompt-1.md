# Subagent group dynamic-prompt — delivery 1
dispatcher: root | members: 1 (ok 1 / failed 0 / cancelled 0) | generated: 2026-12-19T10:33:29.293Z

## [0] explore-dynamic-prompt — /Applications/TaiJi.app/Contents/Resources/extensions/@zhushanwen/pi-subagent-workflow/agents/explorer.md — stop — 10157 chars — lines 8-120
- subagentId: sa-d159ec94-498a-40a3-b29c-2fbd9eb6b93c   epoch/round: 0/1
- model: opendesign-2/deepseek-v4.1-flash-1214   durationMs: 1256743   status: ok   sessionFile: <taiji-session-ext-tree>/subagents/sessions/<round-file>.jsonl

## 结论速览

- **写入通道只有一条**：`extensions/taiji/system-prompt` 的 `before_agent_start`（每 run 读盘拼串）。pi 1.0.0 有结构化 `systemPromptOptions.sections`，但 taiji 侧**无人使用**，全部扩展都走「`event.systemPrompt` 字符串拼接」。
- **刷新粒度 = 每次新 run（用户发消息 / 空闲 `triggerTurn` custom message）**，不是每 turn、不是每 LLM 请求。run 内 steer/followUp 不重跑 `before_agent_start`。
- **改盘后下一条用户消息即生效**（`system-prompt.json` / `~/.agents/AGENTS.md` 每 run stat 判变读）；但 subagent/workflow 清单有 session 级缓存，改文件后需新会话才刷新。
- **无统一「动态系统上下文」收口**：没有注册表/插件贡献点；各扩展各自 `before_agent_start` 串联拼串（pi 保证 handler 顺序链式、后写者看到前写者结果）。
- **taiji 恒触发 `forceSystemPrompt`**：capability 段默认开 → `system-prompt` 扩展每 run 都返回 `systemPrompt` → pi 走「整段替换投影」，结构化 sections 的按节 diff 在请求侧被折叠为单一 head（工具声明仍每请求独立下发，不受影响）。

---

## 1. `extensions/taiji/system-prompt` 注入机制

入口 `extensions/taiji/system-prompt/src/index.ts:468`（唯一 handler），核心 `buildSystemPrompt` `:446`，顺序 `:445`：

`base prompt → 全局 AGENTS.md → capability 段 → append 配置`

| 段 | 数据来源 | 读取时机/缓存 | 证据 |
|---|---|---|---|
| base | pi 传入 `event.systemPrompt`（pi 自己拼的 preamble/tools/rules/docs/skills/cwd…） | pi 每次事件渲染 | `index.ts:447`；pi `dist/core/system-prompt.js:68-120` |
| 全局指令 | `~/.agents/AGENTS.md`（候选 `AGENTS.md`/`AGENTS.MD`，不含 override；`TAIJI_GLOBAL_AGENTS_DIR` 可覆写；`-nc/--no-context-files` 时跳过） | 每 run 重读磁盘，`statSync(mtimeMs+size)` 判变命中 `fileContentCache`（进程级 Map，`index.ts:52-64`）；改文件后下一 run 生效 | `index.ts:309-336`、`:414-422` |
| capability | 源码常量（`CAPABILITY_*` 标签/属性清单 + 每 run 经 `ctx.sessionManager.getSessionId()` 推导的产物目录路径）；开关读 `system-prompt.json` `capability.enabled !== false`（默认开） | 每 run `readConfig`（同一 mtime 缓存）；常量随包版本走 | `index.ts:100-180`、`:427-432`、`:374-377` |
| append | `<dataDir>/system-prompt.json` 的 `append.{enabled,prompt}` | 每 run `readConfig`；改文件后下一 run 生效（`index.ts:425-426` 注释明示「生效粒度 = 下一 turn」） | `index.ts:348-372`、`:434-439` |

注意 `readConfig` 每 run 被调两次（capability + append 各一次），依赖同一 mtime 缓存。任何异常被 `try/catch` 吞掉返回 `undefined`（`:468-476`）。`replace` 字段不在此扩展消费，由 runtime 走 `--system-prompt` CLI（`docs/adr/decisions.md:159` ADR-0044 / C-pi-09；`packages/runtime/src/services/session/launch-params.ts:111-129`）。

---

## 2. pi 侧事件时机与「下一条消息可见性」

**`before_agent_start` 触发点 = 每次 run 准备期**，仅 `_prepareRun` 调一次：`agent-session.js:1574`（`_startRun:1509` → `_prepareRun:1566`）。调用方两类：用户 `prompt()` `:1764`、空闲时 `pi.sendMessage(..., {triggerTurn:true})` `:2011`。**run 内 steer / followUp 排空不重跑**（grep 全仓仅此一个 `emitBeforeAgentStart` 调用点）。

**handler 链语义**：`dist/core/extensions/runner.js:1136-1178`
- `event.systemPrompt` 是 getter，实时渲染 `buildSystemPrompt(currentOptions)`（含前面 handler 的改动）。
- 任一 handler 返回 `systemPrompt` → 写 `currentOptions.forceSystemPrompt`（`:1162`），**整段替换**语义；后写者基于前写者结果继续拼串（taiji 各扩展就是这样串联的）。
- 返回 `message` → 作为 custom message 挂本轮 prompt（不替换 systemPrompt）。

**systemPrompt 是否每轮重算**：
- 每次 run：`_prepareRun` 用 `systemPromptOptions` 与 transcript 里当前 system message 做 sections diff（`_preparePromptAndToolLoadout:1403-1412`），有变化生成 system patch 消息排在本轮起始消息前（`:1611-1613`）。
- run 内每个 assistant 轮次：`_installAgentNextTurnRefresh`（`:606-637`）用 `_runSystemPromptOptions` + 当前激活工具集重算 sections 并 diff → **工具激活变化（tool_search 激活 deferred 工具）当轮即进系统提示词**（PS-89、PS-90）。
- 强制提示词投影：`_installAgentForcedPromptProjection:1450-1465`——`forceSystemPrompt !== undefined` 时请求侧把所有 system 消息折叠为单一 head（含 forced 文本 + 当前 tools）。taiji 恒命中此分支。

**运行中扩展还能改「下一条消息」的其它 hook**（`core/extensions/types.d.ts`）：
| 事件 | 时机 | 能力 | 类型定义 |
|---|---|---|---|
| `context` | **每次 LLM 调用前**（`sdk.js:277-282` `transformContext → runner.emitContext`） | 增删 messages（不含 system，pi 恢复 system/tools 状态） | `types.d.ts:704-710`、`runner.js:1021` |
| `context_with_system` | 每次 LLM 调用前（`context` 之后） | 拥有完整 transcript 含 system 消息与工具声明，可改写 prompt | `types.d.ts:712-716` |
| `before_provider_request` | 每次 provider 请求前 | 直接替换最终 payload（`sdk.js:224-229`、`runner.js:1081`） | `types.d.ts:717-720` |
| `input` | 用户输入进入时（`agent-session.js:1680`） | 改写/拦截输入文本（非系统提示） | `types.d.ts:938-947` |
| `setActiveTools()` / 改 `systemPromptOptions.selectedTools` | 任意时刻 / before_agent_start | 改激活工具集，影响下一条请求的 tools 声明与提示词 tools 段 | `runner.js:1146-1158`；`agent-session.js:1575-1581` |

taiji 全仓**无人使用** `context` / `context_with_system` 往系统提示注入（只有 `cache-probe` 监听 `before_provider_request` 做指纹观测：`extensions/universal/cache-probe/src/index.ts:77`）。所以「运行中改系统提示」的现行唯一路径 = 下一条用户消息触发 `before_agent_start`（或 `context_with_system` 新接一条通道）。

---

## 3. 「动态清单类上下文」全部注入点与刷新时机

**A. pi 自带的工具文字清单（`<tools>` 段）**：`dist/core/system-prompt.js:82-86` 渲染 `selectedTools ∩ 有 promptSnippet` 的工具（无 snippet 的扩展工具不进此段，但 schema 仍随请求 tools 数组下发，PS-21/PS-89）。刷新 = 每次 run + 每 assistant 轮（见上）。注册处 `extensions/**` 56 处 `promptSnippet`。

**B. taiji 扩展的 `before_agent_start` 清单段（全部字符串拼串）**：

| 段 | 位置 | 数据来源 | 刷新时机 |
|---|---|---|---|
| `<available_subagents>` | `extensions/universal/subagent-workflow/src/injectors/subagent-list-injector.ts:80-95`（工厂 `resource-list-injector.ts:257-308`） | 扫盘发现 agents 目录 | **`session_start` 发现一次入缓存**（`resource-list-injector.ts:259-271`）；`before_agent_start:274-295` 只读缓存，cache=null 才 fallback 重发现。运行中新增/改 agent .md **不立刻可见**，需新会话/reload |
| `<available_workflows>` | `workflow-list-injector.ts:90-108`（同工厂） | 扫盘 `.pi/workflows`（含 `.tmp`） | 同上（session 级缓存） |
| `<available_provider_models>` | `model-list-injector.ts:79-95` | `ctx.modelRegistry.getAvailable()`（实时）+ scoped 白名单 | **每 run 实时重算** |
| `<current_subagent_engine>` + `<available_<engine>_models>` | `engine-awareness.ts:178-199` | 每 run 读 `config.json` 全局引擎配置 + 引擎模型目录 | **每 run 实时** |
| `<available_tools>`（canvas 6 工具） | `extensions/taiji/canvas/src/index.ts:172-175` | 源码常量 `availableToolsSection` | 每 run 拼串（内容静态） |
| `<available_zcode_models>` | `subagent-workflow/src/__tests__/registry.test.ts:446-448` 等引用（同 engine-awareness 段） | — | — |

**C. capability 段**（上文）与 **`append` 用户文本**：每 run 读盘。

**D. 非系统提示的动态上下文**（走 custom message，不改 system prompt）：
- `before_agent_start` 返回 `message`：`subagent-fork-notice`（`fork-notice.ts:128`）、`goal-context`/`goal-context-exceeded`（`goal/src/index.ts:93`）、`todo-context`（`todo/src/handlers.ts:165-178`）、smart-context 三条件自查（`smart-context/src/index.ts:670`）。
- `pi.sendMessage` 各通道（`system-notices` 登记表 `packages/extension-protocol/src/system-notices/registry.ts`）。
- pi 自身 skills 段（`system-prompt.js:100-107`，resource loader 启动加载集）。

---

## 4. 有无统一收口通道

**现状：没有 taiji 自有的「动态系统上下文」注册表/插件贡献点。**
- 插件体系无 system prompt 扩展点（`docs/plugins/extension-points.md` 无相关条目）。
- `system-notices` 登记表只登记**消息/entry**（customType → 通道/受众/去重），不含 system prompt 段；文件头规则见 `registry.ts`，其中明确 `before_agent_start` 返回 message 走 `channel:'beforeAgentStart'`，并写死「**禁止 systemPrompt——整段替换语义（C-pi-09）**」（`registry.ts:408`、`:411-419`；`extension-conventions.md:176`）。
- 约束 C-pi-09（`docs/constraints.json`）：系统提示替换走 `--system-prompt` CLI（仅新会话），追加走 extension `before_agent_start`（每轮热生效），**禁 hook 内整段替换**。实际 taiji 所有扩展都在返回 `systemPrompt`（字符串追加 = 全段替换的形态），只是靠「前面 handler 的结果作为 `event.systemPrompt`」维持累加。
- 收集机制 = pi runner 顺序链式（`runner.js:1145-1177`）：`extensions` 按装载顺序，每个 handler 收到上一个 handler 之后的 `event.systemPrompt`。**没有「谁能写」的机器白名单**，只有约定（C-pi-09 + conventions）；`system-prompt` 扩展并不主动收集其它来源，它只拼自己的三段。

**pi 1.0.0 已提供的可选收口面（taiji 未用）**：`event.systemPromptOptions.sections`（`types.d.ts:752-753`，自定义 section 名须 `^[a-z][a-z0-9_-]*$` 且非 preamble，`system-prompt.js:72-74`、`:113-119`；内置 MCP 扩展即用此面注入 `<mcp_servers>`：`dist/extensions/mcp/index.js:1033`）。若要做统一收口，最自然的形态是各扩展写 `sections[ownName]` 而非拼 `event.systemPrompt`——但注意一旦有任何扩展返回 `systemPrompt`，`forceSystemPrompt` 会把请求侧折叠为单 head，sections 的按节 diff 就失去投影意义。

---

## 5. session_start / 会话加载 / 留痕与旧会话

- **prompt 不固定进 session**：resume 时 pi 用当前磁盘/资源重建 `_baseSystemPromptOptions`（`agent-session.js:1371-1398` `_rebuildSystemPrompt` 读 loader 的 systemPrompt/append/skills/agentsFiles + 工具 snippet），下次 run 的 `_preparePromptAndToolLoadout` 与 transcript 中当前 system message 做 sections diff，有差异则**追加新的 system patch 消息**（`:1403-1412`）。所以旧会话下次请求用的是**当前配置的 prompt**，不是历史快照。
- **留痕 = `system-prompt-trace`**（feature tier，可禁）：`extensions/taiji/system-prompt-trace/src/trace.ts:1-11`——不在 `session_start` 写，**首个 `turn_start`** 写 `initial`/`resume` 快照（此时 `getSystemPrompt()` 已含 `before_agent_start` 注入），之后每个 `turn_start` 比 hash，变化写 `change`（`:129-154`）；`session_start`/`session_before_switch` 只读旧 session 文件里的最后 prompt 作基线（`index.ts:59-74`、`trace.ts:96-127`）。落盘 customType `taiji:system-prompt`（`system-notices/registry.ts:510-517`，`audience:'entry'`，不进 LLM 上下文）。
- **现取当前 prompt**：`__taiji_get_system_prompt__` 命令（infrastructure 包 `extensions/taiji/host-internals/src/host-commands.ts:167-178`）→ `ctx.getSystemPrompt()` → 写 `taiji:current-system-prompt` custom entry → runtime `packages/runtime/src/services/session/trace-sync.ts:367-396` 读取给前端 Trace 视图。
- **旧 session 显示**：Trace 视图读的是 session 文件里的历史 trace 条目（旧 prompt 文本仍在旧 entry 里，不会自动改写）；「现取」按钮才拿当前值。运行中会话改 `system-prompt.json` 后：**下一次用户消息的 run** 即用新 prompt（`before_agent_start` 重跑 + 强制投影），当前正在进行的 run 不重算。

---

## 关键路径汇总

- `extensions/taiji/system-prompt/src/index.ts`（注入机制全部）
- `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1152,1371,1403,1450,1574,606-637`
- `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:1021,1081,1136-1178`
- `node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js:68-120`
- `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:704-720,748-770,1153-1157`
- `node_modules/@earendil-works/pi-coding-agent/dist/core/sdk.js:224-229,277-282`
- `extensions/universal/subagent-workflow/src/injectors/{resource-list-injector,subagent-list-injector,workflow-list-injector,model-list-injector,engine-awareness,fork-notice}.ts`
- `extensions/taiji/canvas/src/index.ts:172-175`
- `extensions/taiji/system-prompt-trace/src/{index.ts,trace.ts}`、`extensions/taiji/host-internals/src/host-commands.ts:167-178`
- `packages/extension-protocol/src/system-notices/registry.ts`、`docs/extensions/extension-conventions.md:156-187`
- `docs/adr/decisions.md:159`（ADR-0044）、`docs/constraints.json`（C-pi-09）、`docs/pi-semantics.json`（PS-21/78/79/89/90/109）
- `packages/runtime/src/services/session/{launch-params.ts:111-129,session-lifecycle.ts:673,1617,trace-sync.ts:367-396}`
